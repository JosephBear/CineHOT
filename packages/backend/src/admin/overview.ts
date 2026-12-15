import type { BeforeJson } from "@aihot/contracts/admin";
import type { AdminOverview, OverviewDays, OverviewStep } from "@aihot/contracts/admin-overview";
import { BEIJING_TIMEZONE, addDays, beijingAt, beijingDate } from "@aihot/contracts/time";
import { EDITION_TIMES } from "@aihot/site";
import { config } from "../config.ts";
import { readAlertMailStatus } from "../operations/alert-mail.ts";
import { backupConfigured } from "../operations/backup.ts";
import { dueDaily } from "../reports/compose.ts";
import { overviewBudgets, overviewCosts, sourcePerformance, windowStart } from "./overview-metrics.ts";
import { observe, runtimeEvidence } from "../operations/overview-runtime.ts";
import { readOverviewStorage } from "../operations/overview-storage.ts";

export { overviewEnabled } from "../operations/overview-storage.ts";

const iso = (t?: Date | string | null) => t ? new Date(t).toISOString() : null;
const item = (id?: string | null) => id ? "/admin/content/" + encodeURIComponent(id) : "/admin/runs";
const source = (id: string) => "/admin/sources/" + encodeURIComponent(id);
const minute = 60_000;
const hour = 60 * minute;

export async function readOverview(days: OverviewDays, now = new Date()): Promise<BeforeJson<AdminOverview>> {
  const [sources, costs, budgets, storage, mail, runtime] = await Promise.all([
    observe("sources", sourcePerformance(days, now)),
    observe("costs", overviewCosts(days, now)),
    observe("budgets", overviewBudgets(now)),
    observe("storage", readOverviewStorage()),
    observe("mail", readAlertMailStatus()),
    runtimeEvidence(now),
  ]);
  const { worker, queue, queuedJobs, issues, backup, grouping, jobs, daily, ingested, published, score } = runtime;
  const time = now.getTime();
  const stale = worker?.at && !worker.alive ? new Date(worker.at.getTime()+3*minute) : null;
  const tick = (minutes: number, offset = 0) => new Date((Math.floor((time/minute-offset)/minutes)*minutes+minutes+offset)*minute);
  const failed = (job: string) => jobs?.find(j => j.job === job && j.status === "failed");
  const collecting = process.env.COLLECT_ENABLED === "true";
  const active = sources?.filter(s => s.enabled && s.mode === "editorial");
  const latest = active?.filter(s=>s.lastOkAt).sort((a,b)=>+new Date(b.lastOkAt!)- +new Date(a.lastOkAt!))[0];
  const due = active?.filter(s=>s.nextFetchAt).sort((a,b)=>+new Date(a.nextFetchAt!)- +new Date(b.nextFetchAt!))[0];
  const failing = active?.filter(s => s.health === "failing");
  const overdue = due?.nextFetchAt ? new Date(+new Date(due.nextFetchAt) + 30*minute) : null;
  const fresh = ingested?.[0];
  const last = published?.[0];
  // A run writes its articles before it stamps last_ok_at. Compare a whole source interval.
  const quiet = latest?.lastOkAt && (!fresh || fresh.at.getTime() < +new Date(latest.lastOkAt) - latest.intervalMinutes*minute);
  const waiting = grouping?.oldestAt && new Date(grouping.oldestAt.getTime()+10*minute);
  const late = last && new Date(last.at.getTime()+6*hour);
  const today = dueDaily(now);
  // Last 60 due editions, bounded by the first observed one. Never invent pre-launch gaps.
  const known = new Set(daily?.map(row => row.key));
  const history = Array.from({ length: 60 }, (_,i) => addDays(today,i-59)).filter(day => day >= (daily?.at(-1)?.key ?? today));
  const dailyHistory = daily?.length ? {
    start: history[0], due: today, expected: history.length, published: history.filter(day => known.has(day)).length,
    missing: history.filter(day => day !== today && !known.has(day)), dueMissing: !known.has(today),
  } : null;
  const dailyDue = beijingAt(today, EDITION_TIMES.daily);
  const exhausted = budgets?.filter(b=>b.minute >= b.perMinute || b.hour >= b.perHour || b.day >= b.perDay);
  const diskDue = storage && new Date(Date.parse(storage.sampledAt)+2*hour);
  const lowDisks = process.env.ALERT_THRESHOLDS_ENABLED === "true"
    ? storage?.disks.filter(d => d.freeBytes/d.totalBytes < 0.2 || (d.daysLeft !== null && d.daysLeft < 3)).length
    : null;
  const local = backup?.localAt;
  const remote = backup?.uploadedAt;
  const scheduled = backupConfigured();
  const backupToday = beijingAt(beijingDate(now), "04:10");
  const backupNext = scheduled ? new Date(backupToday.getTime() + (backupToday <= now ? 24*hour : 0)) : null;
  const steps: OverviewStep[] = [];
  function add(key: OverviewStep["key"], title: string, state: OverviewStep["state"], hint: string, href: string,
    success?: string | Date | null, next?: string | Date | null, since?: Date | null, affected?: number | null) {
    steps.push({ key, title, state, hint, href, lastSuccessAt: iso(success), nextAt: iso(next),
      since: state === "failed" || state === "stale" ? iso(since) : null, affected: affected ?? null });
  }
  add("collect","抓取", !collecting ? "off" : !sources ? "unknown" : failed("sources.schedule") || failing?.length ? "failed"
      : stale || (overdue && overdue < now) ? "stale" : latest ? "ok" : "idle",
    !active ? "信源统计缺失" : failing?.length ? `${failing.length} 个信源连续失败` : `${active.length} 个编辑信源启用`,
    failing?.[0] ? source(failing[0].id) : due && overdue && overdue < now ? source(due.id) : latest ? source(latest.id) : "/admin/sources?enabled=true", latest?.lastOkAt,
    collecting && active?.length ? due?.nextFetchAt ?? tick(1) : null, failed("sources.schedule")?.since ?? stale ?? (overdue && overdue < now ? overdue : null), failing?.length);
  add("ingest","入库", !collecting ? "off" : !ingested || !sources ? "unknown" : stale ? "stale" : quiet ? "quiet" : fresh ? "ok" : "idle",
    quiet ? "最近一个采集周期无新增" : "编辑信源最近入库", fresh ? item(fresh.id) : "#sources", fresh?.at,
    collecting ? due?.nextFetchAt : null, stale);
  add("score","评分", !config.modelCallsEnabled ? "off" : !queue || !worker ? "unknown" : queue.failed || failed("content.sweep") ? "failed"
      : stale ? "stale" : queue.budgetWaiting ? "budget" : score ? "ok" : queue.pending ? "waiting" : "idle",
    !queue ? "处理统计缺失" : queue.failed ? `终态失败 ${queue.failed} 篇` : queue.budgetWaiting ? `${queue.budgetWaiting} 篇等待额度`
      : !worker?.current ? "未核实当前版本" : score ? `本次启动后 · 待处理 ${queue.pending}` : "本次启动后尚无实评",
    item(queue?.failedId ?? queue?.oldestId ?? score?.id), score?.at, config.modelCallsEnabled ? queue?.retryAt ?? tick(5) : null,
    failed("content.sweep")?.since ?? stale, queue ? queue.failed || queue.pending : null);
  add("group","归组", !grouping ? "unknown" : grouping.failed ? "failed" : stale || (waiting && waiting <= now) ? "stale"
      : grouping.waiting ? "waiting" : grouping.last ? "ok" : "idle",
    grouping ? `精选候选待定 ${grouping.waiting} · 失败 ${grouping.failed}` : "归组统计缺失",
    item(grouping?.example), grouping?.last, tick(10), stale ?? (waiting && waiting <= now ? waiting : null), grouping?.waiting);
  add("publish","发布", !last ? "unknown" : late && late <= now ? "stale" : "ok",
    !last ? "缺少公开入池时间" : "当前公开列表 · 按入池时间", last ? item(last.id) : "/all", last?.at, null, late);
  add("daily","日报", !daily ? "unknown" : daily[0]?.key === today ? "ok" : failed("reports.compose") ? "failed" : daily.length ? "stale" : "idle",
    daily?.[0] ? `最近一期 ${daily[0].key}` : "尚无日报记录", daily?.[0]?.key === today ? "/daily" : "/admin/runs", daily?.[0]?.at,
    daily?.[0]?.key === today ? beijingAt(addDays(today,1),EDITION_TIMES.daily) : tick(30), failed("reports.compose")?.since ?? dailyDue);
  add("budget","预算与费用", !budgets ? "unknown" : exhausted?.length ? "budget" : budgets.length ? "ok" : "idle",
    exhausted?.length ? `${exhausted.length} 项已达上限或暂停` : `窗口内 ${costs?.reduce((sum,c)=>sum+c.attempts,0) ?? "未知"} 次尝试`, "#budget",
    budgets ? now : null, null, null, exhausted?.length);
  add("disk","磁盘", failed("ops.overview") ? "failed" : !storage ? "idle" : !storage.disks.length ? "unknown"
      : diskDue && diskDue <= now ? "stale" : lowDisks ? "low" : "ok",
    storage?.disks.length ? `最低可用 ${Math.floor(100*Math.min(...storage.disks.map(d=>d.freeBytes/d.totalBytes)))}%` : "等待可用容量样本",
    "#storage", storage?.sampledAt, tick(60,7), failed("ops.overview")?.since ?? diskDue, lowDisks);
  add("backup","备份", failed("ops.backup") ? "failed" : !scheduled ? "off" : !backup ? "unknown" : !remote ? "idle"
      : time-Date.parse(remote)>25*hour ? "stale" : "ok", !local ? "缺少已核对清单" : remote ? "已生成并上传" : "仅核实本地生成",
    "#storage", remote, backupNext, failed("ops.backup")?.since ?? (remote ? new Date(Date.parse(remote)+25*hour) : null));
  add("mail","告警邮件", !mail ? "unknown" : !mail.enabled ? "off" : !mail.configured || mail.failed ? "failed"
      : mail.mutedUntil || mail.pending || mail.unknown ? "waiting" : mail.lastSentAt ? "ok" : "idle",
    !mail ? "投递状态缺失" : mail.mutedUntil ? "维护静默中" : `排队 ${mail.pending} · 待核对 ${mail.unknown}`, "#mail",
    mail?.lastSentAt, mail?.enabled ? tick(10) : null, null, mail ? mail.failed+mail.unknown : null);
  return {
    enabled: true, timezone: BEIJING_TIMEZONE, days, from: windowStart(days, now).toISOString(), through: now.toISOString(),
    sampledAt: new Date().toISOString(), sources, costs, budgets, storage, mail, backup, steps, queue, queuedJobs, issues, dailyHistory,
    worker: worker && { alive: worker.alive, current: worker.current, at: worker.at, release: worker.release },
  };
}
