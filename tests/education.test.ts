import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";
import { config } from "@aihot/backend/config";
import { changeGuide } from "@aihot/backend/admin/education";
import { closeDb, sql } from "@aihot/backend/db";
import { buildApp } from "../apps/api/src/app.ts";

const t = tag();
const app = await buildApp();
const site = "/api/site/education";
const admin = "/api/admin/education";
const headers = { "x-csrf-token": "dev" };
const course = `course-${t}`;
const talk = `talk-${t}`;
const story = randomUUID();
const source = `school-${t}`;
const other = `faculty-${t}`;
const reading = `reading-${t}`;
const draft = {
  title: "光线的方向", intro: "用一盏灯拍摄一组对话。", steps: ["观察阴影。", "移灯。", "比较两版画面。"],
  direction: "", refs: [
    { kind: "item", id: talk, note: "了解讲者的创作背景" },
    { kind: "item", id: course, note: "从光比开始" },
    { kind: "story", id: story, note: "对照同一场戏的拍法" },
  ],
};
function change(action: string, revision: number, extra: object = {}, slug = reading) {
  return app.inject({ method: "POST", url: `${admin}/${slug}/${action}`, headers, payload: { revision, reason: "审阅教学资料", ...extra } });
}
async function get(url: string, status = 200) {
  const res = await app.inject({ url });
  assert.equal(res.statusCode, status, res.body);
  assert.match(String(res.headers["cache-control"]), /no-store/);
  return res.json();
}

async function add(id: string, title: string, tags: string[], opts: { age?: number; src?: string; category?: string; summary?: string; url?: string } = {}) {
  const src = opts.src ?? source;
  const at = new Date(Date.now() - (opts.age ?? 1) * 86400000);
  const url = opts.url ?? `https://example.org/${id}`;
  await sql`INSERT INTO articles (id, source_id, identity_key, url, title, body_text, discovered_at, timeline_at)
    VALUES (${id}, ${src}, ${id}, ${url}, ${title}, '受限课程全文', ${at}, ${at})`;
  await sql`INSERT INTO publications (article_id, source_id, title, summary, url, discovered_at, timeline_at, sort_at, visible_after,
    category, selected, eligible, channel, tags, body_mode)
    VALUES (${id}, ${src}, ${title}, ${opts.summary ?? null}, ${url}, ${at}, ${at}, ${at}, ${at},
    ${opts.category ?? "edu"}, true, true, 'news', ${tags}, 'summary')`;
}

before(async () => {
  await sql`INSERT INTO sources (id, name, kind, site_fulltext)
    VALUES (${source}, '光影课（学院）', 'rss', false), (${other}, '光影课（教研室）', 'rss', false)`;
  await add(course, "灯光入门课程", ["课程/教学", "灯光"], { summary: "主讲人：李老师。适用阶段：初学者。用明暗对比塑造人物。" });
  await add(talk, "编剧讲座", ["大师班", "编剧"], { src: other, age: 15 });
  await add(`faculty-course-${t}`, "电影学院更新课程设计", ["影视院校"]);
  await add(`student-${t}`, "毕业作品创作复盘", ["影视院校", "剪辑"]);
  await add(`ad-${t}`, "导演课程招生简章", ["课程/教学", "导演"]);
  await add(`bad-url-${t}`, "失效的课程链接", ["课程/教学"], { url: "about:blank" });
  await add(`tip-${t}`, "设置灯位的技巧", ["灯光"], { category: "tip" });
  await add(`future-${t}`, "尚未发布的编剧讲座", ["编剧"], { age: -1 });
  await add(`other-${t}`, "与教育无关", [], { category: "industry" });
  const [s] = await sql`INSERT INTO stories (public_id, title) VALUES (${story}, '布光实践') RETURNING id`;
  const [fact] = await sql`INSERT INTO facts (public_id, story_id, title) VALUES (${t}, ${s.id}, '一次实拍') RETURNING id`;
  await sql`INSERT INTO fact_articles (fact_id, article_id) VALUES (${fact.id}, ${`tip-${t}`})`;
});
beforeEach(() => {
  config.devAdmin = { displayName: t };
  process.env.EDUCATION_ENABLED = "true";
});
after(async () => { await app.close(); await closeDb(); });

test("public access is opt-in and admin preview and changes always require the admin guard", async () => {
  config.devAdmin = null;
  delete process.env.EDUCATION_ENABLED;
  await get(site, 404);
  await get(`${site}/directing`, 404);
  await get(admin, 401);
  assert.equal((await change("save", 0, { draft })).statusCode, 401);
  config.devAdmin = { displayName: t };
  assert.equal((await app.inject({ method: "POST", url: `${admin}/editing/save`, payload: {} })).statusCode, 403);
  const page = await get(`${admin}?slug=screenwriting`);
  assert.equal(page.enabled, false);
  assert.equal(page.editor.preview.latest[0].id, talk);
  process.env.EDUCATION_ENABLED = "1";
  await get(site, 404);
});

test("education uses visible summaries, named evidence, literal search and deduplicated sources", async () => {
  const page = await get(site);
  assert.equal(page.total, 4);
  assert.deepEqual(page.sources, ["光影课"]);
  assert.deepEqual(page.guides.map((g: { slug: string }) => g.slug), ["screenwriting", "directing", "editing"]);
  assert.doesNotMatch(JSON.stringify(page), /受限课程全文|招生简章|尚未发布|灯位的技巧/);
  const q = new URLSearchParams({ kind: "course", direction: "lighting", source: "光影课", days: "7", q: "明暗" });
  const filtered = await get(`${site}?${q}`);
  assert.equal(filtered.total, 1);
  assert.equal(filtered.items[0].id, course);
  assert.equal(filtered.items[0].speaker, "李老师");
  assert.equal(filtered.items[0].level, "初学者");
  assert.equal(filtered.items[0].summary, "用明暗对比塑造人物。");
  const lecture = await get(`${site}?kind=talk`);
  assert.equal(lecture.items[0].speaker, null);
  assert.equal(lecture.items[0].level, null);
  for (const kind of ["talk", "school", "student"]) assert.equal((await get(`${site}?kind=${kind}`)).total, 1);
  for (const query of ["kind=talk&days=7", "direction=editing&kind=course", "q=%", "q=受限课程全文", "source=未接入"]) {
    assert.equal((await get(`${site}?${encodeURI(query)}`)).total, 0);
  }
  for (const query of ["kind=unknown", "days=-1", "page=0", "direction=__proto__", "source=%00"]) await get(`${site}?${query}`, 400);
  const guide = await get(`${site}/screenwriting`);
  assert.equal(guide.latest[0].id, talk);
  assert.equal(guide.latest[0].url, `https://example.org/${talk}`);
  assert.equal(guide.steps.length, 3);
  assert.equal(guide.count, 1);
});

test("a draft can be repaired after stale or duplicate originals fail publication", async () => {
  const slug = "check-links";
  const duplicate = "duplicate-original";
  await add(duplicate, "同一公开课的另一条记录", ["课程/教学", "灯光"], { age: 8, src: other, url: `https://example.org/${course}` });
  assert.equal((await get(`${site}?kind=course`)).total, 1);
  const refs = [draft.refs[1], { kind: "item", id: duplicate, note: "重复原文" }, { kind: "item", id: "missing", note: "未发布" }];
  assert.equal((await change("save", 0, { draft: { ...draft, refs } }, slug)).statusCode, 200);
  const page = await get(`${admin}?slug=${slug}`);
  assert.equal(page.editor.preview.count, 1);
  assert.equal((await change("publish", 1, {}, slug)).statusCode, 409);
  await get(`${site}/${slug}`, 404);
  await sql`DELETE FROM articles WHERE id = ${duplicate}`;
  assert.equal((await change("save", 1, { draft }, slug)).statusCode, 200);
  assert.equal((await change("publish", 2, {}, slug)).statusCode, 200);
  assert.equal((await change("withdraw", 3, {}, slug)).statusCode, 200);
});

test("publication rolls back with its audit and a retry still produces the first version", async () => {
  const slug = "check-audit";
  await changeGuide(slug, { action: "save", revision: 0, reason: "准备草稿", draft }, "review");
  await sql.unsafe(`CREATE FUNCTION reject_education_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.action = 'education.publish' THEN RAISE EXCEPTION 'audit unavailable'; END IF; RETURN NEW; END $$`);
  await sql.unsafe("CREATE TRIGGER reject_education_audit BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION reject_education_audit()");
  try {
    const cmd = { action: "publish", revision: 1, reason: "已校对" };
    await assert.rejects(changeGuide(slug, cmd, "review"), /audit unavailable/);
    await get(`${site}/${slug}`, 404);
    assert.equal((await get(`${admin}?slug=${slug}`)).editor.versions.length, 0);
  } finally {
    await sql.unsafe("DROP TRIGGER reject_education_audit ON audit_log; DROP FUNCTION reject_education_audit()");
  }
  assert.equal((await change("publish", 1, {}, slug)).json().current, 1);
  assert.equal((await change("withdraw", 2, {}, slug)).statusCode, 200);
});

test("draft and ordering are private, stale writes conflict and restore switches versions", async () => {
  assert.equal((await change("save", 0, { draft, reason: " " })).statusCode, 400);
  assert.equal((await change("save", 0, { draft: { ...draft, refs: [draft.refs[0], draft.refs[0]] } })).statusCode, 400);
  assert.equal((await change("save", 0, { draft })).statusCode, 200);
  await get(`${site}/${reading}`, 404);
  assert.doesNotMatch(JSON.stringify(await get(site)), /光线的方向/);
  const preview = (await get(`${admin}?slug=${reading}`)).editor.preview;
  assert.equal(preview.count, 3);
  assert.equal(preview.refs[2].id, story);
  assert.equal((await change("publish", 1)).statusCode, 200);
  const first = await get(`${site}/${reading}`);
  assert.equal(first.refs[0].id, talk);
  assert.doesNotMatch(JSON.stringify(first), /受限课程全文|审阅教学资料|dev:|revision/);
  const reordered = { ...draft, title: "新导读", refs: [...draft.refs].reverse() };
  const writes = await Promise.all([change("save", 2, { draft: reordered }), change("save", 2, { draft: reordered })]);
  assert.deepEqual(writes.map(r => r.statusCode).sort(), [200, 409]);
  assert.deepEqual(await get(`${site}/${reading}`), first);
  assert.equal((await change("publish", 3)).statusCode, 200);
  assert.equal((await get(`${site}/${reading}`)).refs[0].id, story);
  assert.equal((await change("withdraw", 4)).statusCode, 200);
  await get(`${site}/${reading}`, 404);
  assert.equal((await change("restore", 5, { version: 9 })).statusCode, 409);
  assert.equal((await change("restore", 5, { version: 1 })).statusCode, 200);
  assert.deepEqual(await get(`${site}/${reading}`), first);
  const entries = await sql`SELECT * FROM audit_log WHERE subject = ${`education:${reading}`} ORDER BY id`;
  assert.equal(entries.length, 6);
  assert.equal(entries[5].actor, `dev:${t}`);
  assert.equal(entries[5].reason, "审阅教学资料");
  assert.equal(entries[5].before.current, null);
  assert.equal(entries[5].after.current, 1);
});

test("corrections, withdrawals, stale references and source removal immediately change every reading list and count", async () => {
  const reading = "lifecycle";
  assert.equal((await change("save", 0, { draft }, reading)).statusCode, 200);
  assert.equal((await change("publish", 1, {}, reading)).statusCode, 200);
  await sql`UPDATE publications SET title = '修订后的灯光课' WHERE article_id = ${course}`;
  assert.equal((await get(`${site}/${reading}`)).refs[1].title, "修订后的灯光课");
  await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id IN (${talk}, ${`tip-${t}`})`;
  const live = await get(`${site}/${reading}`);
  assert.equal(live.count, 1);
  assert.doesNotMatch(JSON.stringify(live), /创作背景|编剧讲座|布光实践|对照同一/);
  assert.equal((await get(`${site}/screenwriting`)).count, 0);
  const catalog = await get(site);
  assert.equal(catalog.guides.find((g: { slug: string }) => g.slug === reading).count, 1);
  assert.equal((await get(`${site}?kind=talk`)).total, 0);
  await sql`DELETE FROM articles WHERE source_id = ${source}`;
  await sql`DELETE FROM sources WHERE id = ${source}`;
  assert.equal((await get(`${site}/${reading}`)).count, 0);
  assert.equal((await change("withdraw", 2, {}, reading)).statusCode, 200);
  assert.equal((await change("restore", 3, { version: 1 }, reading)).statusCode, 200);
  assert.equal((await get(`${site}/${reading}`)).count, 0);
  assert.deepEqual((await get(site)).sources, []);
  assert.equal((await change("withdraw", 0, {}, "screenwriting")).statusCode, 200);
  await get(`${site}/screenwriting`, 404);
  assert.equal((await change("restore", 1, { version: 0 }, "screenwriting")).statusCode, 200);
  await get(`${site}/screenwriting`);
});

test("lesson formats use summary evidence and bylines stop at punctuation without swallowing the lesson", async () => {
  const src = "editing-lessons";
  await sql`INSERT INTO sources(id,name,kind) VALUES (${src},'剪辑教研室','rss')`;
  await add("editing-course", "声音与剪辑", ["剪辑"], { src, summary: "讲师: Lin, 面向对象: 初级; 这门公开课分三步讲解对白剪辑。" });
  await add("editing-talk", "镜头的时长", ["课程/教学"], { src, summary: "导演在大师班中分析长镜头。" });
  await add("editing-school", "一场对话", [], { src, summary: "教师分享实拍课的教案与评价方式。" });
  await add("bad-authority", "空地址课程", ["剪辑"], { src, url: "https:///course" });
  await add("private-address", "私密链接课程", ["剪辑"], { src, url: "https://user@example.org/course" });
  const page = await get(`${site}?source=剪辑教研室`);
  assert.equal(page.total, 3);
  const course = (await get(`${site}?source=剪辑教研室&kind=course`)).items[0];
  assert.equal(course.id, "editing-course");
  assert.equal(course.speaker, "Lin");
  assert.equal(course.level, "初级");
  assert.equal(course.summary, "这门公开课分三步讲解对白剪辑。");
  assert.equal((await get(`${site}?source=剪辑教研室&kind=talk`)).items[0].id, "editing-talk");
  assert.equal((await get(`${site}?source=剪辑教研室&kind=school`)).items[0].id, "editing-school");
  const latest = (await get(`${site}/editing`)).latest.filter((r: { source: string }) => r.source === "剪辑教研室");
  assert.deepEqual(latest.map((r: { id: string }) => r.id), ["editing-course"]);
});
