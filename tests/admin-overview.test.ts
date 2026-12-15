import "./setup.ts";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { stopBoss } from "@aihot/backend/jobs/queue";
import { publishArticle } from "@aihot/backend/publication/publish";

const now = new Date("2026-12-10T12:00:00Z");
const ago = (hours: number) => new Date(now.getTime() - hours * 3600_000);
before(async () => {
  await sql`INSERT INTO sources (id, name, kind, enabled, interval_minutes)
    SELECT 'ops-' || i, 'Source ' || i, 'rss', i <> 4, CASE WHEN i=5 THEN 1440 ELSE 60 END FROM generate_series(1,10) i`;
});
after(async () => {
  await stopBoss();
  await closeDb();
});

async function article(id: string, source = "ops-1", at = ago(3)) {
  await sql`INSERT INTO articles (id, source_id, identity_key, url, title, discovered_at, timeline_at, created_at)
            VALUES (${id}, ${source}, ${id}, 'https://example.org/', '校验文章', ${at}, ${at}, ${at})`;
}

test("公开列表的时间只在进入时记录，编辑、撤回和再入不混淆，旧库缺失不伪造", async () => {
  const id = "public-item";
  await article(id, "ops-10");
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, title_zh, summary_zh, score, selected)
            VALUES (${id}, 1, 'rule', 'pass', '标题', '摘要', 90, false)`;
  const listedAt = async () => (await sql`SELECT * FROM publications WHERE article_id = ${id}`)[0]!.listed_at;
  await publishArticle(id, { now: ago(2) });
  assert.deepEqual(await listedAt(), ago(2));
  await sql`UPDATE analyses SET title_zh = '修订标题' WHERE article_id = ${id}`;
  await publishArticle(id, { now: ago(1) });
  assert.deepEqual(await listedAt(), ago(2));
  await sql`UPDATE publications SET listed_at = NULL WHERE article_id = ${id}`;
  await sql`UPDATE analyses SET title_zh = '历史稿重新编辑' WHERE article_id = ${id}`;
  await publishArticle(id, { now: ago(1) });
  assert.equal(await listedAt(), null);
  await sql`UPDATE analyses SET relevance = 'block' WHERE article_id = ${id}`;
  await publishArticle(id, { now: ago(1) });
  assert.equal(await listedAt(), null);
  await sql`UPDATE analyses SET relevance = 'pass' WHERE article_id = ${id}`;
  await publishArticle(id, { now });
  assert.deepEqual(await listedAt(), now);
});

test("十个信源按窗口去重，预算暂停不计为失败，精选率按本批已评分文章计算", async () => {
  const { sourcePerformance } = await import("@aihot/backend/admin/overview-metrics");
  await sql`INSERT INTO fetch_runs (source_id, status, started_at, error, detail) VALUES
    ('ops-1', 'ok', ${ago(24)}, null, '{"detailFailures": 2}'),
    ('ops-1', 'failed', ${ago(1)}, 'offline', null),
    ('ops-1', 'failed', ${ago(2)}, 'Budget for test exhausted (day)', null),
    ('ops-1', 'ok', ${ago(27)}, null, null),
    ('ops-1', 'skipped', ${ago(3)}, null, null),
    ('ops-2', 'ok', ${ago(2)}, null, null),
    ('ops-2', 'ok', ${ago(1)}, null, '{"notModified":true,"httpStatus":304}'),
    ('ops-8', 'ok', ${ago(3)}, null, '{"httpStatus":304}'),
    ('ops-3', 'failed', ${ago(2)}, 'timeout', null),
    ('ops-5', 'ok', ${ago(8 * 24)}, null, null),
    ('ops-6', 'ok', ${now}, null, null)`;
  await sql`INSERT INTO fetch_runs(source_id,status,started_at,found_count,new_count)
    VALUES ('ops-9','ok',${ago(1)},8,0)`;
  await article("accepted");
  await article("unread");
  await article("not-selected");
  await article("old", "ops-1", ago(120));
  await sql`UPDATE articles SET body_status='unconfirmed' WHERE id='unread'`;
  await sql`INSERT INTO article_discoveries (article_id,source_id,via,discovered_at) VALUES
    ('accepted','ops-1','web',${ago(3)}), ('accepted','ops-7','web',${ago(2)}), ('accepted','ops-7','rss',${ago(1)})`;
  await sql`INSERT INTO analyses (article_id,input_revision,origin,relevance,title_zh,summary_zh,score,selected,created_at)
    SELECT id,1,'model','pass','标题','摘要',90,id='accepted', ${ago(1)} FROM articles WHERE id IN ('accepted','not-selected','old')`;
  await publishArticle("accepted", { releasedAt: ago(1) });
  await publishArticle("not-selected", { now: ago(1) });
  const rows = await sourcePerformance(1, now);
  assert.deepEqual(await sourcePerformance(1, now), rows);
  const by = (n: number) => rows.find(row => row.id === "ops-" + n)!;
  assert.equal(rows.filter(r => r.id.startsWith("ops-")).length, 10);
  const s = by(1);
  assert.deepEqual([s.runs,s.failed,s.previousRuns,s.previousFailed,s.detailFailures], [2,1,1,0,2]);
  assert.deepEqual([s.discoveries,s.added,s.bodyFailures,s.scored,s.listed,s.selected,s.selectedScored], [3,3,1,2,2,1,1]);
  assert.equal(s.selectionRate, 0.5);
  assert.equal(by(2).added, 0);
  assert.deepEqual([by(2).emptyReads,by(2).unchangedReads],[1,1]);
  assert.deepEqual([by(8).emptyReads,by(8).unchangedReads],[0,1]);
  assert.equal(by(9).emptyReads,0,"a populated listing may have no new material");
  assert.equal(by(3).emptyReads,0,"transport errors are tracked separately");
  assert.equal(by(6).emptyReads,0,"outside the window");
  assert.equal(by(2).selectionRate, null);
  assert.equal(by(3).failed, 1);
  assert.equal(by(4).enabled, false);
  assert.equal(by(5).intervalMinutes, 1440);
  assert.equal(by(6).runs, 0);
  assert.deepEqual([by(7).discoveries,by(7).added], [1,0]);
  assert.equal((await sourcePerformance(7, now)).find(r => r.id === 'ops-1')!.added, 4);
  assert.equal((await sourcePerformance(30, now)).find(r => r.id === 'ops-5')!.runs, 1);
  await sql`UPDATE publications SET visibility='withdrawn' WHERE article_id='accepted'`;
  const updated = (await sourcePerformance(1, now)).find(r => r.id === 'ops-1')!;
  assert.deepEqual([updated.selectionRate,updated.listed], [0,1]);
});

test("每次实际请求只计一次，保留不同币种、重试、评测和无法估算次数，重放不收费", async () => {
  const { overviewCosts, overviewBudgets } = await import("@aihot/backend/admin/overview-metrics");
  await sql`INSERT INTO service_prices (service,model,currency,input_per_mtok,cached_per_mtok,output_per_mtok)
    VALUES ('test-cost','model','CNY',2,1,4)`;
  await sql`INSERT INTO budgets (service, per_minute, per_hour, per_day, daily_reset_at)
    VALUES ('test-cost',1,2,2,${ago(0.5)})`;
  await article("charged", "ops-8");
  const [{ id }] = await sql`INSERT INTO receipts (logical_key, service, purpose, subject, status, cost, currency, cost_basis, response)
    VALUES ('bill','test-cost','score_article','article:charged@1','completed',18,'USD','actual','{"sensitive":"SECRET"}') RETURNING id`;
  await sql`INSERT INTO receipt_attempts (receipt_id,attempt,service,model,origin,status,started_at,cost,currency,cost_basis,usage) VALUES
    (${id},1,'test-cost','model','live','failed',${ago(3)},null,null,null,null),
    (${id},2,'test-cost','model','live','received',${ago(2)},0.5,'USD','actual','{"prompt_tokens":1000}'),
    (${id},3,'test-cost','model','live','received',${ago(0.8)},null,null,null,'{"prompt_tokens":1000,"prompt_cache_hit_tokens":500,"completion_tokens":100}'),
    (${id},4,'test-cost','model','live','received',${ago(0.1)},0.12,'CNY','estimated',null),
    (${id},5,'test-cost','model','replay','received',${ago(0.01)},30,'USD','actual',null),
    (${id},6,'test-cost','model','live','received',${ago(24.1)},90,'USD','actual',null)`;
  await sql`WITH eval AS (INSERT INTO receipts (logical_key,service,purpose,status)
    VALUES ('eval','test-fixed','eval_relation_pair','completed') RETURNING id)
    INSERT INTO receipt_attempts (receipt_id,attempt,service,status,started_at,cost,currency,cost_basis)
    SELECT id,1,'test-fixed','received',${ago(2)},0.25,'USD','estimated' FROM eval`;
  const costs = await overviewCosts(1, now);
  assert.doesNotMatch(JSON.stringify(costs), /SECRET/);
  const cny = costs.find(c => c.currency === 'CNY')!;
  assert.deepEqual([cny.estimated,cny.actual,cny.unknown,cny.attempts,cny.sourceId], [0.1219,null,1,3,'ops-8']);
  assert.equal(cny.missingPrice, 0, "a failed call without usage cannot be fixed by adding prices");
  assert.equal(costs.find(c => c.currency === 'USD' && !c.evaluation)!.actual, 0.5);
  const evaluation = costs.find(c => c.evaluation)!;
  assert.deepEqual([evaluation.estimated,evaluation.sourceId], [0.25,null]);
  const budget = (await overviewBudgets(now)).find(b => b.service === 'test-cost')!;
  assert.deepEqual([budget.minute,budget.hour,budget.day], [0,2,1]);
});

test("向量调用按输入估价，批量请求不归给首篇，费用窗口含起点不含终点", async () => {
  const { overviewCosts } = await import("@aihot/backend/admin/overview-metrics");
  await article("vector-first", "ops-9");
  await sql`INSERT INTO service_prices (service,model,currency,input_per_mtok)
    VALUES ('vectors','','CNY',2), ('vectors','tiny','USD',1)`;
  await sql`WITH requests AS (
    INSERT INTO receipts (logical_key,service,purpose,subject,status,request)
    SELECT 'vector-'||i, 'vectors', 'embedding', 'article:vector-first', 'completed', jsonb_build_object('count',i)
    FROM generate_series(1,2) i RETURNING id,request
  ) INSERT INTO receipt_attempts (receipt_id,attempt,service,model,status,started_at,usage)
    SELECT id,n,'vectors',CASE WHEN request->>'count'='1' THEN 'tiny' ELSE 'large' END,'received',
      CASE n WHEN 1 THEN ${ago(24)}::timestamptz ELSE ${now}::timestamptz END,
      '{"prompt_tokens":1200,"total_tokens":1200}' FROM requests CROSS JOIN generate_series(1,2) n`;
  const rows = (await overviewCosts(1, now)).filter(c => c.service === "vectors");
  const single = rows.find(c => c.model === "tiny")!;
  const batch = rows.find(c => c.model === "large")!;
  assert.equal(single.retries + batch.retries, 0, "the attempts at the exclusive cutoff are retries");
  assert.deepEqual([single.sourceId, single.attempts, single.estimated, single.currency], ["ops-9", 1, 0.0012, "USD"]);
  assert.deepEqual([batch.sourceId, batch.attempts, batch.estimated, batch.currency], [null, 1, 0.0024, "CNY"]);
});

test("后台容量按小时覆盖，拒绝符号链接，不泄露路径，旧备份与非缓存文件不会列入清理", async () => {
  const { mkdir, writeFile, symlink, utimes, stat } = await import("node:fs/promises");
  const path = await import("node:path");
  const { config } = await import("@aihot/backend/config");
  const { sampleOverviewStorage, readOverviewStorage, readOverviewDisks } = await import("@aihot/backend/operations/overview-storage");
  const root = config.dataDir;
  const outside = path.resolve(root, "../sensitive-path");
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(outside, "private"), "never-count");
  for (const name of ["imgcache/old", "ogcache/recent", "backups/archive.dump", "uploads/private-name"]) {
    const file = path.join(root, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "12345");
    if (!name.includes("recent")) await utimes(file, ago(800), ago(800));
  }
  await symlink(outside, path.join(root, "imgcache/linked"));
  await symlink(path.join(outside, "private"), path.join(root, "imgcache/alias"));
  assert.equal(await readOverviewStorage(), null);
  await sampleOverviewStorage(now);
  await sampleOverviewStorage(new Date(now.getTime()+10_000));
  const result = await readOverviewStorage();
  assert.equal(result?.data?.bytes,20);
  assert.equal(result?.data?.backupBytes,5);
  assert.deepEqual(result?.data?.caches.map(c => [c.kind,c.files,c.bytes,c.expired,c.reclaimable]),
    [["imgcache",1,5,1,5],["ogcache",1,5,0,0]]);
  assert.equal(result?.disks.length,1);
  assert.equal((await readOverviewDisks())?.disks[0].daysLeft,null);
  assert.doesNotMatch(JSON.stringify(result), /private-name|sensitive-path|archive.dump|\/Users\//);
  assert.equal((await stat(path.join(root,"backups/archive.dump"))).size,5);
  assert.equal((await stat(path.join(root,"imgcache/old"))).size,5);
  assert.equal((await sql`SELECT count(*) AS n FROM overview_storage`)[0].n,1);
  const alias = path.resolve(root,"../data-alias");
  await symlink(root, alias);
  config.dataDir = alias;
  try {
    await sampleOverviewStorage(ago(-1));
    const partial = await readOverviewStorage();
    assert.equal(partial?.data,null);
    assert.ok(partial?.database?.bytes);
  } finally { config.dataDir=root; }
});

test("七天净增长仅用于完整、同容量、正增长的观测", async () => {
  const { remainingDays } = await import("@aihot/backend/operations/overview-storage");
  const samples = Array.from({length:8},(_,i)=>({ sampledAt:ago((7-i)*24).toISOString(), freeBytes:170-10*i,totalBytes:300 }));
  assert.equal(remainingDays(samples),10);
  assert.equal(remainingDays(samples.slice(1)),null);
  assert.equal(remainingDays(samples.map(s=>({...s,freeBytes:150}))),null);
  assert.equal(remainingDays([{...samples[0],totalBytes:500},...samples.slice(1)]),null);
});

test("只有管理员能读运营结果，关闭入口时不返回指标，禁用缓存与写请求", async () => {
  const { default: Fastify } = await import("fastify");
  const { config } = await import("@aihot/backend/config");
  const { registerAdmin } = await import("../apps/api/src/routes/admin.ts");
  const app = Fastify();
  registerAdmin(app);
  const admin = config.devAdmin;
  const flag = process.env.ADMIN_OVERVIEW_ENABLED;
  const url = "/api/admin/overview";
  try {
    config.devAdmin = null;
    process.env.ADMIN_OVERVIEW_ENABLED = "true";
    assert.equal((await app.inject({ url })).statusCode,401);
    config.devAdmin = { displayName: "Tester" };
    process.env.ADMIN_OVERVIEW_ENABLED = "false";
    assert.deepEqual((await app.inject({ url })).json(), { enabled:false });
    process.env.ADMIN_OVERVIEW_ENABLED = "true";
    const response = await app.inject({url: url + "?days=7"});
    assert.equal(response.statusCode,200);
    assert.match(response.headers["cache-control"]!,/no-store/);
    assert.equal(response.json().days,7);
    assert.equal(response.json().timezone,"Asia/Shanghai");
    assert.equal((await app.inject({url,method:"POST"})).statusCode,404);
  } finally {
    config.devAdmin=admin;
    if (flag === undefined) delete process.env.ADMIN_OVERVIEW_ENABLED;
    else process.env.ADMIN_OVERVIEW_ENABLED=flag;
    await app.close();
  }
});

test("心跳与当前 worker 真评分分开，停用、无新增、等待额度、终态失败和恢复分别可查", async () => {
  const { readOverview } = await import("@aihot/backend/admin/overview");
  const { release, config } = await import("@aihot/backend/config");
  const { getBoss } = await import("@aihot/backend/jobs/queue");
  await getBoss();
  const models = config.modelCallsEnabled;
  const collect = process.env.COLLECT_ENABLED;
  const read = async () => readOverview(1,now);
  const step = (result: Awaited<ReturnType<typeof read>>, key: string) => result.steps.find(s=>s.key===key)!;
  const heartbeat = { release, startedAt:ago(1).toISOString(), host:"private-host", pid:123 };
  await sql`INSERT INTO settings (key,value,updated_at) VALUES ('heartbeat.worker',${sql.json(heartbeat)},${ago(0.01)})
    ON CONFLICT (key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`;
  await sql`UPDATE sources SET last_ok_at=${ago(0.5)}, last_fetch_at=${ago(0.5)}, next_fetch_at=${ago(-0.5)}, health='ok'
    WHERE id='ops-2'`;
  await sql`UPDATE articles SET processing_state='analyzed'`;
  try {
    process.env.COLLECT_ENABLED = "false";
    config.modelCallsEnabled = false;
    const paused = await read();
    assert.equal(paused.worker?.alive,true);
    assert.equal(step(paused,"collect").state,"off");
    assert.equal(step(paused,"score").state,"off");
    config.modelCallsEnabled = true;
    process.env.COLLECT_ENABLED = "true";
    const quiet = await read();
    assert.equal(step(quiet,"score").lastSuccessAt,null);
    assert.equal(step(quiet,"ingest").state,"quiet");
    await article("waiting","ops-8",ago(0.4));
    await sql`UPDATE articles SET processing_error='Budget for llm exhausted (hour)',processing_retry_at=${ago(-0.2)} WHERE id='waiting'`;
    const waiting = await read();
    assert.equal(step(waiting,"score").state,"budget");
    assert.equal(waiting.queue?.oldestId,"waiting");
    assert.equal(step(waiting,"score").href,"/admin/content/waiting");
    await sql`UPDATE articles SET processing_state='failed',processing_error='SENSITIVE' WHERE id='waiting'`;
    await sql`INSERT INTO job_runs (job,status,started_at,finished_at,error) VALUES ('ops.backup','failed',${ago(2)},${ago(1)},'SENSITIVE')`;
    const failed = await read();
    assert.equal(step(failed,"score").state,"failed");
    assert.equal(step(failed,"backup").state,"failed");
    assert.doesNotMatch(JSON.stringify(failed),/private-host|SENSITIVE/);
    await sql`UPDATE articles SET processing_state='analyzed' WHERE id='waiting'`;
    const [{id}] = await sql`INSERT INTO receipts (logical_key,service,purpose,status)
      VALUES ('live-score','llm','score_article','completed') RETURNING id`;
    await sql`INSERT INTO analyses (article_id,input_revision,origin,score,receipt_ids,created_at)
      VALUES ('waiting',1,'model',91,ARRAY[${id}::bigint],${ago(0.1)})`;
    await sql`INSERT INTO receipt_attempts (receipt_id,attempt,service,status,started_at,origin)
      VALUES (${id},1,'llm','received',${ago(0.2)},'replay'), (${id},2,'llm','received',${ago(2)},'live')`;
    assert.equal(step(await read(),"score").lastSuccessAt,null);
    await sql`UPDATE receipt_attempts SET started_at=${ago(0.2)} WHERE receipt_id=${id} AND attempt=2`;
    const recovered = await read();
    assert.equal(step(recovered,"score").state,"ok");
    assert.equal(step(recovered,"score").lastSuccessAt,ago(0.1).toISOString());
    await sql`UPDATE articles SET revision=2 WHERE id='waiting'`;
    assert.equal(step(await read(),"score").lastSuccessAt,null);
  } finally {
    config.modelCallsEnabled = models;
    if (collect === undefined) delete process.env.COLLECT_ENABLED;
    else process.env.COLLECT_ENABLED=collect;
  }
});

test("最近 60 期的历史日报缺口与当期失败分列，历史重试不覆盖已完成的今天", async () => {
  const { readOverview } = await import("@aihot/backend/admin/overview");
  const { dueDaily } = await import("@aihot/backend/reports/compose");
  const { addDays } = await import("@aihot/contracts/time");
  const due = dueDaily(now);
  await sql`INSERT INTO reports (kind,key,window_start,window_end,content,generated_at)
    SELECT 'daily', (${due}::date-i)::text, ${now}::timestamptz - (i+1)*interval '1 day',
      ${now}::timestamptz - i*interval '1 day', '{}', ${now}::timestamptz-i*interval '1 day'
    FROM generate_series(0,65) i WHERE i NOT IN (3,20,61)`;
  await sql`INSERT INTO job_runs (job,status,started_at,finished_at,error)
    VALUES ('reports.compose','failed',${ago(0.5)},${ago(0.4)},'historic gap')`;
  const current = await readOverview(1,now);
  assert.equal(current.steps.find(s=>s.key==="daily")?.state,"ok");
  assert.equal(current.dailyHistory?.expected,60);
  assert.equal(current.dailyHistory?.published,58);
  assert.deepEqual(current.dailyHistory?.missing,[addDays(due,-20),addDays(due,-3)]);
  await sql`DELETE FROM reports WHERE key=${due} AND kind='daily'`;
  const missing = await readOverview(1,now);
  assert.equal(missing.steps.find(s=>s.key==="daily")?.state,"failed");
  assert.equal(missing.dailyHistory?.published,57);
  assert.deepEqual(missing.dailyHistory?.missing,[addDays(due,-20),addDays(due,-3)]);
});

test("明确标注的评分金标样本单列为评测，缺价次数保留，回执原文不外露", async () => {
  const { overviewCosts } = await import("@aihot/backend/admin/overview-metrics");
  await sql`WITH eval AS (INSERT INTO receipts (logical_key,service,purpose,subject,status,request)
    VALUES ('gold','unpriced','score_article','article:gold-case01@1','completed','{"sensitive":"DO_NOT_RETURN"}') RETURNING id)
    INSERT INTO receipt_attempts (receipt_id,attempt,service,model,status,started_at,usage)
    SELECT id,1,'unpriced','other','received',${ago(1)},'{"prompt_tokens":1200,"completion_tokens":50}' FROM eval`;
  const result = (await overviewCosts(1,now)).find(c=>c.service==="unpriced")!;
  assert.deepEqual([result.evaluation,result.unknown,result.estimated,result.currency],[true,1,null,null]);
  assert.equal(result.missingPrice,1);
  assert.doesNotMatch(JSON.stringify(result),/DO_NOT_RETURN|gold-case01/);
});

test("费用缺价只计用量完整但缺必要单价的尝试，保留异常用量供核对", async () => {
  const { overviewCosts } = await import("@aihot/backend/admin/overview-metrics");
  await sql`INSERT INTO service_prices (service,model,currency,input_per_mtok) VALUES ('partial','','CNY',2)`;
  await sql`WITH request AS (INSERT INTO receipts (logical_key,service,purpose,status)
    VALUES ('partial-price','partial','score_article','completed') RETURNING id)
    INSERT INTO receipt_attempts (receipt_id,attempt,service,status,started_at,usage)
    SELECT id,n,'partial','received',${ago(1)},usage::jsonb FROM request CROSS JOIN (VALUES
      (1,'{"prompt_tokens":100,"completion_tokens":2}'),
      (2,'{"prompt_tokens":100,"completion_tokens":0}'),
      (3,'{"prompt_tokens":100}'),
      (4,'{"prompt_tokens":100,"completion_tokens":1,"prompt_cache_hit_tokens":101}'),
      (5,'{"prompt_tokens":100,"completion_tokens":1,"prompt_cache_hit_tokens":"bad"}')
    ) sample(n,usage)`;
  const row = (await overviewCosts(1,now)).find(c=>c.service==="partial")!;
  assert.deepEqual([row.attempts,row.estimated,row.unknown,row.missingPrice],[5,0.0002,4,1]);
});

test("抓取成功时间晚于同次入库时间时，不会误报无新增", async () => {
  const { readOverview } = await import("@aihot/backend/admin/overview");
  const collect = process.env.COLLECT_ENABLED;
  try {
    process.env.COLLECT_ENABLED="true";
    await sql`UPDATE sources SET last_ok_at=${ago(0.01)}, last_fetch_at=${ago(0.01)} WHERE id='ops-2'`;
    await article("same-run","ops-2",ago(0.02));
    await sql`INSERT INTO fetch_runs (source_id,status,started_at,finished_at,new_count)
      VALUES ('ops-2','ok',${ago(0.03)},${ago(0.01)},1)`;
    const result = await readOverview(1,now);
    assert.equal(result.steps.find(s=>s.key==="ingest")?.state,"ok");
  } finally {
    if (collect === undefined) delete process.env.COLLECT_ENABLED;
    else process.env.COLLECT_ENABLED=collect;
  }
});

test("备份仅认清单中的已验证对象，备份名和上传地址不出现在 API 中", async () => {
  const { readOverview } = await import("@aihot/backend/admin/overview");
  const manifest = { at:ago(1).toISOString(),uploaded:false,objects:[{key:"sensitive-host.dump",bytes:4096,sha256:"a".repeat(64)}] };
  await sql`INSERT INTO settings (key,value) VALUES ('backup.last',${sql.json(manifest)})`;
  const local = await readOverview(1,now);
  assert.deepEqual(local.backup,{localAt:manifest.at,uploadedAt:null,verifiedBytes:4096});
  assert.doesNotMatch(JSON.stringify(local),/sensitive-host/);
  await sql`UPDATE settings SET value=${sql.json({...manifest,uploaded:true})} WHERE key='backup.last'`;
  assert.equal((await readOverview(1,now)).backup?.uploadedAt,manifest.at);
  await sql`UPDATE settings SET value=${sql.json({...manifest,filesError:"sensitive-host"})} WHERE key='backup.last'`;
  assert.equal((await readOverview(1,now)).backup?.verifiedBytes,null);
  const prior = { ...manifest, at:ago(25).toISOString(), uploaded:true };
  await sql`INSERT INTO job_runs (job,status,started_at,finished_at,detail)
    VALUES ('ops.backup','ok',${ago(25)},${ago(24.9)},${sql.json(prior)})`;
  const previous = (await readOverview(1,now)).backup;
  assert.deepEqual(previous, { localAt:prior.at, uploadedAt:ago(24.9).toISOString(), verifiedBytes:4096 });
  assert.doesNotMatch(JSON.stringify(previous),/sensitive-host/);
});

test("个别统计不可用时，其他区域保留可核对结果", async () => {
  const { readOverview } = await import("@aihot/backend/admin/overview");
  await sql`ALTER TABLE service_prices RENAME TO unavailable_prices`;
  try {
    const partial = await readOverview(1,now);
    assert.equal(partial.costs,null);
    assert.ok(partial.budgets?.length);
    assert.ok(partial.sources?.length);
  } finally {
    await sql`ALTER TABLE unavailable_prices RENAME TO service_prices`;
  }
});

test("未记录入池时间的历史文章不能证明主站新鲜度，未启用的磁盘阈值不触发预警", async () => {
  const { readOverview } = await import("@aihot/backend/admin/overview");
  const previous = process.env.ALERT_THRESHOLDS_ENABLED;
  const snapshot = { sampledAt:now.toISOString(),database:null,data:null,disks:[{id:"test",freeBytes:5,totalBytes:100}] };
  await sql`UPDATE publications SET listed_at=NULL`;
  await sql`INSERT INTO overview_storage (hour,sampled_at,snapshot) VALUES (${ago(-2)},${now},${sql.json(snapshot)})`;
  try {
    process.env.ALERT_THRESHOLDS_ENABLED="false";
    const result = await readOverview(1,now);
    assert.equal(result.steps.find(s=>s.key==="publish")?.state,"unknown");
    assert.equal(result.steps.find(s=>s.key==="publish")?.lastSuccessAt,null);
    assert.equal(result.steps.find(s=>s.key==="disk")?.state,"ok");
    process.env.ALERT_THRESHOLDS_ENABLED="true";
    assert.equal((await readOverview(1,now)).steps.find(s=>s.key==="disk")?.state,"low");
  } finally {
    if (previous === undefined) delete process.env.ALERT_THRESHOLDS_ENABLED;
    else process.env.ALERT_THRESHOLDS_ENABLED=previous;
  }
});
