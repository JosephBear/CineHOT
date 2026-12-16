import type { BeforeJson } from "@aihot/contracts/admin";
import type { OverviewCost, OverviewDays, SourcePerformance } from "@aihot/contracts/admin-overview";
import { sql } from "../db.ts";
import { capabilities } from "../editorial/models.ts";
import { budgetMessage } from "../providers/receipts.ts";
import { browsedCondition, selectedCondition } from "../publication/scope.ts";

export const windowStart = (days: number, now: Date) => new Date(now.getTime() - days * 86400_000);

/** Same accepted runs and distinct (article, channel) pairs as sources/health. Outcome columns
 * follow the owner of each article, never the number of channels or previous revisions. */
export async function sourcePerformance(days: OverviewDays, now: Date) {
  const since = windowStart(days, now);
  const rows = await sql<BeforeJson<Omit<SourcePerformance, "selectionRate">>[]>`
    WITH runs AS (
      SELECT source_id, count(*) FILTER (WHERE current_window AND counted) AS runs,
        count(*) FILTER (WHERE current_window AND counted AND status='failed') AS failed,
        count(*) FILTER (WHERE current_window AND counted AND status='ok' AND NOT unchanged AND found_count=0) AS empty_reads,
        count(*) FILTER (WHERE current_window AND counted AND status='ok' AND unchanged) AS unchanged_reads,
        count(*) FILTER (WHERE NOT current_window AND counted) AS previous_runs,
        count(*) FILTER (WHERE NOT current_window AND counted AND status='failed') AS previous_failed,
        sum((detail->>'detailFailures')::int) FILTER (WHERE current_window) AS detail_failures
      FROM (SELECT source_id, status, detail, found_count, started_at >= ${since} AS current_window,
        coalesce(detail->>'notModified'='true' OR detail->>'httpStatus'='304', false) AS unchanged,
        status IN ('ok','failed') AND coalesce(error,'') NOT LIKE ${budgetMessage("%", "%")} AS counted
        FROM fetch_runs WHERE started_at >= ${windowStart(2 * days, now)} AND started_at < ${now}) f
      GROUP BY source_id
    ), cohort AS (
      SELECT id, source_id, revision, body_status FROM articles WHERE discovered_at >= ${since} AND discovered_at < ${now}
    ), seen AS (
      SELECT article_id, source_id FROM article_discoveries WHERE discovered_at >= ${since} AND discovered_at < ${now}
      UNION SELECT id, source_id FROM cohort
    ), discoveries AS (
      SELECT source_id, count(*) AS n FROM seen GROUP BY source_id
    ), articles_by_source AS (
      SELECT c.source_id, count(*) AS n,
        count(*) FILTER (WHERE c.body_status = 'unconfirmed') AS body_failures,
        min(c.id) FILTER (WHERE c.body_status = 'unconfirmed') AS body_example,
        count(*) FILTER (WHERE x.scored) AS scored,
        count(*) FILTER (WHERE ${browsedCondition(now)}) AS listed,
        count(*) FILTER (WHERE ${selectedCondition(now)}) AS selected,
        count(*) FILTER (WHERE x.scored AND ${selectedCondition(now)}) AS selected_scored
      FROM cohort c LEFT JOIN publications p ON p.article_id = c.id
      LEFT JOIN LATERAL (
        SELECT origin='model' AND score IS NOT NULL AS scored FROM analyses
        WHERE article_id=c.id AND input_revision=c.revision AND created_at < ${now} ORDER BY id DESC LIMIT 1
      ) x ON true GROUP BY c.source_id
    )
    SELECT s.id, s.name, s.enabled, s.participation_mode AS mode, s.health, s.interval_minutes AS "intervalMinutes",
      s.last_ok_at AS "lastOkAt", s.last_fetch_at AS "lastFetchAt", s.next_fetch_at AS "nextFetchAt",
      coalesce(r.runs,0) AS runs, coalesce(r.failed,0) AS failed,
      coalesce(r.empty_reads,0) AS "emptyReads", coalesce(r.unchanged_reads,0) AS "unchangedReads",
      coalesce(r.previous_runs,0) AS "previousRuns", coalesce(r.previous_failed,0) AS "previousFailed",
      coalesce(r.detail_failures,0) AS "detailFailures", coalesce(d.n,0) AS discoveries,
      coalesce(a.n,0) AS added, coalesce(a.body_failures,0) AS "bodyFailures", a.body_example AS "bodyExample",
      coalesce(a.scored,0) AS scored, coalesce(a.listed,0) AS listed, coalesce(a.selected,0) AS selected,
      coalesce(a.selected_scored,0) AS "selectedScored"
    FROM sources s LEFT JOIN runs r ON r.source_id=s.id LEFT JOIN discoveries d ON d.source_id=s.id
    LEFT JOIN articles_by_source a ON a.source_id=s.id
    ORDER BY s.enabled DESC, s.health='failing' DESC, failed DESC, added DESC, s.id`;
  return rows.map(row => ({ ...row, selectionRate: row.scored ? row.selectedScored / row.scored : null }));
}

export { overviewBudgets } from "../operations/overview-runtime.ts";

/** Do the arithmetic in PostgreSQL numeric. A paid attempt owns its cost. Never add the copy
 * stored on receipts, or combine two currencies. Only attributable article subjects are joined. */
export async function overviewCosts(days: OverviewDays, now: Date) {
  const rows = await sql<Omit<OverviewCost, "step">[]>`
    WITH attempts AS MATERIALIZED (
      SELECT t.service, t.model, t.attempt, r.purpose, a.source_id,
        starts_with(r.purpose,'eval_') OR starts_with(r.purpose,'bench_') OR r.purpose LIKE 'selectbench%'
          OR coalesce(r.subject LIKE 'article:gold-%' OR r.subject LIKE 'eval:%' OR r.subject LIKE 'selectbench:%',false) AS evaluation,
        t.cost, t.cost_basis, CASE WHEN t.cost IS NULL THEN p.currency ELSE t.currency END AS currency,
        p.input_per_mtok, coalesce(p.cached_per_mtok,p.input_per_mtok) AS cached_price, p.output_per_mtok,
        CASE WHEN t.usage->>'prompt_tokens' ~ '^[0-9]{1,12}$' THEN (t.usage->>'prompt_tokens')::numeric END AS input,
        CASE WHEN t.usage->>'completion_tokens' ~ '^[0-9]{1,12}$' THEN (t.usage->>'completion_tokens')::numeric
          WHEN r.purpose='embedding' AND t.usage->>'completion_tokens' IS NULL THEN 0 END AS output,
        CASE WHEN usage.cached ~ '^[0-9]{1,12}$' THEN usage.cached::numeric END AS cached
      FROM receipt_attempts t JOIN receipts r ON r.id=t.receipt_id
      CROSS JOIN LATERAL (SELECT coalesce(t.usage->'prompt_tokens_details'->>'cached_tokens',
        t.usage->>'prompt_cache_hit_tokens','0') AS cached) usage
      -- A batch names only its first article. Only a single-input embedding has a known owner.
      LEFT JOIN articles a ON starts_with(r.subject,'article:') AND a.id=split_part(substr(r.subject,9),'@',1)
        AND (r.purpose <> 'embedding' OR r.request->>'count'='1')
      LEFT JOIN LATERAL (
        SELECT * FROM service_prices WHERE service=t.service AND model IN ('',t.model)
        ORDER BY model DESC LIMIT 1
      ) p ON t.cost IS NULL
      WHERE t.origin='live' AND t.started_at >= ${windowStart(days, now)} AND t.started_at < ${now}
    ), priced AS MATERIALIZED (
      SELECT service, model, purpose, evaluation, source_id, currency, attempt,
        cost IS NULL AND cached <= input AND output IS NOT NULL AS usable_usage,
        CASE WHEN cost_basis='actual' AND currency IS NOT NULL THEN cost END AS actual,
        CASE WHEN currency IS NULL THEN NULL WHEN cost_basis='estimated' AND cost IS NOT NULL THEN cost
          WHEN cost IS NULL AND cached <= input AND output IS NOT NULL THEN
            (CASE WHEN input=cached THEN 0 ELSE (input-cached)*input_per_mtok END
              + CASE WHEN cached=0 THEN 0 ELSE cached*cached_price END
              + CASE WHEN output=0 THEN 0 ELSE output*output_per_mtok END) / 1000000
        END AS estimated
      FROM attempts
    )
    SELECT service, model, purpose, evaluation, source_id AS "sourceId", currency, count(*) AS attempts,
      count(*) FILTER (WHERE attempt>1) AS retries, sum(actual) AS actual, sum(estimated) AS estimated,
      count(*) FILTER (WHERE actual IS NULL AND estimated IS NULL) AS unknown,
      count(*) FILTER (WHERE usable_usage AND estimated IS NULL) AS "missingPrice"
    FROM priced GROUP BY service,model,purpose,evaluation,source_id,currency
    ORDER BY evaluation, attempts DESC,service,model,purpose,source_id,currency`;
  const steps = new Map(Object.values(capabilities()).flatMap(c => c.purposes.map(p => [p, c.label.split("（")[0]] as const)));
  return rows.map(row => ({ ...row, step: steps.get(row.purpose) ?? row.purpose }));
}
