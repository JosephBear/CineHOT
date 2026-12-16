import assert from "node:assert/strict";
import { after, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { listReviews, recordReview } from "@aihot/backend/admin/review";
import { Conflict } from "@aihot/backend/audit";
import { buildApp } from "../apps/api/src/app.ts";

after(closeDb);
test("screening is admin only, auditable and leaves every public decision intact", async () => {
  await sql`INSERT INTO sources(id,name,kind) VALUES ('editorial','测试媒体','rss')`;
  await sql`INSERT INTO articles (id,source_id,identity_key,url,title,discovered_at,timeline_at)
    SELECT i,'editorial',i,'https://example.org/'||i,i,now(),now() FROM unnest(ARRAY['a1','a2','a3','a4']) i`;
  await sql`INSERT INTO publications (article_id,title,summary,source_id,channel,url,discovered_at,timeline_at,sort_at,eligible,selected,visible_after,visibility,score)
    SELECT id,'富士发布 GFX ETERNA 55 Plus 双镜头套装','该套装提供机身和两支定焦镜头，公布交付时间和售后服务。',source_id,'news',url,now(),now(),now(),true,true,
      CASE WHEN id='a3' THEN now()+interval '1 day' ELSE now()-interval '1 second' END, CASE WHEN id='a4' THEN 'withdrawn' ELSE 'public' END,24 FROM articles`;
  const [before]=await sql`select jsonb_agg(to_jsonb(p) order by article_id) as entries from publications p`;
  const result=await listReviews();
  assert.deepEqual(result.rows.map(x=>x.id).sort(),['a1','a2']);
  const repeat=result.rows.find(x=>x.action==='combine')!;
  assert.ok(repeat.related);
  const main=result.rows.find(x=>x.id===repeat.related!.id)!;
  const input={version:repeat.version,decision:'combine',reason:'duplicate',relatedId:main.id,relatedVersion:main.version};
  await sql.begin(async tx=>{
    await tx`SELECT article_id FROM publications WHERE article_id=${main.id} FOR UPDATE`;
    await assert.rejects(recordReview(repeat.id,input,'tester'),Conflict);
  });
  await assert.rejects(recordReview(repeat.id,{...input,relatedId:'a4'},'tester'),Conflict);
  const writes=await Promise.allSettled([1,2].map(()=>recordReview(repeat.id,input,'tester')));
  assert.equal(writes.filter(w=>w.status==='fulfilled').length,1);
  assert.equal((await listReviews()).rows.find(r=>r.id===repeat.id)!.decision,'combine');
  const [after]=await sql`select jsonb_agg(to_jsonb(p) order by article_id) as entries from publications p`;
  assert.deepEqual(after,before);
  assert.equal((await sql`SELECT * FROM audit_log WHERE action='editorial.review'`).length,1);
  assert.equal((await sql`SELECT * FROM receipt_attempts`).length,0);
  const saved=(await listReviews()).rows.find(r=>r.id===repeat.id)!;
  await assert.rejects(recordReview(main.id,{...input,version:main.version,relatedId:saved.id,relatedVersion:saved.version},'tester'),Conflict);
  await sql`UPDATE publications SET visibility='withdrawn' WHERE article_id=${repeat.related.id}`;
  const [only]= (await listReviews()).rows;
  assert.equal(only!.decision,null);
  assert.equal(only!.related,undefined);
  await sql`UPDATE publications SET revision=revision+1 WHERE article_id=${only!.id}`;
  await assert.rejects(recordReview(only!.id,{version:only!.version,decision:'read',reason:'method'},'tester'),Conflict);
  // The editor may identify a duplicate even when no heuristic proposes a merge.
  await sql`UPDATE publications SET visibility='public',title='另一家媒体报道了同一事件' WHERE article_id=${main.id}`;
  const pair=(await listReviews()).rows;
  const other=pair.find(x=>x.id===repeat.id)!;
  const primary=pair.find(x=>x.id===main.id)!;
  assert.ok(!other.related);
  await recordReview(other.id,{...input,version:other.version,relatedVersion:primary.version},'tester');
  const linked=(await listReviews()).rows.find(x=>x.id===other.id)!;
  assert.equal(linked.primaryId,main.id);
  await sql`UPDATE publications SET revision=revision+1 WHERE article_id=${main.id}`;
  assert.equal((await listReviews()).rows.find(x=>x.id===other.id)?.decision,null);
  await assert.rejects(recordReview(other.id,{version:linked.version,decision:'normal',reason:'unchanged'},'tester'),Conflict);
});

test("a membership downgraded to a mention no longer supports a review or its suggested merge", async () => {
  await sql`INSERT INTO sources(id,name,kind) VALUES ('fixture-review','摄影观察（内部备注）','rss')`;
  await sql`INSERT INTO articles (id,source_id,identity_key,url,title,discovered_at,timeline_at)
    SELECT i,'fixture-review',i,'https://example.org/'||i,i,now(),now() FROM unnest(ARRAY['e1','e2']) i`;
  const [fact]=await sql`INSERT INTO facts(public_id,title) VALUES('review-fact','电影节公布评审团') RETURNING id`;
  await sql`INSERT INTO fact_articles(fact_id,article_id,role) VALUES (${fact.id},'e1','primary'),(${fact.id},'e2','report')`;
  await sql`INSERT INTO publications(article_id,title,summary,source_id,channel,url,discovered_at,timeline_at,sort_at,
    eligible,selected,visible_after,visibility,fact_id)
    SELECT id,'电影节公布评审团','电影节公布本届评审团的成员、各自代表作与评审流程。',source_id,'news',url,
      now(),now(),now(),true,true,now()-interval '1 second','public',${fact.id} FROM articles WHERE source_id='fixture-review'`;
  const row=async()=>(await listReviews()).rows.find(x=>x.id==='e2')!;
  const before=await row();
  assert.equal(before.action,"combine");
  await sql`UPDATE fact_articles SET role = 'mention' WHERE article_id='e2'`;
  const after=await row();
  assert.equal(after.factId,null);
  assert.equal(after.action,"normal");
  assert.equal(after.source,"摄影观察");
  await assert.rejects(recordReview(after.id,{version:before.version,decision:'normal',reason:'unchanged'},'tester'),Conflict);
});

test("admin routes reject an anonymous viewer and a write without valid CSRF", async () => {
  const app=await buildApp();
  try {
    for(const url of ["/api/admin/review","/api/admin/alerts/mail"]) {
      assert.equal((await app.inject({method:"GET",url})).statusCode,401);
    }
    for(const url of ["/api/admin/review/a1","/api/admin/alerts/maintenance","/api/admin/alerts/reconcile"]){
      const res=await app.inject({method:"POST",url,payload:{}});
      assert.ok([401,403].includes(res.statusCode),String(res.statusCode));
    }
  } finally { await app.close(); }
});

test("a report returning to the queue cannot revive a chained merge", async () => {
  await sql`INSERT INTO sources(id,name,kind) VALUES ('returning','专栏','rss')`;
  await sql`INSERT INTO articles (id,source_id,identity_key,url,title,discovered_at,timeline_at)
    SELECT i,'returning',i,'https://example.org/'||i,i,now(),now() FROM unnest(ARRAY['r1','r2','r3']) i`;
  await sql`INSERT INTO publications(article_id,title,summary,source_id,channel,url,discovered_at,timeline_at,sort_at,
    eligible,selected,visible_after,visibility)
    SELECT id,id,'电影节公布本届评审团的成员、各自代表作与评审流程。',source_id,'news',url,
      now(),now(),now(),true,true,now()-interval '1 second','public' FROM articles WHERE source_id='returning'`;
  const link=async(id:string,primary:string)=>{
    const {rows}=await listReviews();
    await recordReview(id,{version:rows.find(x=>x.id===id)!.version,decision:"combine",reason:"duplicate",
      relatedId:primary,relatedVersion:rows.find(x=>x.id===primary)!.version},"tester");
  };
  await link("r1","r2");
  await sql`UPDATE publications SET visibility='withdrawn' WHERE article_id='r1'`;
  await link("r2","r3");
  await sql`UPDATE publications SET visibility='public' WHERE article_id='r1'`;
  const {rows}=await listReviews();
  assert.equal(rows.find(x=>x.id==="r2")!.primaryId,"r3");
  assert.equal(rows.find(x=>x.id==="r1")!.decision,null);
});
