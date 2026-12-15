// Isolated Node 24 entry point. No dotenv loader, site imports, DB URL or private API.
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { claim, dispatch, done, endpoint, mailConfig, openIncident, settle,
  type Incident, type Signal } from "../../packages/backend/src/operations/alert-channel.ts";

const interval = 5 * 60_000;
const deadline = 12 * 60_000;
type Observation = { at: number; failed: boolean; since: number; count: number };
type State = { last?: Observation; mutedUntil?: number | null };

async function probe(url: URL) {
  const paths = ["/api/health", "/", "/api/v1/items?mode=all&limit=1"];
  const names = ["健康接口或数据库", "首页", "公开列表"];
  const issues = await Promise.all(paths.map(async (path, i) => {
    try {
      const response = await fetch(new URL(path, url), { redirect: "error", signal: AbortSignal.timeout(10_000),
        headers: { "cache-control": "no-cache" } });
      if (!response.ok) {
        await response.body?.cancel();
        return names[i];
      }
      if (i === 1) {
        const html = await response.text();
        return /<html\b/i.test(html) ? null : names[i];
      }
      const data = await response.json() as { ok?: boolean; db?: string; items?: unknown[] };
      // An empty or stale list is a business signal for the worker. Availability is separate.
      const ok = i === 0 ? data.ok === true && data.db === "ok" : Array.isArray(data.items);
      return ok ? null : names[i];
    } catch { return names[i]; }
  }));
  return issues.filter(Boolean).join("、");
}

function heartbeatMissing(file: string, now: number) {
  try {
    const age = now - Number(readFileSync(file, "utf8"));
    return !(age >= -60_000 && age < deadline);
  } catch { return true; }
}

// Transactions are short. The delivery claim always reaches durable storage before HTTP.
function transaction<T>(db: DatabaseSync, work: () => T) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

function save(db: DatabaseSync, event: Incident) {
  db.prepare("INSERT OR REPLACE INTO incidents VALUES (?, ?, ?)").run(event.id, Number(done(event)), JSON.stringify(event));
  const d = event.delivery;
  if (d) db.prepare("INSERT OR REPLACE INTO deliveries VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    d.id, event.id, d.kind, d.status, d.attempts, d.attemptedAt, d.sentAt);
}

function unresolved(db: DatabaseSync): Incident[] {
  return db.prepare("SELECT snapshot FROM incidents WHERE done=0").all().map(r => JSON.parse(String(r.snapshot)));
}

function change(db: DatabaseSync, state: State, args: string[], now: number) {
  const [task, target, result, reason] = args;
  let before: unknown;
  let after: unknown;
  if (task === "maintenance") {
    const until = target === "cancel" ? null : Date.parse(target);
    if (until === null ? result !== "cancel" : !(until > now && until <= now + 86_400_000 &&
      ["upgrade", "backup", "repair"].includes(result))) throw new Error("Invalid maintenance");
    before = state.mutedUntil ?? null;
    after = state.mutedUntil = until;
  } else if (task === "reconcile") {
    const event = unresolved(db).find(e => e.delivery?.id === target);
    if (event?.delivery?.status !== "unknown" || (result !== "sent" && result !== "failed") ||
      reason !== "provider_checked") throw new Error("No matching unknown delivery");
    before = { id: target, status: "unknown" };
    settle(event, result);
    save(db, event);
    after = { id: target, status: result };
  } else throw new Error("Invalid command");
  db.prepare("INSERT INTO audit VALUES (?, ?, ?, ?, ?, ?)").run(now, process.getuid?.() ?? null, task,
    task === "maintenance" ? result : reason, JSON.stringify(before), JSON.stringify(after));
  return after;
}

// A single host and role own each DB. Watch runs independently, reading only a heartbeat
// mirrored from the check site. It needs neither network access to the site nor site credentials.
export async function runProbe(env: NodeJS.ProcessEnv, args: string[], now = Date.now()) {
  if (env.PROBE_ENABLED !== "true") return { status: "disabled" };
  const url = endpoint(env.PROBE_URL);
  const file = env.PROBE_HEARTBEAT_FILE;
  const path = env.PROBE_DB;
  const task = args[0];
  if (!url || url.pathname !== "/" || !path || !isAbsolute(path) || !file || !isAbsolute(file) || file === path)
    throw new Error("Invalid probe configuration");
  const relay = env.ALERT_MAIL_ENABLED === "true" && mailConfig(env);
  const db = new DatabaseSync(path, { timeout: 5000 });
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS monitor (id INTEGER PRIMARY KEY, site TEXT, role TEXT, state TEXT);
      CREATE TABLE IF NOT EXISTS incidents (id TEXT PRIMARY KEY, done INTEGER, snapshot TEXT);
      CREATE TABLE IF NOT EXISTS deliveries (id TEXT PRIMARY KEY, incident TEXT, kind TEXT, status TEXT, attempts INTEGER, attempted INTEGER, sent INTEGER,
        UNIQUE (incident, kind));
      CREATE TABLE IF NOT EXISTS audit (at INTEGER, uid INTEGER, operation TEXT, reason TEXT, previous TEXT, result TEXT);`);
    const load = (): State => {
      const row = db.prepare("SELECT * FROM monitor WHERE id=1").get();
      if (row && (row.site !== url.origin || (row.role && ["check","watch"].includes(task) && row.role !== task)))
        throw new Error("This state file belongs to another site or role");
      return row ? JSON.parse(String(row.state)) : {};
    };
    const write = (state: State) => db.prepare(`INSERT INTO monitor VALUES (1, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET role=coalesce(monitor.role,excluded.role), state=excluded.state`)
      .run(url.origin, ["check","watch"].includes(task) ? task : null, JSON.stringify(state));
    const state = load();
    if (task === "status") return { ...state, deliveries: db.prepare(
      "SELECT * FROM deliveries ORDER BY status='unknown' DESC, attempted DESC LIMIT 20").all() };
    if (task !== "check" && task !== "watch") return transaction(db, () => {
      const state = load();
      const result = change(db, state, args, now);
      write(state);
      return result;
    });
    const watch = task === "watch";
    const period = watch ? 60_000 : interval;
    const slot = (time: number) => Math.floor(time / period);
    const duplicate = (s: State) => !!s.last && slot(s.last.at) >= slot(now);
    if (duplicate(state)) return { status: "duplicate" };
    const failed = watch ? (heartbeatMissing(file, now) ? "探测心跳" : "") : await probe(url);
    const batch = transaction(db, () => {
      const state = load();
      if (duplicate(state)) return null;
      const prev = state.last;
      const continued = prev && prev.failed === !!failed && slot(now) === slot(prev.at) + 1;
      const last = state.last = { at: now, failed: !!failed, since: continued ? prev.since : now, count: continued ? prev.count + 1 : 1 };
      write(state);
      const signal: Signal | null | undefined = !watch && last.count < 2 ? undefined : !failed ? null : {
        key: task, issue: watch ? "站外探测停止上报" : "主站访问异常", level: "now", since: last.since,
        impact: watch ? "无法及时发现主站故障" : "读者可能无法打开主站或浏览内容",
        evidence: watch ? "独立检查点 12 分钟内未收到有效心跳" : `连续 ${last.count} 轮失败，最近异常为${failed}`,
        action: watch ? "检查探测主机、调度和心跳传输" : "检查主站网络、网页、API 与数据库",
      };
      const events = unresolved(db);
      if (signal && !events.some(e => e.recoveredAt === null)) events.push(openIncident(signal, now));
      const claimed: Incident[] = [];
      for (const e of events) {
        if (claim(e, signal, now, !!relay && now >= (state.mutedUntil ?? 0), false)) claimed.push(e);
        save(db, e);
      }
      return claimed;
    });
    if (!batch) return { status: "duplicate" };
    if (relay) for (const event of batch) {
      const result = await dispatch(event, url.host, relay);
      transaction(db, () => {
        const current = unresolved(db).find(e => e.id === event.id);
        if (current?.delivery?.status !== "sending" || current.delivery.id !== event.delivery!.id) return;
        settle(current, result);
        save(db, current);
      });
    }
    if (!watch) {
      const tmp = file + "." + randomUUID();
      writeFileSync(tmp, String(now), { mode: 0o600, flag: "wx" });
      renameSync(tmp, file);
    }
    return { status: failed ? "failed" : "ok", email: relay ? "enabled" : env.ALERT_MAIL_ENABLED === "true" ? "invalid" : "off",
      pendingReview: unresolved(db).filter(e => e.delivery?.status === "unknown").length };
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  process.umask(0o077);
  runProbe(process.env, process.argv.slice(2)).then(result => console.log(JSON.stringify(result))).catch(() => {
    console.error("Probe unavailable. Check settings, state and file permissions.");
    process.exitCode = 1;
  });
}
