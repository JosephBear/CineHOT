// Shared by two independent stores. Keep this module free of backend imports: the off-site
// monitor runs on stock Node, with neither site credentials nor a connection to PostgreSQL.
import { randomUUID } from "node:crypto";

export const REPEAT_MS = { now: 3600_000, today: 86_400_000 };
type Level = keyof typeof REPEAT_MS;
export type Signal = {
  key: string; issue: string; level: Level; impact: string; evidence: string; action: string; since?: number;
  /** The exact overdue edition, so a paused or expired scan can still confirm publication. */
  dailyDate?: string;
};
type Delivery = {
  id: string; kind: "open" | "escalation" | "reminder" | "recovery"; sequence: number; level: Level;
  status: "pending" | "sending" | "sent" | "failed" | "unknown" | "cancelled";
  attempts: number; attemptedAt: number | null; sentAt: number | null;
};
export type Incident = {
  id: string; signal: Signal; firstAt: number; lastAt: number; recoveredAt: number | null;
  /** A newer occurrence now owns the next recovery notice. Keep ambiguous deliveries for reconciliation. */
  superseded?: boolean;
  notifiedAt: number | null; escalated: boolean; reminders: number; delivery: Delivery | null;
};
export function openIncident(signal: Signal, now: number): Incident {
  return { id: randomUUID(), signal, firstAt: Math.min(now, signal.since ?? now), lastAt: now,
    recoveredAt: null, notifiedAt: null, escalated: false, reminders: 0, delivery: null };
}

export function done(event: Incident) {
  const d = event.delivery;
  if (event.recoveredAt === null || (d && ["unknown", "pending", "sending"].includes(d.status))) return false;
  return event.superseded === true || event.notifiedAt === null || d?.kind === "recovery";
}

// undefined is missing evidence (e.g. expired disk samples). Only explicit health can close an event.
// The caller must commit the claim before attempting HTTP. A crash in that gap requires reconciliation.
export function claim(event: Incident, current: Signal | null | undefined, now: number, enabled: boolean, repeat = true) {
  let d = event.delivery;
  if (event.recoveredAt === null && now >= event.lastAt) {
    if (current) {
      event.signal = current;
      event.lastAt = now;
    } else if (current === null) {
      event.recoveredAt = now;
      if (d?.status === "pending") d.status = "cancelled";
    }
  }
  // A muted or unconfirmed delivery can outlive its outage. A later outage permanently
  // retires that recovery, even if the original acceptance is reconciled much later.
  if (event.recoveredAt !== null && current && now >= event.recoveredAt) event.superseded = true;
  if (event.superseded && d?.status === "pending") d.status = "cancelled";
  if (d?.status === "sending" && now - d.attemptedAt! >= 120_000) d.status = "unknown";
  if (event.superseded || current === undefined) return false;
  if (!enabled || d?.status === "sending" || d?.status === "unknown" || now < event.lastAt) return false;
  const level = event.signal.level;
  if (event.recoveredAt === null && !current) return false;
  if (d?.status === "pending") {
    if (now - d.attemptedAt! < (d.attempts === 1 ? 5 : 15) * 60_000) return false;
  } else {
    let kind: Delivery["kind"];
    if (event.recoveredAt !== null) {
      if (done(event)) return false;
      kind = "recovery";
    } else if (d?.status === "failed") return false;
    else if (event.notifiedAt === null) kind = "open";
    else if (level === "now" && !event.escalated) kind = "escalation";
    else if (repeat && now - event.notifiedAt >= REPEAT_MS[level]) kind = "reminder";
    else return false;
    d = event.delivery = { id: randomUUID(), kind, level, sequence: kind === "reminder" ? ++event.reminders : 0,
      status: "pending", attempts: 0, attemptedAt: null, sentAt: null };
  }
  d.attemptedAt = now;
  d.attempts++;
  d.status = "sending";
  return true;
}

type Outcome = "sent" | "rejected" | "unknown" | "failed";
export function settle(event: Incident, outcome: Outcome) {
  const d = event.delivery!;
  d.status = outcome === "rejected" ? (d.attempts < 3 ? "pending" : "failed") : outcome;
  if (d.status === "sent") {
    d.sentAt = d.attemptedAt;
    event.notifiedAt = d.sentAt;
    if (d.level === "now") event.escalated = true;
  }
}

// Local HTTP is for a loopback relay only. Never follow a redirect carrying a token.
export function endpoint(value?: string) {
  if (!value || !URL.canParse(value)) return null;
  const u = new URL(value);
  if (u.username || u.password || u.hash || u.search) return null;
  if (u.protocol === "https:" || (u.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(u.hostname))) return u;
  return null;
}
export function mailConfig(env: NodeJS.ProcessEnv) {
  const url = endpoint(env.ALERT_MAIL_URL);
  const to = env.ALERT_MAIL_TO;
  const token = env.ALERT_MAIL_TOKEN;
  if (!url || !token || /[^!-~]/.test(token) || !to || to.length > 254 ||
      !/^[a-z0-9_+%-]+(?:\.[a-z0-9_+%-]+)*@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(to)) return null;
  return { url, to, token };
}

const subject = { open: "故障", reminder: "仍未恢复", escalation: "升级", recovery: "已恢复" };
const stamp = (at: number) => new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", dateStyle: "short", timeStyle: "medium" }).format(at);
export async function dispatch(event: Incident, host: string, config: NonNullable<ReturnType<typeof mailConfig>>): Promise<Outcome> {
  const d = event.delivery!;
  const s = event.signal;
  const recovery = d.kind === "recovery";
  const label = d.kind === "open" && d.level === "today" ? "提醒" : subject[d.kind];
  const text = [
    `北京时间 ${stamp(d.attemptedAt!)}，首次异常 ${stamp(event.firstAt)}`,
    `影响范围　${s.impact}`, `观测证据　${s.evidence}`,
    ...(recovery ? [`恢复时间 ${stamp(event.recoveredAt!)}，持续 ${Math.floor((event.recoveredAt! - event.firstAt) / 60_000)} 分钟`] : []),
    `下一步　${recovery ? "核对恢复后的服务状态和积压处理进度" : s.action}`,
  ].join("\n");
  try {
    const res = await fetch(config.url, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(8_000),
      headers: { "content-type": "application/json", authorization: `Bearer ${config.token}`, "idempotency-key": d.id },
      body: JSON.stringify({ id: d.id, to: config.to, subject: `[${host}] ${label} · ${s.issue}`, text }),
    });
    const result = await res.json() as { accepted?: boolean };
    if (res.ok && result.accepted === true) return "sent";
    if (result.accepted === false) return "rejected";
  } catch { /* Neither a transport error nor an unreadable response proves rejection. */ }
  return "unknown";
}
