// Only predefined descriptions and numeric observations may leave the site.
// In particular, Finding.detail and provider errors can contain raw remote input.
import { createHash } from "node:crypto";
import { readOverviewDisks } from "./overview-storage.ts";
import { isValidDate } from "@aihot/contracts/time";
import { sql } from "../db.ts";
import { backupConfigured } from "./backup.ts";
import { workerState, liveScore, latestPublished, pendingArticles } from "./overview-runtime.ts";
import type { Finding } from "../notify/feishu.ts";
import { sourceHealth } from "../sources/health.ts";
import type { Signal } from "./alert-channel.ts";
import { checkAlertMail } from "./alert-mail.ts";

const objectId = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 16);
const conditions: Record<string, [string, string, string]> = {
  "content.collect": ["采集停止", "新内容无法入库", "核对采集周期、信源排程和连接"],
  "content.fetch": ["大量信源抓取失败", "部分来源没有更新", "检查采集任务、代理和信源状态"],
  "content.grouping": ["精选归组积压", "部分精选等待确认", "检查归组任务和待确认回执"],
  "content.process": ["内容处理积压", "新文章延迟发布", "检查评分、重试和预算"],
  "deliveries.failed": ["推送未成功", "部分通知未送达", "核对推送目标和投递记录"],
  "backup.failed": ["备份超时", "数据恢复能力下降", "检查备份上传和恢复验证记录"],
  "provider.refused": ["服务拒绝请求", "部分处理任务等待", "检查模型路由、服务状态和余额"],
  "report.daily": ["日报缺期", "日报未按计划发布", "核对报告任务和可用内容"],
};

function businessSignal(f: Finding): Signal[] {
  const name = f.key.startsWith("provider.refused.") ? "provider.refused" : f.key.startsWith("report.daily:") ? "report.daily" : f.key;
  if (f.agentOnly || f.owner === "private" || f.level === "later" || !Object.hasOwn(conditions, name)) return [];
  const [issue, impact, action] = conditions[name];
  const key = objectId(f.key);
  const dailyDate = name === "report.daily" ? f.key.slice("report.daily:".length) : undefined;
  if (dailyDate !== undefined && !isValidDate(dailyDate)) return [];
  return [{ key, issue, dailyDate, level: f.level, impact, action, since: f.since?.getTime(),
    evidence: `业务巡检发现「${issue}」，对象编号 ${key}，请在后台查看明细` }];
}

// Count attempts, including failures and retries, on the same rolling windows as receipts.ts.
// Emit one incident per service, showing its most constrained window.
async function budgets(now: number) {
  const rows = await sql<{ service: string; per_minute: number; per_hour: number; per_day: number; m: number; h: number; d: number }[]>`
    SELECT b.service, b.per_minute, b.per_hour, b.per_day,
      count(*) FILTER (WHERE started_at > ${new Date(now - 60_000)})::int m,
      count(*) FILTER (WHERE started_at > ${new Date(now - 3600_000)})::int h,
      count(*) FILTER (WHERE b.daily_reset_at IS NULL OR started_at > b.daily_reset_at)::int d
    FROM budgets b JOIN receipt_attempts a ON a.service=b.service
    WHERE a.origin='live' AND started_at > ${new Date(now - 86_400_000)} AND started_at <= ${new Date(now)}
      AND least(b.per_minute, b.per_hour, b.per_day)>0 GROUP BY b.service`;
  const signals: Signal[] = [];
  for (const r of rows) {
    const windows: [string, number, number][] = [["滚动 24 小时", r.d, r.per_day], ["小时", r.h, r.per_hour], ["分钟", r.m, r.per_minute]];
    const [window, used, max] = windows.sort((a, b) => b[1] / b[2] - a[1] / a[2])[0];
    if (used < max * 0.8) continue;
    const key = objectId(r.service);
    const name = ["llm","embedding","deepseek","dashscope","zhipu","mimo","socialdata","jina","dajiala"].includes(r.service) ? r.service : key;
    signals.push({ key, issue: "请求预算", level: used >= max ? "now" : "today",
      impact: `${name} ${used >= max ? "已耗尽额度，任务等待" : "接近限额"}`,
      evidence: `${window}实际尝试 ${used} / ${max} 次`, action: "检查重试和队列，等待窗口释放或核对预算设置" });
  }
  await checkAlertMail("budget", signals, now);
}

type Sample = { sampledAt: string; disks: { id: string; totalBytes: number; freeBytes: number; daysLeft: number | null }[] };
export async function checkDiskSpace(sample: Sample | null, now: number) {
  if (!sample || !(Math.abs(now - Date.parse(sample.sampledAt)) <= 2 * 3600_000)) return;
  const observed = new Set<string>();
  const signals: Signal[] = [];
  for (const d of sample.disks) {
    if (!(d.totalBytes > 0 && d.freeBytes >= 0 && d.freeBytes <= d.totalBytes)) continue;
    const key = objectId(d.id);
    observed.add(key);
    const ratio = d.freeBytes / d.totalBytes;
    const urgent = ratio < 0.1 || (d.daysLeft !== null && d.daysLeft < 3);
    if (ratio >= 0.2 && !urgent) continue;
    signals.push({ key, issue: "磁盘空间不足", level: urgent ? "now" : "today",
      impact: `存储卷 ${key}，写入和备份可能失败`,
      evidence: `可用 ${(ratio * 100).toFixed(1)}%，${d.daysLeft === null ? "暂无预测" : `预计剩余 ${d.daysLeft.toFixed(1)} 天`}`,
      action: "核对卷和备份占用，评估扩容或预览可清理缓存" });
  }
  await checkAlertMail("disk", signals, now, key => observed.has(key));
}

async function freshness(now: number) {
  if (process.env.COLLECT_ENABLED !== "true" || process.env.MODEL_CALLS_ENABLED !== "true") return;
  const at = new Date(now);
  const since = new Date(now - 6 * 3600_000);
  const [latest] = await latestPublished(at);
  const clear = () => checkAlertMail("freshness", [], now);
  // Pre-migration articles have no public-time evidence. In particular an edit or
  // a delayed release can make the age of discovery misleading.
  if (!latest) return;
  if (latest.at >= since) return clear();
  const [worker, queue, [r]] = await Promise.all([workerState(at), pendingArticles(at), sql<{ ok: number; input: number }[]>`
    SELECT
      (SELECT count(*)::int FROM fetch_runs f JOIN sources s ON s.id=f.source_id
        WHERE s.enabled AND s.participation_mode='editorial' AND f.status='ok' AND f.started_at BETWEEN ${since} AND ${at}) ok,
      count(*)::int input FROM articles a JOIN sources s ON s.id=a.source_id
    WHERE s.enabled AND s.participation_mode='editorial' AND a.created_at BETWEEN ${since} AND ${at}`]);
  const score = worker.started ? await liveScore(worker.started, at) : null;
  // A collection outage belongs to content.collect. Without input, use the source's own
  // history, never the absence of a weekly post on a quiet day.
  if (!r.ok) return;
  if (!r.input && !queue.pending && !queue.failed && !(await sourceHealth(now)).some(g => g.mode === "editorial" && g.overdue.length)) return clear();
  await checkAlertMail("freshness", [{ key: "public", level: "today", issue: "公开列表陈旧",
    impact: "全部动态超过 6 小时没有新稿",
    evidence: `近 6 小时抓取成功 ${r.ok} 次，入库 ${r.input} 篇，当前待处理 ${queue.pending} 篇，失败 ${queue.failed} 篇，当版评分${score ? `最近成功于 ${score.at.toISOString()}` : "待验证"}`,
    action: "核对最近稿件的入库、筛选、评分和公开条件" }], now);
}

export async function businessMail(findings: Finding[], now: number) {
  // Keep the complete findings set. A lower priority or a private finding can still
  // describe an active incident even though it must not generate another email.
  const found = new Set(findings.map(f => objectId(f.key)));
  const tasks = [checkAlertMail("business", findings.flatMap(businessSignal), now, async (key, previous, db) => {
    if (found.has(key)) return false;
    if (previous.dailyDate) {
      // The daily scan stops during pauses and only looks back seven days.
      const published = await db`SELECT 1 FROM reports WHERE kind='daily' AND key=${previous.dailyDate}`;
      return published.length > 0;
    }
    if (key === objectId("backup.failed")) return backupConfigured() && !found.has(objectId("backup.stale"));
    if (key === objectId("content.collect") || key === objectId("content.fetch")) return process.env.COLLECT_ENABLED === "true";
    if (key === objectId("content.process") || key === objectId("content.grouping"))
      return process.env.COLLECT_ENABLED === "true" && process.env.MODEL_CALLS_ENABLED === "true";
    return true;
  })];
  if (process.env.ALERT_THRESHOLDS_ENABLED === "true") {
    tasks.push(budgets(now), freshness(now), readOverviewDisks().then(sample => checkDiskSpace(sample, now)));
  }
  for (const result of await Promise.allSettled(tasks)) if (result.status === "rejected") console.warn("Business email check failed");
}
