import { z } from "zod";
import { DECISIONS, evaluateQueue, REVIEW_VERSION, type EditorialItem } from "@aihot/industry/review";
import { REASONS, REVIEW_REASON, type ReviewQueue, type ReviewReason, type ReviewRow } from "@aihot/contracts/review";
import { sql, type Db } from "../db.ts";
import { audit, Conflict } from "../audit.ts";
import { compositeCondition, listedCondition, ownFactEvidenceCondition, selectedCondition } from "../publication/scope.ts";
import { isIndependentSelectedSource, publicSourceName } from "../publication/rules.ts";
import { sha256, stableJson } from "../lib/ids.ts";

const LIMIT = 300;
// Keep the existing evidence format stable. A rules update invalidates only changed suggestions or inputs.
const EVIDENCE_FORMAT = "cinehot-review-3";
const inputSchema = z.object({
  version: z.string().length(64), decision: z.enum(DECISIONS),
  reason: z.enum(Object.keys(REVIEW_REASON) as ReviewReason[]), relatedId: z.string().min(1).max(80).optional(),
  relatedVersion: z.string().length(64).optional(),
}).strict().refine(x => REASONS[x.decision].includes(x.reason) && (x.decision === "combine") === !!x.relatedId
  && !!x.relatedId === !!x.relatedVersion, "决定与依据不匹配");

function original(value: string) {
  try {
    const url = new URL(value);
    if (["https:", "http:"].includes(url.protocol) && !url.username && !url.password) return url.href;
  } catch { /* Historical invalid links remain plain text. */ }
  return null;
}

type Input = EditorialItem & {
  url: string; score: number | null; sourceId: string; revision: number; originalAvailable: boolean;
  evidence: string | null; reviewed: number | null; decision: ReviewRow["decision"]; reason: ReviewRow["reason"]; primaryId: string | null;
};

// Only the reader-visible projection, no stored full text or model request payloads.
async function windowRows(db: Db, now: Date) {
  const items = await db<Input[]>`
    SELECT p.article_id AS id, p.title, p.summary, p.category, s.name AS source, p.source_id AS "sourceId", p.url,
      p.sort_at AS timeline, p.score::float8 AS score, p.revision,
      CASE WHEN ${ownFactEvidenceCondition()} THEN p.fact_id::text END AS "factId",
      (s.tier='T1') AS "firstParty", (${selectedCondition(now)}) IS TRUE AS selected, ${compositeCondition()} AS composite,
      (a.body_status='ok' AND coalesce(a.body_text,'') <> '') AS "originalAvailable",
      er.decision, er.reason, er.evidence, er.revision AS reviewed, er.related_id AS "primaryId"
    FROM publications p JOIN articles a ON a.id=p.article_id JOIN sources s ON s.id=p.source_id
    LEFT JOIN editorial_reviews er ON er.article_id=p.article_id
    WHERE ${listedCondition(now)} AND s.participation_mode='editorial' AND NOT p.backfill
    ORDER BY p.sort_at DESC, p.article_id LIMIT ${LIMIT}`;
  const prepared = items.map(({reviewed, decision, reason, evidence, primaryId, ...item})=>({
    ...item, timeline: new Date(item.timeline).toISOString(),
    independent: isIndependentSelectedSource(item.sourceId), exactUrl: original(item.url) ?? undefined,
  }));
  const hashes = new Map(prepared.map(item=>[item.id,sha256(stableJson(item))]));
  const suggestions = evaluateQueue(prepared);
  const batch = items.map((item,i)=>{
    const suggestion = suggestions[i]!;
    const evidence = sha256(stableJson([EVIDENCE_FORMAT,hashes.get(item.id),suggestion,
      suggestion.related && hashes.get(suggestion.related.id)]));
    const saved = item.primaryId ? sha256(evidence + ":" + hashes.get(item.primaryId)) : evidence;
    const current = item.evidence===saved && (item.decision!=="combine" || !!item.primaryId);
    const row: ReviewRow = {
      ...suggestion, title:item.title, summary:item.summary, source:publicSourceName(item.source), category:item.category, url:original(item.url),
      timeline:prepared[i]!.timeline, score:item.score, selected:item.selected, originalAvailable:item.originalAvailable,
      firstParty:item.firstParty, independent:prepared[i]!.independent, composite:!!item.composite, factId:item.factId ?? null,
      primaryId:current ? item.primaryId : null,
      decision: current ? item.decision : null, reason: current ? item.reason : null,
      // The editor can choose a different primary than the suggestion, or one with no suggestion.
      version: sha256(saved + ":" + (item.reviewed ?? 0)),
    };
    return {row,evidence,hash:hashes.get(item.id)!};
  });
  // While a report was outside the window, its primary may itself have been merged.
  const merged = new Map(batch.filter(x=>x.row.primaryId).map(x=>[x.row.id,x.row.version]));
  for (const {row} of batch) {
    if (!row.primaryId || !merged.has(row.primaryId)) continue;
    row.version = sha256(row.version + ":" + merged.get(row.primaryId));
    row.primaryId = row.decision = row.reason = null;
  }
  return batch;
}

export async function listReviews(now = new Date()): Promise<ReviewQueue> {
  return { generatedAt:now.toISOString(), ruleVersion:REVIEW_VERSION, limit:LIMIT,
    rows:(await windowRows(sql, now)).map(x=>x.row) };
}

export async function recordReview(id: string, input: unknown, actor: string) {
  const v = inputSchema.parse(input);
  return sql.begin(async tx=>{
    // Lock both in stable order. Withdrawal or a competing review invalidates the displayed snapshot.
    await tx`SELECT article_id FROM publications WHERE article_id=ANY(${v.relatedId ? [id,v.relatedId] : [id]}) ORDER BY article_id FOR UPDATE NOWAIT`;
    const batch = await windowRows(tx, new Date());
    const current = batch.find(x=>x.row.id===id);
    const main = v.relatedId ? batch.find(x=>x.row.id===v.relatedId) : undefined;
    if (!current || current.row.version!==v.version || (v.relatedId &&
        (!main || main.row.id===id || main.row.version!==v.relatedVersion || main.row.primaryId || batch.some(x=>x.row.primaryId===id))))
      throw new Conflict("文章、关联稿或审核记录已变，请刷新重看");
    const row=current.row;
    const evidence=main ? sha256(current.evidence + ":" + main.hash) : current.evidence;
    await tx`INSERT INTO editorial_reviews(article_id,evidence,decision,reason,related_id)
      VALUES(${id},${evidence},${v.decision},${v.reason},${v.relatedId ?? null})
      ON CONFLICT(article_id) DO UPDATE SET evidence=excluded.evidence, decision=excluded.decision, reason=excluded.reason,
        related_id=excluded.related_id, revision=editorial_reviews.revision+1, reviewed_at=now()`;
    await audit(actor, "editorial.review", "content:"+id, REVIEW_REASON[v.reason],
      {decision: row.decision,reason:row.reason,relatedId:row.primaryId}, {decision:v.decision, reason:v.reason, relatedId:v.relatedId ?? null,rule:REVIEW_VERSION}, {db:tx});
    return { id, decision:v.decision };
  }).catch((error: unknown)=>{
    if (error instanceof Error && "code" in error && error.code==="55P03") throw new Conflict("正在更新稿件，请刷新后重试");
    throw error;
  });
}
