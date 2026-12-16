import { gate, Reply, stub } from "./setup.ts";
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { getBoss, stopBoss } from "@aihot/backend/jobs/queue";
import { checkAlerts } from "@aihot/backend/operations/alerts";
import { checkWorkerHeartbeat } from "@aihot/backend/operations/watch";
import { beijingDate } from "@aihot/contracts/time";

const messages: { to: string; subject: string; text: string; id: string }[] = [];
let response: unknown;
let onMessage: (() => void) | undefined;
const relay = await stub((_n, req) => {
  messages.push(JSON.parse(req.body));
  onMessage?.();
  return response;
});

const minute = 60_000;
const actor = "admin:fixture";
async function heartbeat(stale = true) {
  await sql`INSERT INTO settings(key, value, updated_by, updated_at) VALUES('heartbeat.worker','{}','test',${new Date(Date.now() - (stale ? 40 : 0) * minute)})
    ON CONFLICT(key) DO UPDATE SET updated_at=EXCLUDED.updated_at`;
}
before(async () => {
  await getBoss();
  process.env.COLLECT_ENABLED = "false";
  process.env.MODEL_CALLS_ENABLED = "false";
  process.env.ALERT_MAIL_URL = relay.url;
  process.env.ALERT_MAIL_TOKEN = "fixture-secret";
  process.env.ALERT_MAIL_TO = "ops@example.test";
});
beforeEach(async () => {
  response = { accepted: true };
  messages.length = 0;
  process.env.ALERT_MAIL_ENABLED = "true";
  process.env.ALERT_THRESHOLDS_ENABLED = "false";
  process.env.COLLECT_ENABLED = "false";
  process.env.MODEL_CALLS_ENABLED = "false";
  await sql`DELETE FROM alert_mail_deliveries`;
  await sql`DELETE FROM alert_mail_incidents`;
  await sql`DELETE FROM settings WHERE key IN ('heartbeat.worker','watchdog.worker','alerts.maintenance','alerts.state')`;
});
after(async () => {
  await relay.close();
  await stopBoss();
  await closeDb();
});

test("API reports the stopped worker and recovery once, even during an overlapping restart", async () => {
  await heartbeat();
  await Promise.all([checkWorkerHeartbeat(), checkWorkerHeartbeat()]);
  assert.equal(messages.length, 1);
  await heartbeat(false);
  await checkWorkerHeartbeat();
  await checkWorkerHeartbeat();
  assert.equal(messages.length, 2);
  assert.equal(messages[0].to, "ops@example.test");
  assert.match(messages[0].text, /worker.*心跳/i);
  assert.match(messages[1].text, /持续.*40.*分钟/);
  assert.match(messages[1].subject, /恢复/);
  const { readAlertMailHistory } = await import("@aihot/backend/operations/alert-mail");
  const history = await readAlertMailHistory();
  assert.deepEqual(history.map(h => h.kind).sort(), ["open", "recovery"]);
  assert.ok(history.every(h => h.sentAt && h.recoveredAt && h.attempts === 1));
  assert.doesNotMatch(JSON.stringify(history), /fixture-secret|example\.test/);
});

test("disabled delivery, invalid addresses and a maintenance window never leak a deferred outage", async () => {
  const { readAlertMailStatus, setAlertMaintenance } = await import("@aihot/backend/operations/alert-mail");
  const now = Date.now();
  await heartbeat();
  process.env.ALERT_MAIL_ENABLED = "1";
  await checkWorkerHeartbeat();
  assert.equal((await readAlertMailStatus()).enabled, false);
  process.env.ALERT_MAIL_ENABLED = "true";
  process.env.ALERT_MAIL_TO = "bad@example.test\r\nBcc:other@example.test";
  await checkWorkerHeartbeat();
  assert.equal((await readAlertMailStatus()).configured, false);
  process.env.ALERT_MAIL_TO = "ops@example.test";
  await assert.rejects(setAlertMaintenance(new Date(now + 25 * 3600_000).toISOString(), "upgrade", actor));
  await assert.rejects(setAlertMaintenance(null, "private@example.test", actor));
  const until = new Date(now + minute).toISOString();
  await setAlertMaintenance(until, "upgrade", actor);
  assert.equal((await readAlertMailStatus()).mutedUntil, until);
  await checkWorkerHeartbeat();
  await heartbeat(false);
  await checkWorkerHeartbeat();
  await setAlertMaintenance(null, "cancel", actor);
  await checkWorkerHeartbeat();
  assert.equal(messages.length, 0);
  assert.equal((await sql`SELECT * FROM audit_log WHERE actor=${actor} AND action='alert.maintenance'`).length, 2);
});

test("an ambiguous acceptance blocks all retries until an audited reconciliation", async () => {
  const { readAlertMailHistory, readAlertMailStatus, reconcileAlertDelivery } = await import("@aihot/backend/operations/alert-mail");
  await heartbeat();
  response = new Reply(502, { error: "private@example.test" });
  await checkWorkerHeartbeat();
  response = { accepted: true };
  await checkWorkerHeartbeat();
  await heartbeat(false);
  await checkWorkerHeartbeat();
  assert.equal(messages.length, 1);
  const status = await readAlertMailStatus();
  assert.equal(status.unknown, 1);
  const [row] = await readAlertMailHistory();
  assert.equal(row.status, "unknown");
  assert.equal(row.id, messages[0].id);
  assert.doesNotMatch(JSON.stringify([status, row]), /private|fixture-secret|example\.test/);
  await assert.rejects(reconcileAlertDelivery(row.id, "sent", " ", actor));
  await reconcileAlertDelivery(row.id, "sent", "provider_checked", actor);
  await assert.rejects(reconcileAlertDelivery(row.id, "sent", "provider_checked", actor));
  await checkWorkerHeartbeat();
  assert.equal(messages.length, 2);
  assert.match(messages[1].subject, /恢复/);
  assert.equal((await sql`SELECT * FROM audit_log WHERE actor=${actor} AND action='alert.reconcile'`).length, 1);
});

test("daily live attempts warn at 80%, escalate once and clear after a reset, ignoring replay", async () => {
  const now = Date.now();
  const service = "mail-test";
  await sql`INSERT INTO budgets (service,per_minute,per_hour,per_day) VALUES (${service}, 100, 100, 5)`;
  const [{ id }] = await sql`INSERT INTO receipts (logical_key, service, purpose, status) VALUES ('m2',${service},'test','failed') RETURNING id`;
  await sql`INSERT INTO receipt_attempts (service,receipt_id,attempt,status,origin,started_at)
            SELECT ${service}, ${id}, i,'failed', CASE WHEN i=5 THEN 'replay' ELSE 'live' END, ${new Date(now - minute)} FROM generate_series(1,5) i`;
  await checkAlerts(now);
  assert.equal(messages.length, 0);
  process.env.ALERT_THRESHOLDS_ENABLED = "true";
  await checkAlerts(now + minute);
  await checkAlerts(now + 10 * minute);
  assert.equal(messages.length, 1);
  assert.match(messages[0].text, /4\s*\/\s*5/);
  await sql`UPDATE receipt_attempts SET origin = 'live' WHERE receipt_id=${id}`;
  await checkAlerts(now + 20 * minute);
  assert.match(messages[1].subject, /升级/);
  await sql`UPDATE budgets SET per_hour=0 WHERE service=${service}`;
  await checkAlerts(now + 25 * minute);
  assert.equal(messages.length, 2, "pausing cannot prove that capacity has recovered");
  await sql`UPDATE budgets SET per_hour=100, daily_reset_at=now() WHERE service=${service}`;
  await checkAlerts(now + 30 * minute);
  assert.match(messages[2].subject, /恢复/);
  await sql`DELETE FROM budgets WHERE service=${service}`;
});

test("the last live call rolling out of a budget window can confirm recovery", async () => {
  const { businessMail } = await import("@aihot/backend/operations/alert-signals");
  const t = Date.now();
  process.env.ALERT_THRESHOLDS_ENABLED = "true";
  await sql`INSERT INTO budgets(service,per_minute,per_hour,per_day) VALUES ('window-mail',100,100,1)`;
  await sql`WITH request AS (INSERT INTO receipts (logical_key, service, purpose, status)
    VALUES ('time-window','window-mail','test','failed') RETURNING id)
    INSERT INTO receipt_attempts(receipt_id,attempt,service,status,started_at)
    SELECT id,1,'window-mail','failed',${new Date(t)} FROM request`;
  await businessMail([],t);
  await businessMail([],t+1440*minute);
  assert.equal(messages.length,2);
  assert.match(messages[1].subject,/恢复/);
  await sql`DELETE FROM budgets WHERE service='window-mail'`;
});

test("expired maintenance resumes a live issue, rejected deliveries back off and stop after three attempts", async () => {
  const { checkAlertMail, setAlertMaintenance, readAlertMailHistory } = await import("@aihot/backend/operations/alert-mail");
  const now = Date.now();
  await setAlertMaintenance(new Date(now + minute).toISOString(), "repair", actor);
  response = new Reply(429, { accepted: false });
  const round = (m: number) => checkAlertMail("test", [{
    key: "retry", level: "now", issue: "异常", impact: "推送", evidence: "失败", action: "核对",
  }], now + m * minute);
  await round(0);
  assert.equal(messages.length, 0);
  for (const m of [1, 3, 5, 6, 20]) await round(m);
  assert.equal(messages.length, 2);
  for (const m of [21, 210, 1440]) await round(m);
  assert.equal(messages.length, 3);
  assert.equal(new Set(messages.map(m => m.id)).size, 1);
  assert.equal((await readAlertMailHistory()).find(d => d.id === messages[0].id)?.status, "failed");
});

test("missing and stale disk samples do not clear incidents, the trend escalates before 10%", async () => {
  const { checkDiskSpace } = await import("@aihot/backend/operations/alert-signals");
  const now = Date.now();
  const at = (m: number) => new Date(now + minute * m).toISOString();
  const sample = (freeBytes: number, daysLeft: number | null, m = 0) => ({
    sampledAt: at(m), disks: [{ id: "/private/name@example.test", totalBytes: 100, freeBytes, daysLeft }],
  });
  await checkDiskSpace(sample(20, 3), now);
  assert.equal(messages.length, 0);
  await checkDiskSpace(sample(19, null), now);
  await checkDiskSpace(sample(19, 2), now + minute);
  await checkDiskSpace(null, now + 2 * minute);
  await checkDiskSpace(sample(90, 10, -130), now + 3 * minute);
  await checkDiskSpace(sample(90, 10, 45), now + 3 * minute);
  await checkDiskSpace(sample(9, null), now + 4 * minute);
  assert.equal(messages.length, 2);
  assert.match(messages[1].subject, /升级/);
  assert.doesNotMatch(JSON.stringify(messages.map(m => m.text)), /private|example\.test/);
  await checkDiskSpace(sample(21, null), now + 5 * minute);
  assert.match(messages[2].subject, /恢复/);
});

test("a missing disk sample still exposes an interrupted send for reconciliation without declaring recovery", async () => {
  const { checkDiskSpace } = await import("@aihot/backend/operations/alert-signals");
  const { readAlertMailStatus, readAlertMailHistory } = await import("@aihot/backend/operations/alert-mail");
  const t = Date.now();
  const sample = { sampledAt:new Date(t).toISOString(),disks:[{id:"test",totalBytes:100,freeBytes:5,daysLeft:null}] };
  const started = gate();
  const finish = gate<{ accepted:boolean }>();
  onMessage = () => started.open();
  response = finish.promise;
  const pending = checkDiskSpace(sample, t);
  try {
    await started.promise;
    await checkDiskSpace(null, t + 3 * minute);
    assert.equal((await readAlertMailStatus()).unknown, 1);
  } finally {
    onMessage = undefined;
    finish.open({ accepted:true });
    await pending;
  }
  const [delivery] = await readAlertMailHistory();
  assert.equal(delivery.status,"unknown");
  assert.equal(delivery.recoveredAt,null);
  assert.equal(messages.length,1);
});

test("a slow source with successful fetches stays quiet until the public list lags behind actual input", async (t) => {
  const { upsertMaterial } = await import("@aihot/backend/content/materials");
  const now = Date.now();
  // Isolate list freshness from the daily deadline, even when run after today's edition is due.
  const today = beijingDate(now);
  await sql`INSERT INTO reports (kind,key,window_start,window_end,content,generated_at)
    VALUES ('daily',${today},now()-interval '1 day',now(),'{}',now())`;
  t.after(async () => { await sql`DELETE FROM reports WHERE kind='daily' AND key=${today}`; });
  process.env.COLLECT_ENABLED = "true";
  process.env.MODEL_CALLS_ENABLED = "true";
  process.env.ALERT_THRESHOLDS_ENABLED = "true";
  await sql`INSERT INTO sources(id, name, kind, created_at) VALUES ('slow', 'private@example.test', 'rss', now()-interval '3 months')`;
  let articleId = "";
  for (const days of [39, 29, 19, 9]) {
    articleId = (await upsertMaterial({ sourceId: "slow", title: "private", url: `https://example.test/${days}`, bodyStatus: "none", via: "fetch" })).articleId;
    await sql`UPDATE articles SET discovered_at=${new Date(now - days * 86400_000)}, created_at=${new Date(now - days * 86400_000)}, processing_state='analyzed' WHERE id=${articleId}`;
    await sql`UPDATE article_discoveries SET discovered_at=${new Date(now - days * 86400_000)} WHERE article_id=${articleId}`;
  }
  await sql`INSERT INTO publications(article_id,source_id,title,channel,url,discovered_at,timeline_at,sort_at,listed_at,eligible)
    VALUES (${articleId},'slow','private','news','https://example.test',now()-interval '9 days',now()-interval '9 days',now()-interval '9 days',now()-interval '9 days',true)`;
  await sql`INSERT INTO fetch_runs(source_id, started_at, finished_at, status) VALUES ('slow',now()-interval '1 hour',now(),'ok')`;
  await checkAlerts(now);
  assert.equal(messages.length, 0);
  await upsertMaterial({ sourceId: "slow", title: "new", url: "https://example.test/new", bodyStatus: "none", via: "fetch" });
  await checkAlerts(now + minute * 5);
  assert.equal(messages.length, 1);
  assert.match(messages[0].subject, /列表/);
  assert.match(messages[0].text, /抓取.*待处理.*评分/);
  assert.doesNotMatch(JSON.stringify(messages), /private|停止采集/);
  await sql`UPDATE publications SET listed_at=now()`;
  await checkAlerts(now + minute * 10);
  assert.match(messages[1].subject, /恢复/);
});

test("a reminder rejected just before recovery cannot leave an orphaned retry", async () => {
  const { checkAlertMail, readAlertMailStatus } = await import("@aihot/backend/operations/alert-mail");
  const t = Date.now();
  const signal = { key: "retry", issue: "异常", impact: "推送", evidence: "失败", action: "核对", level: "now" as const };
  await checkAlertMail("test", [signal], t);
  response = { accepted: false };
  await checkAlertMail("test", [signal], t + 59 * minute);
  assert.equal(messages.length, 1);
  await checkAlertMail("test", [signal], t + 60 * minute);
  response = { accepted: true };
  await checkAlertMail("test", [], t + 61 * minute);
  assert.match(messages[2].subject, /恢复/);
  assert.equal((await readAlertMailStatus()).pending, 0);
});

test("rate limits and reminders survive budget fluctuations in a single prolonged incident", async () => {
  const { checkAlertMail } = await import("@aihot/backend/operations/alert-mail");
  const t = Date.now();
  const round = (m: number, level: "now" | "today") => checkAlertMail("test", [{
    key: "stable", issue: "预算", impact: "评分", evidence: "次数", action: "核对", level,
  }], t + m * minute);
  await round(0, "today");
  await round(1440, "today");
  await round(1445, "now");
  await round(1505, "now");
  await round(2945, "today");
  await round(2950, "now");
  assert.equal(messages.length, 5);
  assert.equal(messages.filter(m => m.subject.includes("升级")).length, 1);
});

test("mail status is admin only, maintenance requires CSRF and clients cannot set the recipient", async () => {
  const { config } = await import("@aihot/backend/config");
  const { buildApp } = await import("../apps/api/src/app.ts");
  const app = await buildApp();
  const saved = config.devAdmin;
  const url = "/api/admin/alerts/maintenance";
  const payload = { until: new Date(Date.now() + minute).toISOString(), reason: "backup" };
  try {
    config.devAdmin = null;
    assert.equal((await app.inject({ url: "/api/admin/alerts/mail" })).statusCode, 401);
    assert.equal((await app.inject({ url, method: "POST", payload })).statusCode, 401);
    config.devAdmin = { displayName: "Fixture" };
    assert.equal((await app.inject({ url, method: "POST", payload })).statusCode, 403);
    const headers = { "x-csrf-token": "dev" };
    const bad = await app.inject({ url, method: "POST", headers, payload: { ...payload, to: "other@example.test" } });
    assert.equal(bad.statusCode, 400);
    assert.doesNotMatch(bad.body, /example\.test/);
    assert.equal((await app.inject({ url, method: "POST", headers, payload })).statusCode, 200);
    const result = await app.inject({ url: "/api/admin/alerts/mail" });
    assert.equal(result.statusCode, 200);
    assert.equal(result.json().status.mutedUntil, payload.until);
    assert.match(String(result.headers["cache-control"]), /no-store/);
    assert.doesNotMatch(result.body, /fixture-secret|example\.test/);
  } finally {
    config.devAdmin = saved;
    await app.close();
  }
});

test("an absent daily needs its own published edition before recovery, even when paused or out of the scan window", async () => {
  const { businessMail } = await import("@aihot/backend/operations/alert-signals");
  const t = Date.UTC(2026, 7, 3, 12);
  const day = 1440 * minute;
  const daily = { key: "report.daily:2026-08-03", level: "now" as const, title: "missing" };
  const publish = async (key: string) => sql`INSERT INTO reports (kind,key,window_start,window_end,content,generated_at)
    VALUES ('daily',${key},now()-interval '1 day',now(),'{}',now())`;
  process.env.COLLECT_ENABLED = process.env.MODEL_CALLS_ENABLED = "true";
  await businessMail([daily], t);
  process.env.MODEL_CALLS_ENABLED = "false";
  await businessMail([], t + 10 * minute);
  assert.equal(messages.length, 1, "pausing does not publish the issue");
  process.env.MODEL_CALLS_ENABLED = "true";
  await publish("2026-08-04");
  await businessMail([], t + 8 * day);
  assert.equal(messages.length, 1, "expiry and other editions leave it unresolved");
  await publish("2026-08-03");
  await businessMail([], t + 9 * day);
  await businessMail([], t + 10 * day);
  assert.equal(messages.length, 2);
  assert.match(messages[1].subject, /恢复/);
});

test("a provider switched out of use stays unresolved at later priority", async () => {
  const { businessMail } = await import("@aihot/backend/operations/alert-signals");
  const t = Date.now();
  const problem = { key: "provider.refused.llm:retired-model", title: "sensitive" };
  await businessMail([{ ...problem, level: "today" }], t);
  await businessMail([{ ...problem, level: "later" }], t + 1500 * minute);
  assert.equal(messages.length, 1);
  assert.doesNotMatch(JSON.stringify(messages), /sensitive|retired-model/);
  await businessMail([], t + 1510 * minute);
  assert.match(messages[1].subject, /恢复/);
});

const recurring = { key: "again", level: "now" as const, issue: "重复故障", impact: "内容", evidence: "未完成", action: "核对" };

test("a new outage supersedes the deferred recovery of the previous occurrence", async () => {
  const { checkAlertMail, setAlertMaintenance } = await import("@aihot/backend/operations/alert-mail");
  const t = Date.now();
  await checkAlertMail("repeat", [recurring], t);
  await setAlertMaintenance(new Date(t + 2 * minute).toISOString(), "repair", actor);
  await checkAlertMail("repeat", [], t + minute);
  await checkAlertMail("repeat", [recurring], t + 3 * minute);
  assert.equal(messages.length, 2);
  assert.ok(messages.every(m => m.subject.includes("故障")));
  await checkAlertMail("repeat", [], t + 4 * minute);
  assert.equal(messages.length, 3);
  assert.match(messages[2].subject, /恢复/);
});

test("reconciling an old unknown acceptance cannot send a stale recovery in a newer incident", async () => {
  const { checkAlertMail, reconcileAlertDelivery } = await import("@aihot/backend/operations/alert-mail");
  const t = Date.now();
  response = new Reply(502, {});
  await checkAlertMail("repeat", [recurring], t);
  response = { accepted: true };
  await checkAlertMail("repeat", [], t + minute);
  await checkAlertMail("repeat", [recurring], t + 2 * minute);
  await reconcileAlertDelivery(messages[0].id, "sent", "provider_checked", actor);
  await checkAlertMail("repeat", [recurring], t + 3 * minute);
  assert.equal(messages.length, 2);
  await checkAlertMail("repeat", [], t + 4 * minute);
  assert.equal(messages.length, 3);
  assert.match(messages[2].subject, /恢复/);
});

test("a resolved outage leaves its unsuccessful delivery in history, not in current failures", async () => {
  const { checkAlertMail, readAlertMailStatus, readAlertMailHistory } = await import("@aihot/backend/operations/alert-mail");
  const t = Date.now();
  response = { accepted: false };
  for (const m of [0, 5, 20]) await checkAlertMail("closed", [recurring], t + m * minute);
  assert.equal((await readAlertMailStatus()).failed, 1);
  await checkAlertMail("closed", [], t + 21 * minute);
  const status = await readAlertMailStatus();
  assert.equal(status.failed, 0);
  assert.equal(status.historicalFailed, 1);
  const [previous] = await readAlertMailHistory();
  assert.equal(previous.status, "failed");
  assert.ok(previous.recoveredAt);
});
