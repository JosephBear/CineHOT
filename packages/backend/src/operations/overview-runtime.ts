import type { BeforeJson } from "@aihot/contracts/admin";
import type { OverviewBudget } from "@aihot/contracts/admin-overview";
import { release } from "../config.ts";
import { one, sql } from "../db.ts";
import { awaitingRelease, budgetMessage } from "../providers/receipts.ts";
import { browsedCondition } from "../publication/scope.ts";
import { dueDaily } from "../reports/compose.ts";

// A missing source must not suppress other sections. Do not return driver errors, paths or raw messages.
export function observe<T>(section: string, result: Promise<T>) {
  return result.catch(() => {
    console.warn(JSON.stringify({ level: "warn", msg: "overview section unavailable", section }));
    return null;
  });
}

/** Both the overview and alerts use the live-request circuit breaker's windows. A reset affects only the day. */
export async function overviewBudgets(now: Date) {
  return sql<BeforeJson<OverviewBudget>[]>`
    SELECT b.service, b.per_minute AS "perMinute", b.per_hour AS "perHour", b.per_day AS "perDay", b.daily_reset_at AS "resetAt",
      count(a.id) FILTER (WHERE a.started_at > ${new Date(now.getTime()-60_000)}) AS minute,
      count(a.id) FILTER (WHERE a.started_at > ${new Date(now.getTime()-3600_000)}) AS hour,
      count(a.id) FILTER (WHERE a.started_at > coalesce(b.daily_reset_at, '-infinity'::timestamptz)) AS day
    FROM budgets b LEFT JOIN receipt_attempts a ON a.service=b.service AND a.origin='live'
      AND a.started_at > ${new Date(now.getTime()-86_400_000)} AND a.started_at <= ${now}
    GROUP BY b.service ORDER BY day DESC, b.service`;
}

type Point = { id: string; at: Date };
export async function workerState(now: Date) {
  const [worker] = await sql<{ at: Date; release: string; started: Date | null }[]>`
    SELECT updated_at AS at, value->>'release' AS release, (value->>'startedAt')::timestamptz AS started
    FROM settings WHERE key='heartbeat.worker'`;
  const current = worker?.release === release;
  const alive = !!worker && worker.at <= now && now.getTime() - worker.at.getTime() < 180_000;
  const version = worker?.release && /^v[0-9][0-9A-Za-z.+-]{0,50}$/.test(worker.release) ? worker.release : null;
  return { at: worker?.at ?? null, release: version, alive, current, started: current ? worker.started : null };
}

/** Same proof as deploy/oracle/worker-status.sql. A replay, prior process or earlier revision
 * must not make today's deployment appear to have scored anything. */
export async function liveScore(started: Date, now: Date) {
  return (await sql<Point[]>`
    SELECT a.article_id AS id, a.created_at AS at FROM analyses a
    JOIN articles c ON c.id=a.article_id AND c.revision=a.input_revision
    WHERE a.created_at >= ${started} AND a.created_at <= ${now} AND a.origin='model' AND a.score IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM receipts r JOIN receipt_attempts t ON t.receipt_id=r.id
        WHERE r.id=ANY(a.receipt_ids) AND r.purpose='score_article' AND r.status='completed'
          AND t.origin='live' AND t.status='received' AND t.started_at >= ${started} AND t.started_at <= a.created_at
      ) ORDER BY a.created_at DESC, a.id DESC LIMIT 1`)[0] ?? null;
}

export async function pendingArticles(now: Date) {
  return one(await sql<{
    pending: number; oldestId: string | null; oldestAt: Date | null; retryAt: Date | null;
    budgetWaiting: number; failed: number; failedId: string | null;
  }[]>`
    SELECT count(*) FILTER (WHERE processing_state='new') AS pending,
      min(created_at) FILTER (WHERE processing_state='new') AS "oldestAt",
      (array_agg(id ORDER BY created_at,id) FILTER (WHERE processing_state='new'))[1] AS "oldestId",
      min(processing_retry_at) FILTER (WHERE processing_state='new' AND processing_retry_at > ${now}) AS "retryAt",
      count(*) FILTER (WHERE processing_state='new' AND processing_error LIKE ${budgetMessage("%","%")}
        AND processing_retry_at > ${now}) AS "budgetWaiting",
      count(*) FILTER (WHERE processing_state='failed') AS failed,
      (array_agg(id ORDER BY created_at DESC,id) FILTER (WHERE processing_state='failed'))[1] AS "failedId"
    FROM articles WHERE processing_state IN ('new','failed') AND created_at <= ${now}`);
}

async function queueAge() {
  if (!(await sql`SELECT to_regclass('pgboss.job') AS queue`)[0].queue) return null;
  return one(await sql<{ count: number; oldestAt: Date | null }[]>`
    SELECT count(*) AS count, min(created_on) AS "oldestAt" FROM pgboss.job WHERE state IN ('created','retry')`);
}

async function groupingState(now: Date) {
  return one(await sql<{ last: Date | null; waiting: number; failed: number; oldestAt: Date | null; example: string | null }[]>`
    SELECT (SELECT max(grouped_at) FROM articles WHERE grouping_status='complete' AND grouped_at <= ${now}) AS last,
      count(*) AS waiting, count(*) FILTER (WHERE a.grouping_status='failed') AS failed,
      min(coalesce(p.selected_ready_at,p.discovered_at)) AS "oldestAt",
      (array_agg(a.id ORDER BY (a.grouping_status='failed') DESC,p.selected_ready_at,a.id))[1] AS example
    FROM publications p JOIN articles a ON a.id=p.article_id WHERE p.selection_candidate
      AND p.eligible AND p.visibility='public' AND a.grouping_status <> 'complete'`);
}

async function latestJobs(now: Date) {
  return sql<{ job: string; status: string; started: Date; since: Date | null }[]>`
    WITH latest AS (
      SELECT DISTINCT ON (job) job, status, started_at AS started FROM job_runs
      WHERE job IN ('sources.schedule','content.sweep','reports.compose','ops.overview','ops.backup')
        AND status IN ('ok','failed') AND started_at <= ${now}
      ORDER BY job, started_at DESC, id DESC
    )
    SELECT l.*, CASE WHEN status='failed' THEN (
      SELECT min(finished_at) FROM job_runs f WHERE f.job=l.job AND f.status='failed' AND f.started_at <= l.started
      AND f.started_at > coalesce((SELECT max(started_at) FROM job_runs s WHERE s.job=l.job AND s.status='ok' AND s.started_at < l.started),'-infinity')
    ) END AS since FROM latest l`;
}

/** Only the successful backup manifest attests to a verified local dump. Never surface its object names. */
async function backupState() {
  // A failed upload can replace backup.last. Keep the most recent previously verified attempt visible.
  const rows = await sql<{ at: Date; uploaded: boolean; finished: Date | null; bytes: number }[]>`
    WITH manifests AS (
      SELECT value, NULL::timestamptz AS finished FROM settings WHERE key='backup.last'
      UNION ALL SELECT detail, finished_at FROM job_runs WHERE job='ops.backup' AND status='ok'
    )
    SELECT (value->>'at')::timestamptz AS at, value->>'uploaded'='true' AS uploaded, finished,
      sum((o->>'bytes')::bigint) AS bytes
    FROM manifests CROSS JOIN LATERAL jsonb_array_elements(value->'objects') AS archive(o)
    WHERE NOT (value ? 'filesError') AND value->>'at' IS NOT NULL GROUP BY value, finished
    HAVING bool_and(coalesce(o->>'sha256','') ~ '^[a-f0-9]{64}$' AND coalesce((o->>'bytes')::bigint,0)>0)
      AND bool_or(o->>'key' LIKE '%.dump')
    ORDER BY at DESC, finished DESC NULLS LAST`;
  const remote = rows.find(r => r.uploaded);
  return {
    localAt: rows[0]?.at.toISOString() ?? null,
    uploadedAt: (remote?.finished ?? remote?.at)?.toISOString() ?? null,
    verifiedBytes: rows[0]?.bytes ?? null,
  };
}

export async function latestPublished(now: Date) {
  return sql<Point[]>`
      SELECT p.article_id AS id, p.listed_at AS at FROM publications p
      WHERE ${browsedCondition(now)} AND p.listed_at <= ${now} ORDER BY p.listed_at DESC,p.article_id LIMIT 1`;
}

export async function runtimeEvidence(now: Date) {
  const [worker, queue, queuedJobs, issues, grouping, jobs, backup, daily, ingested, published] = await Promise.all([
    observe("worker", workerState(now)),
    observe("queue", pendingArticles(now)),
    observe("jobs", queueAge()),
    observe("issues", sql<{ count: number; oldestAt: Date | null }[]>`
      SELECT count(*) AS count, min(updated_at) AS "oldestAt" FROM receipts WHERE ${awaitingRelease()}
      OR (status='pending' AND updated_at < ${new Date(now.getTime()-900_000)})`.then(one)),
    observe("grouping", groupingState(now)),
    observe("schedules", latestJobs(now)),
    observe("backup", backupState()),
    observe("daily", sql<{ at: Date; key: string }[]>`
      SELECT generated_at AS at, key FROM reports WHERE kind='daily' AND key <= ${dueDaily(now)} ORDER BY key DESC LIMIT 60`),
    observe("ingest", sql<Point[]>`
      SELECT a.id, a.created_at AS at FROM articles a JOIN sources s ON s.id=a.source_id
      WHERE s.participation_mode='editorial' AND a.created_at <= ${now} ORDER BY a.created_at DESC,a.id LIMIT 1`),
    observe("publish", latestPublished(now)),
  ]);
  const score = worker?.started ? await observe("score", liveScore(worker.started, now)) : null;
  return { worker, queue, queuedJobs, issues, grouping, jobs, backup, daily, ingested, published, score };
}
