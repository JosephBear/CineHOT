import { z } from "zod";
import { EDUCATION_DIRECTIONS, type EducationAdmin, type GuideDraft } from "@aihot/contracts/education";
import { TEACHING_GUIDES } from "@aihot/industry/education";
import { audit, Conflict } from "../audit.ts";
import { one, sql } from "../db.ts";
import { sha256, stableJson } from "../lib/ids.ts";
import { renderGuides } from "../publication/education.ts";

const guideSlug = z.string().max(60).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "网址只用小写英文字母、数字和连接号");
const text = (max: number) => z.string().trim().max(max, `最多 ${max} 字`).refine(v => !v.includes("\0"), "含无效字符");
const prose = (max: number) => text(max).refine(v => !/https?:\/\/|\/(?:items|story)\//i.test(v), "请用资料引用添加链接");
const step = prose(240);
const note = prose(160);
const reference = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("item"), id: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/, "请填写文章 ID"), note }),
  z.strictObject({ kind: z.literal("story"), id: z.uuid("请填写事件公开 ID").toLowerCase(), note }),
]);
const draft = z.strictObject({
  title: prose(60).min(1, "请填写标题"),
  intro: prose(400),
  steps: z.tuple([step, step, step]),
  direction: z.union([z.literal(""), z.enum(Object.keys(EDUCATION_DIRECTIONS) as (keyof typeof EDUCATION_DIRECTIONS)[])]),
  refs: z.array(reference).max(40).refine(refs => new Set(refs.map(r => r.kind + ":" + r.id)).size === refs.length, "同一资料只能引用一次"),
});
const required = { revision: z.int().nonnegative(), reason: text(300).min(1, "请填写编辑原因") };
const command = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("save"), ...required, draft }),
  z.strictObject({ action: z.literal("publish"), ...required }),
  z.strictObject({ action: z.literal("withdraw"), ...required }),
  z.strictObject({ action: z.literal("restore"), ...required, version: z.int().min(0).max(2147483647) }),
]);

interface GuideState {
  current_version: number | null;
  revision: number;
  draft: GuideDraft | null;
}

export async function educationAdmin(slug: string | undefined, enabled: boolean): Promise<EducationAdmin> {
  if (slug) guideSlug.parse(slug);
  return sql.begin("isolation level repeatable read read only", async db => {
    const rows = await db<(GuideState & { slug: string; content: GuideDraft })[]>`
      SELECT g.*, coalesce(g.draft, v.content, (SELECT content FROM education_versions
        WHERE slug = g.slug ORDER BY version DESC LIMIT 1)) AS content
      FROM education_guides g LEFT JOIN education_versions v ON v.slug = g.slug AND v.version = g.current_version
      ORDER BY g.slug`;
    const bySlug = new Map<string, GuideState & { content: GuideDraft }>(TEACHING_GUIDES.map(g =>
      [g.slug, { revision: 0, current_version: 0, draft: null, content: g.content }]));
    for (const row of rows) bySlug.set(row.slug, row);
    const guides = [...bySlug].map(([slug, g]) => ({ slug, title: g.content.title, current: g.current_version, hasDraft: !!g.draft }));
    const selected = slug && bySlug.get(slug);
    if (!slug || !selected) return { enabled, guides, editor: null };
    const { content, revision, current_version: current } = selected;
    const versions = await db<{ version: number; title: string; published_at: Date | null }[]>`
      SELECT version, content->>'title' AS title, published_at FROM education_versions WHERE slug = ${slug} ORDER BY version DESC`;
    if (!revision) versions.push({ version: 0, title: content.title, published_at: null });
    const publishedAt = selected.draft ? null : versions.find(v => v.version === current)?.published_at ?? null;
    const preview = one(await renderGuides(db, [{ slug, content, publishedAt }], new Date()));
    return { enabled, guides, editor: {
      slug, revision, current, content, hasDraft: !!selected.draft, preview,
      versions: versions.map(v => ({ version: v.version, publishedAt: v.published_at?.toISOString() ?? null, title: v.title })),
    } };
  });
}

function state(revision: number, current: number | null, draft: GuideDraft | null) {
  return { revision, current, draftHash: draft ? sha256(stableJson(draft)) : null };
}

export async function changeGuide(key: string, input: unknown, actor: string) {
  const slug = guideSlug.parse(key);
  const cmd = command.parse(input);
  const starter = TEACHING_GUIDES.find(g => g.slug === slug);
  return sql.begin(async db => {
    // Freeze a built-in guide on its first edit, allowing withdrawal and recovery of the initial version.
    if (starter) {
      await db`INSERT INTO education_versions (slug, version, content) VALUES (${slug}, 0, ${db.json(starter.content as never)}) ON CONFLICT DO NOTHING`;
    }
    await db`INSERT INTO education_guides (slug, current_version) VALUES (${slug}, ${starter ? 0 : null}) ON CONFLICT DO NOTHING`;
    const row = one(await db<GuideState[]>`SELECT * FROM education_guides WHERE slug = ${slug} FOR UPDATE`);
    if (row.revision !== cmd.revision) throw new Conflict("专题已被修改，请刷新后重试");
    let current = row.current_version;
    let content = row.draft;
    if (cmd.action === "save") {
      content = cmd.draft;
    } else if (cmd.action === "publish") {
      if (!content) throw new Conflict("先保存草稿再发布");
      if (!content.intro || content.steps.some(step => !step)) throw new Conflict("请补齐导读和三个阅读步骤");
      const preview = one(await renderGuides(db, [{ slug, content, publishedAt: null }], new Date()));
      if (preview.refs.length !== content.refs.length) throw new Conflict("引用中有不可见或重复的资料，请检查预览后再发布");
      current = one(await db<{ version: number }[]>`
        INSERT INTO education_versions (slug, version, content, published_at)
        SELECT ${slug}, coalesce(max(version), 0) + 1, ${db.json(content as never)}, now()
        FROM education_versions WHERE slug = ${slug} RETURNING version`).version;
      content = null;
    } else if (cmd.action === "withdraw") {
      if (current === null) throw new Conflict("专题尚未发布");
      current = null;
    } else {
      if (current === cmd.version) throw new Conflict("已经是当前版本");
      const [found] = await db`SELECT 1 FROM education_versions WHERE slug = ${slug} AND version = ${cmd.version}`;
      if (!found) throw new Conflict("没有这个已发布的版本");
      current = cmd.version;
    }
    const next = state(row.revision + 1, current, content);
    await db`UPDATE education_guides SET revision = ${next.revision}, current_version = ${current},
      draft = ${content ? db.json(content as never) : null} WHERE slug = ${slug}`;
    await audit(actor, "education." + cmd.action, "education:" + slug, cmd.reason,
      state(row.revision, row.current_version, row.draft), { ...next, result: "ok" }, { db });
    return { revision: next.revision, current };
  });
}
