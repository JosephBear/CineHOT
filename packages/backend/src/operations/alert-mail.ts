// Business signals are recorded here even while email is off. The independent public
// monitor uses its own SQLite store and never imports this module.
import { audit, Conflict } from "../audit.ts";
import { config } from "../config.ts";
import { sql, type Db, type Tx } from "../db.ts";
import { claim, dispatch, done, mailConfig, openIncident, settle, type Incident, type Signal } from "./alert-channel.ts";

const site = new URL(config.siteUrl).host;
const date = (n: number | null) => n === null ? null : new Date(n);
const iso = (d: Date | null) => d?.toISOString() ?? null;

async function maintenance(db: Db, now: number) {
  const [row] = await db<{ value: { mutedUntil: string | null } }[]>`SELECT value FROM settings WHERE key = 'alerts.maintenance'`;
  const until = row?.value.mutedUntil;
  return until && Date.parse(until) > now ? until : null;
}

export async function setAlertMaintenance(until: string | null, reason: string, actor: string) {
  const now = Date.now();
  if (!actor || (until === null ? reason !== "cancel" :
    !["upgrade", "backup", "repair"].includes(reason) || typeof until !== "string" ||
      !(Date.parse(until) > now && Date.parse(until) <= now + 86_400_000))) throw new Conflict("请核对静默原因和结束时间，最长 24 小时");
  const after = { mutedUntil: until === null ? null : new Date(until).toISOString() };
  await sql.begin(async tx => {
    await tx`SELECT pg_advisory_xact_lock(hashtext('alerts.maintenance'))`;
    const before = { mutedUntil: await maintenance(tx, now) };
    await tx`INSERT INTO settings (key,value,updated_by) VALUES ('alerts.maintenance', ${tx.json(after)}, ${actor})
      ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value,updated_by=EXCLUDED.updated_by,updated_at=now()`;
    await audit(actor, "alert.maintenance", "alerts:mail", reason, before, after, { db: tx });
  });
  return after;
}

async function save(tx: Tx, scope: string, e: Incident) {
  await tx`INSERT INTO alert_mail_incidents (id, site, scope, object_key, snapshot, recovered_at, done)
    VALUES (${e.id}, ${site}, ${scope}, ${e.signal.key}, ${tx.json(e)}, ${date(e.recoveredAt)}, ${done(e)})
    ON CONFLICT (id) DO UPDATE SET snapshot=EXCLUDED.snapshot, recovered_at=EXCLUDED.recovered_at, done=EXCLUDED.done`;
  const d = e.delivery;
  if (!d) return;
  await tx`INSERT INTO alert_mail_deliveries (id, incident_id, kind, sequence, level, status, attempts, attempted_at, sent_at)
    VALUES (${d.id}, ${e.id}, ${d.kind}, ${d.sequence}, ${d.level}, ${d.status}, ${d.attempts}, ${date(d.attemptedAt)}, ${date(d.sentAt)})
    ON CONFLICT (id) DO UPDATE SET status=EXCLUDED.status, attempts=EXCLUDED.attempts, attempted_at=EXCLUDED.attempted_at, sent_at=EXCLUDED.sent_at`;
}

export async function reconcileAlertDelivery(id: string, result: "sent" | "failed", reason: string, actor: string) {
  if (!actor || reason !== "provider_checked" || !["sent", "failed"].includes(result) ||
      typeof id !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) throw new Conflict("请先核对中继投递记录");
  const after = { id, status: result };
  await sql.begin(async tx => {
    const [row] = await tx<{ snapshot: Incident; scope: string }[]>`SELECT i.snapshot, i.scope FROM alert_mail_incidents i
      JOIN alert_mail_deliveries d ON i.id=d.incident_id WHERE d.id=${id} AND i.site=${site} FOR UPDATE OF i`;
    if (row?.snapshot.delivery?.id !== id || row.snapshot.delivery.status !== "unknown") throw new Conflict("没有这条待核对记录");
    settle(row.snapshot, result);
    await save(tx, row.scope, row.snapshot);
    await audit(actor, "alert.reconcile", `alert-mail:${id}`, reason, { id, status: "unknown" }, after, { db: tx });
  });
  return after;
}

export async function readAlertMailStatus() {
  const [r] = await sql<{ sent: Date | null; attempted: Date | null; pending: number; failed: number; historical_failed: number; unknown: number }[]>`
    SELECT max(sent_at) sent, max(attempted_at) attempted,
      count(*) FILTER (WHERE status IN ('pending', 'sending'))::int pending,
      count(*) FILTER (WHERE status='failed' AND i.recovered_at IS NULL)::int failed,
      count(*) FILTER (WHERE status='failed' AND i.recovered_at IS NOT NULL)::int historical_failed,
      count(*) FILTER (WHERE status='unknown')::int unknown
    FROM alert_mail_deliveries d JOIN alert_mail_incidents i ON d.incident_id=i.id WHERE i.site=${site}`;
  return { enabled: process.env.ALERT_MAIL_ENABLED === "true", configured: !!mailConfig(process.env),
    lastSentAt: iso(r.sent), lastAttemptAt: iso(r.attempted), pending: r.pending, failed: r.failed, historicalFailed: r.historical_failed, unknown: r.unknown,
    mutedUntil: await maintenance(sql, Date.now()) };
}

export async function readAlertMailHistory() {
  const rows = await sql<{ snapshot: Incident; id: string; level: Signal["level"]; kind: NonNullable<Incident["delivery"]>["kind"];
    status: NonNullable<Incident["delivery"]>["status"]; attempts: number; attempted_at: Date | null; sent_at: Date | null }[]>`
    SELECT i.snapshot, d.id, d.kind, d.level, d.status, d.attempts, d.attempted_at, d.sent_at
    FROM alert_mail_deliveries d JOIN alert_mail_incidents i ON d.incident_id=i.id WHERE i.site=${site}
    ORDER BY (d.status='unknown') DESC, d.attempted_at DESC, d.id LIMIT 20`;
  return rows.map(({ snapshot: e, id, level, kind, status, attempts, attempted_at, sent_at }) => ({
    id, issue: e.signal.issue, level, kind, status, attempts, firstAt: new Date(e.firstAt).toISOString(),
    lastAt: new Date(e.lastAt).toISOString(), attemptedAt: iso(attempted_at), sentAt: iso(sent_at), recoveredAt: iso(date(e.recoveredAt)),
  }));
}

// A scope is one complete observation. Missing samples must not imply recovery.
export async function checkAlertMail(scope: string, signals: Signal[], now: number, observed: (key: string, signal: Signal, db: Tx) => boolean | Promise<boolean> = () => true) {
  const relay = process.env.ALERT_MAIL_ENABLED === "true" && mailConfig(process.env);
  const batch = await sql.begin(async tx => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${"alert-mail:" + scope}))`;
    const enabled = !!relay && !await maintenance(tx, now);
    const rows = await tx<{ snapshot: Incident }[]>`SELECT snapshot FROM alert_mail_incidents
      WHERE site=${site} AND scope=${scope} AND NOT done FOR UPDATE`;
    const events = rows.map(row => row.snapshot);
    const active = new Set(events.filter(e => e.recoveredAt === null).map(e => e.signal.key));
    const current = new Map(signals.map(s => [s.key, s]));
    for (const s of current.values()) if (!active.has(s.key)) events.push(openIncident(s, now));
    const claimed: Incident[] = [];
    for (const e of events) {
      const signal = current.get(e.signal.key) ?? (await observed(e.signal.key, e.signal, tx) ? null : undefined);
      if (signal === undefined && e.delivery?.status !== "sending") continue;
      const previous = e.delivery;
      if (claim(e, signal, now, enabled)) claimed.push(e);
      if (previous?.status === "cancelled" && e.delivery !== previous)
        await tx`UPDATE alert_mail_deliveries SET status='cancelled' WHERE id=${previous.id}`;
      await save(tx, scope, e);
    }
    return claimed;
  });
  if (!relay) return;
  for (const e of batch) {
    const result = await dispatch(e, site, relay);
    await sql.begin(async tx => {
      const [{ snapshot }] = await tx<{ snapshot: Incident }[]>`SELECT snapshot FROM alert_mail_incidents WHERE id=${e.id} FOR UPDATE`;
      if (snapshot.delivery?.id !== e.delivery!.id || snapshot.delivery.status !== "sending") return;
      settle(snapshot, result);
      await save(tx, scope, snapshot);
    });
  }
}
