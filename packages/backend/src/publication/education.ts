import type {
  EducationDirection, EducationFilters, EducationIndex, EducationItem, EducationKind, EducationResource, GuideDraft, GuideView,
} from "@aihot/contracts/education";
import { TEACHING_GUIDES } from "@aihot/industry/education";
import { one, sql, type Db } from "../db.ts";
import { searchTerms, withSearchCapacity } from "./pool.ts";
import { publicSourceName } from "./rules.ts";
import { evidenceCondition, listedCondition } from "./scope.ts";
import { findTopic } from "./topics.ts";

const PAGE_SIZE = 20;
const RECENT = 6;

function directionTags(key: EducationDirection) {
  if (key === "lighting") return ["灯光", "镜头", "稳定/运镜", "特殊拍摄"];
  if (key === "sound") return ["同期录音"];
  if (key === "vfx") return ["特效/合成", "虚拟制作"];
  return findTopic(key)?.tags ?? [];
}

// Only the public projection. No source configuration, body, transcripts or model output.
const COLUMNS = sql`p.article_id AS id, p.title, p.summary, s.name AS source, p.url, p.timeline_at AS at`;
const FROM = sql`FROM publications p JOIN sources s ON s.id = p.source_id`;
function readable(now: Date) {
  return sql`${listedCondition(now)} AND s.participation_mode = 'editorial'
    AND p.url ~* '^https?://([^/?#@:[:space:]]+|\\[[0-9a-f:.]+\\])(:[0-9]{1,5})?([/?#][^[:space:]]*)?$'
    AND p.title !~* '(招生|报名通道|报名开启|开放报名|招募学员|apply now|admissions? open|enroll now)' `;
}

interface ResourceRow {
  id: string;
  title: string;
  summary: string | null;
  source: string;
  url: string;
  at: Date;
}

function resource(r: ResourceRow, kind: EducationResource["kind"] = "item"): EducationResource {
  return { kind, id: r.id, title: r.title, summary: r.summary, source: publicSourceName(r.source), url: r.url, at: r.at.toISOString() };
}

// The most specific description wins. Unclassified education remains in the unfiltered list.
const FORMAT = sql`CASE
  WHEN concat_ws(' ', p.title, p.summary) ~* '(学生作品|毕业作品|毕业短片|学生短片|毕业创作|student film).*(复盘|回顾|拆解|创作谈|幕后|breakdown)|(复盘|拆解).*(学生作品|毕业作品|学生短片)' THEN 'student'
  WHEN '大师班' = ANY(p.tags) OR concat_ws(' ', p.title, p.summary) ~* '(讲座|大师班|工作坊|讲堂|master ?class|lecture|workshop)' THEN 'talk'
  WHEN '影视院校' = ANY(p.tags) OR p.title ~* '(院校|学院)'
    OR concat_ws(' ', p.title, p.summary) ~* '(课程设计|课堂|教改|教学法|教案|film school)' THEN 'school'
  WHEN '课程/教学' = ANY(p.tags) OR concat_ws(' ', p.title, p.summary) ~* '(课程|公开课|系列课|(?<![a-z])courses?(?![a-z]))' THEN 'course'
  END`;

function lesson(row: ResourceRow & { format: EducationKind | null }): EducationItem {
  // Only explicit labels. Authors of articles and hosts of channels are not necessarily teachers.
  const text = [row.title, row.summary].join("。");
  const speaker = /(?:主讲人?|讲师)\s*[:：]\s*([^，,。；;！!？?\n|]{1,40})(?=[，,。；;！!？?\n|]|$)/u.exec(text);
  const level = /(?:适用阶段|适合人群|面向对象)\s*[:：]\s*([^，,。；;！!？?\n|]{1,32})(?=[，,。；;！!？?\n|]|$)/u.exec(text);
  let summary = row.summary ?? "";
  // Remove leading labels only when the same evidence is already shown with the byline.
  for (const match of [speaker, level].sort((a, b) => (a?.index ?? 0) - (b?.index ?? 0))) {
    if (match && summary.startsWith(match[0])) summary = summary.slice(match[0].length).replace(/^[，,。；;！!？?\n|]\s*/u, "");
  }
  return { ...resource(row), summary: summary || null, format: row.format, speaker: speaker?.[1].trim() || null, level: level?.[1].trim() || null };
}

export async function educationIndex(filters: EducationFilters, requestedPage: number): Promise<EducationIndex> {
  return withSearchCapacity(async db => {
    await db`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;
    const now = new Date();
    const scope = sql`${readable(now)} AND p.category = 'edu'`;
    const sources = await db<{ id: string; name: string }[]>`SELECT DISTINCT s.id, s.name ${FROM} WHERE ${scope}`;
    const sourceIds = sources.filter(s => publicSourceName(s.name) === filters.source).map(s => s.id);
    const search = searchTerms(filters.q).reduce((condition, term) =>
      sql`${condition} AND lower(concat_ws(' ', p.title, p.original_title, p.summary)) LIKE ${"%" + term + "%"}`, sql``);
    const matches = sql`${scope}
      ${filters.kind ? sql`AND (${FORMAT}) = ${filters.kind}` : sql``}
      ${filters.direction ? sql`AND p.tags && ${directionTags(filters.direction)}::text[]` : sql``}
      ${filters.days ? sql`AND p.timeline_at >= ${new Date(+now - Number(filters.days) * 86400000)}` : sql``}
      ${filters.source ? sql`AND p.source_id = ANY(${sourceIds}::text[])` : sql``}
      ${search}`;
    const { total } = one(await db<{ total: number }[]>`SELECT count(DISTINCT p.url)::int AS total ${FROM} WHERE ${matches}`);
    const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const page = Math.min(requestedPage, pageCount);
    const rows = total ? await db<(ResourceRow & { format: EducationKind | null })[]>`
      SELECT * FROM (
        SELECT DISTINCT ON (p.url) ${COLUMNS}, ${FORMAT} AS format
        ${FROM} WHERE ${matches} ORDER BY p.url, p.timeline_at DESC, p.article_id DESC
      ) lessons ORDER BY at DESC, id DESC LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}` : [];
    const guides = await renderGuides(db, await liveConfigs(db), now);
    return {
      filters, page, pageCount, total, items: rows.map(lesson),
      sources: [...new Set(sources.map(s => publicSourceName(s.name)))].sort((a, b) => a.localeCompare(b, "zh-CN")),
      guides: guides.map(({ slug, title, intro, count, updatedAt }) => ({ slug, title, intro, count, updatedAt })),
    };
  });
}

export interface GuideConfig { slug: string; content: GuideDraft; publishedAt: Date | null }

async function liveConfigs(db: Db, slug?: string): Promise<GuideConfig[]> {
  // A saved row, even with a null pointer (withdrawn), supersedes its built-in guide.
  const rows = await db<{ slug: string; content: GuideDraft | null; published_at: Date | null }[]>`
    SELECT g.slug, v.content, v.published_at FROM education_guides g
    LEFT JOIN education_versions v ON v.slug = g.slug AND v.version = g.current_version
    ${slug ? sql`WHERE g.slug = ${slug}` : sql``} ORDER BY g.slug`;
  const guides = new Map(TEACHING_GUIDES.filter(g => !slug || g.slug === slug)
    .map(g => [g.slug, { ...g, publishedAt: null } as GuideConfig]));
  for (const row of rows) {
    if (!row.content) guides.delete(row.slug);
    else guides.set(row.slug, { slug: row.slug, content: row.content, publishedAt: row.published_at });
  }
  return [...guides.values()];
}

export function educationGuide(slug: string): Promise<GuideView | null> {
  return sql.begin("isolation level repeatable read read only", async db =>
    (await renderGuides(db, await liveConfigs(db, slug), new Date()))[0] ?? null);
}

// The same batch of live resources supplies every count, preview and detail. A guide's
// reference note only exists alongside the referenced item, never in the public index.
export async function renderGuides(db: Db, guides: GuideConfig[], now: Date): Promise<GuideView[]> {
  const refs = guides.flatMap(g => g.content.refs);
  const items = [...new Set(refs.filter(r => r.kind === "item").map(r => r.id))];
  const stories = [...new Set(refs.filter(r => r.kind === "story").map(r => r.id))];
  const resources = new Map<string, EducationResource>();
  if (items.length) {
    const rows = await db<ResourceRow[]>`SELECT ${COLUMNS} ${FROM}
      WHERE p.article_id = ANY(${items}::text[]) AND ${readable(now)}`;
    for (const row of rows) resources.set("item:" + row.id, resource(row));
  }
  // A story must have at least one live, non-mention report. Its newest such report supplies the source link.
  if (stories.length) {
    const rows = await db<ResourceRow[]>`
      SELECT DISTINCT ON (st.id) st.public_id::text AS id, st.title, NULL AS summary, s.name AS source, p.url, p.timeline_at AS at
      FROM stories st JOIN facts f ON f.story_id = st.id JOIN fact_articles fa ON fa.fact_id = f.id
      JOIN publications p ON p.article_id = fa.article_id JOIN sources s ON s.id = p.source_id
      WHERE st.public_id = ANY(${stories}::uuid[]) AND st.merged_into IS NULL AND ${evidenceCondition()} AND ${readable(now)}
      ORDER BY st.id, p.timeline_at DESC, p.article_id DESC`;
    for (const row of rows) resources.set("story:" + row.id, resource(row, "story"));
  }
  const directions = [...new Set(guides.flatMap(g => g.content.direction ? [g.content.direction] : []))];
  const latest = directions.length ? await db<(ResourceRow & { direction: EducationDirection })[]>`
    SELECT d.direction, r.* FROM jsonb_to_recordset(${sql.json(directions.map(direction => ({ direction, tags: directionTags(direction) })))}::jsonb)
      AS d(direction text, tags text[])
    CROSS JOIN LATERAL (
      SELECT ${COLUMNS} ${FROM}
      WHERE p.tags && d.tags AND p.category IN ('edu', 'tip', 'works', 'tech', 'ai') AND ${readable(now)}
      ORDER BY p.timeline_at DESC, p.article_id DESC LIMIT ${RECENT}
    ) r ORDER BY r.at DESC, r.id DESC` : [];
  return guides.map(({ slug, content, publishedAt }) => {
    const { title, intro, steps, direction } = content;
    const seen = new Set<string>();
    const refs = content.refs.flatMap(ref => {
      const entry = resources.get(ref.kind + ":" + ref.id);
      if (!entry || seen.has(entry.url)) return [];
      seen.add(entry.url);
      return [{ ...entry, note: ref.note }];
    });
    const recent = latest.flatMap(row => {
      if (row.direction !== direction || seen.has(row.url)) return [];
      seen.add(row.url);
      return [resource(row)];
    });
    const dates = [...refs, ...recent].map(r => r.at);
    if (publishedAt) dates.push(publishedAt.toISOString());
    return { slug, title, intro, steps, direction, refs, latest: recent, count: seen.size, updatedAt: dates.sort().at(-1) ?? null };
  });
}
