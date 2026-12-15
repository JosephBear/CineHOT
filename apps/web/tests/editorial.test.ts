import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium, expect } from "@playwright/test";
import { fakeApi, FIXTURE_AT, startWebServer, visit } from "./web-server.ts";

test("private review hides hints, permits an independent choice of primary report and exports labels without credentials",async()=>{
  const sample={timeline:FIXTURE_AT,summary:"两篇报道共享同一场活动，需检查测试样机与量产机之间的差别。",category:"gear",
    action:"normal",firstParty:false,independent:false,composite:false,factId:null,selected:true,score:42,
    originalAvailable:true,source:"摄影观察",reasons:["核对样机"],url:"https://example.org/camera",decision:null,reason:null};
  const rows=[
    {...sample,id:"news",title:"电影摄影机外录与宽容度测试",action:"combine",version:"a".repeat(64),related:{id:"main",title:"摄影机发布",kind:"repeat"}},
    {...sample,id:"main",title:"摄影机发布",url:"https://news.google.com/rss/articles/privateGroup",originalAvailable:false,version:"b".repeat(64)},
    {...sample,id:"other",title:"另一份测试记录",version:"c".repeat(64)},
  ];
  let write: Record<string,unknown> | undefined;
  const api=fakeApi(async(url,_res,req)=>{
    if(url.pathname==="/api/admin/me")return {name:"编辑",csrf:"fixture-review-token"};
    if(url.pathname==="/api/admin/nav-counts")return {};
    if(url.pathname==="/api/admin/review")return {generatedAt:FIXTURE_AT,rows,ruleVersion:"review",limit:300};
    if(url.pathname==="/api/admin/review/news"){
      let body="";
      for await(const chunk of req)body+=chunk;
      write={...JSON.parse(body),csrf:req.headers["x-csrf-token"]};
      Object.assign(rows[0]!,{primaryId:"other",decision:"combine",reason:"duplicate"});
      Object.assign(rows[1]!,{action:"combine",related:{id:"news",title:rows[0]!.title,kind:"repeat"}});
      return {id:"news"};
    }
  });
  const web=await startWebServer(api);
  const browser=await chromium.launch({channel:"chromium"});
  try{
    const page=await browser.newPage({viewport:{width:360,height:800},reducedMotion:"reduce"});
    page.setDefaultTimeout(6500);
    const response=await fetch(web.origin+"/admin/review");
    assert.match(response.headers.get("cache-control")??"",/no-store/);
    await visit(page,web.origin+"/admin/review");
    await expect(page.getByText("建议归入主稿")).toBeVisible();
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    await page.getByLabel("隐藏模型分数与建议").check();
    await expect(page.getByText(/建议归入主稿|当前精选|核对样机|关联稿对照/)).toHaveCount(0);
    await page.getByLabel("搜索待审稿").fill("宽容度");
    await page.getByLabel("审核决定").selectOption("combine");
    await expect(page.getByLabel("指定主稿")).toHaveValue("");
    await page.getByLabel("指定主稿").selectOption("other");
    await page.getByLabel("决定依据").selectOption("duplicate");
    await page.getByRole("button",{name:"保存标注"}).click();
    await expect(page.getByText("当前条件下没有稿件")).toBeVisible();
    assert.deepEqual(write,{version:rows[0]!.version,decision:"combine",reason:"duplicate",relatedId:"other",relatedVersion:rows[2]!.version,csrf:"fixture-review-token"});
    await page.setViewportSize({width:1280,height:820});
    await page.getByLabel("隐藏模型分数与建议").uncheck();
    await page.getByLabel("审核队列").selectOption("done");
    await expect(page.getByText("另一份测试记录")).toBeVisible();
    await expect(page.getByText(/系统对照稿《摄影机发布》/)).toBeVisible();
    const download=page.waitForEvent("download");
    await page.getByRole("button",{name:"导出本批与标注"}).click();
    const text=await new Response(await (await download).createReadStream() as unknown as BodyInit).text();
    const batch=JSON.parse(text);
    assert.equal(batch.snapshot.length,3);
    assert.equal(batch.snapshot.find((r:{id:string})=>r.id==="main").indexOnly,true);
    assert.doesNotMatch(text,/news\.google\.com|privateGroup/);
    assert.deepEqual(batch.labels,[{id:"news",decision:"combine",reason:"duplicate",event:"other",primaryId:"other",split:"provisional"}]);
    assert.doesNotMatch(text,/fixture-review-token|核对样机|originalAvailable|example\.org/);
    await page.getByLabel("审核队列").selectOption("pending");
    await page.getByLabel("搜索待审稿").fill("摄影机发布");
    await page.getByLabel("审核决定").selectOption("combine");
    await page.getByLabel("决定依据").selectOption("duplicate");
    await expect(page.getByLabel("指定主稿")).toHaveValue("");
    await expect(page.getByRole("button",{name:"保存标注"})).toBeDisabled();
  }finally{await browser.close();await web.stop();}
});
