import "./setup.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import Fastify from "fastify";
import { closeDb, sql } from "@aihot/backend/db";
import { config } from "@aihot/backend/config";
import { registerAdmin } from "../apps/api/src/routes/admin.ts";

const app = Fastify();
registerAdmin(app);
after(async () => {
  await app.close();
  await closeDb();
});

test("合成 30 天运营数据的只读总览采样", async () => {
  config.devAdmin = { displayName:"Admin" };
  process.env.ADMIN_OVERVIEW_ENABLED="true";
  await sql`INSERT INTO sources (id,name,kind,enabled,last_ok_at,last_fetch_at,next_fetch_at)
    SELECT 'bench-'||i,'合成来源 '||i,'rss',true,now()-interval '2 min',now()-interval '2 min',now()+interval '58 min'
    FROM generate_series(1,92) i`;
  await sql`INSERT INTO fetch_runs (source_id, status,started_at,finished_at,new_count)
    SELECT 'bench-'||i,'ok',now()-j*interval '1 hour'-interval '3 min',
      now()-j*interval '1 hour'-interval '2 min', i%3 FROM generate_series(1,92) i CROSS JOIN generate_series(0,719) j`;
  await sql`INSERT INTO articles (id,source_id,identity_key,url,title,discovered_at,created_at,timeline_at,processing_state)
    SELECT 'b'||i,'bench-'||(1+(i%92)),'b'||i,'https://example.org','测试',
      now()-i*interval '7 min',now()-i*interval '7 min',now()-i*interval '7 min','analyzed' FROM generate_series(1,6000) i`;
  await sql`INSERT INTO analyses (article_id,input_revision,origin,score,created_at)
    SELECT id,1,'model',75,created_at FROM articles WHERE id LIKE 'b%'`;
  await sql`INSERT INTO service_prices (service,model,currency,input_per_mtok,cached_per_mtok,output_per_mtok)
    VALUES ('bench','sim','CNY',2,1,4)`;
  await sql`WITH requests AS (
    INSERT INTO receipts (logical_key,service,purpose,subject,status,created_at)
    SELECT 'target-'||i,'bench', (ARRAY['score_article','group_article','prefilter_article','structure_article','summarize_article'])[i%5+1],
      'article:b'||(i/10+1)||'@1','completed',now()-(i+1)*interval '43 sec' FROM generate_series(0,59999) i
    RETURNING id,created_at)
    INSERT INTO receipt_attempts (receipt_id,attempt,service,model,status,started_at,usage)
    SELECT id,1,'bench','sim','received',created_at,'{"prompt_tokens":1000,"completion_tokens":300,"prompt_cache_hit_tokens":250}' FROM requests`;
  for (const table of ["fetch_runs","sources","articles","analyses","receipts","receipt_attempts"]) await sql`ANALYZE ${sql(table)}`;
  for (const days of [1,7,30]) {
    const times: number[] = [];
    for(let i=0;i<22;i++) {
      const start = performance.now();
      const result=await app.inject({url:"/api/admin/overview?days="+days});
      if(i>=2) times.push(performance.now()-start);
      assert.equal(result.statusCode,200);
      assert.equal(result.json().sources.length>=92,true);
      assert.equal(result.json().costs.length>0,true);
      if(days===30) assert.equal(result.json().costs.reduce((n:number,r:{attempts:number})=>n+r.attempts,0),60000);
    }
    times.sort((a,b)=>a-b);
    console.log(days,"days 20 reads, p50/p95 ms",times[9].toFixed(1),times[18].toFixed(1));
  }
});
