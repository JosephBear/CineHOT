import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateQueue, reviewArticle, compareReports, type EditorialItem } from "@aihot/industry/review";

const entry = (title: string, extra: Partial<EditorialItem> = {}): EditorialItem => ({
  id: title, title, summary: "本次发布介绍了具体产品的参数、到货时间与适用范围。", category:"gear", source:"厂商", firstParty:false,
  selected:true, timeline:"2026-11-21T08:00:00Z", ...extra,
});

test("a news index alone cannot justify a reading recommendation or a duplicate merge", () => {
  const item = entry("镜头上手实测", {exactUrl:"https://news.google.com/rss/articles/test",summary:"对比镜头实拍的场景及现场拍摄条件，提供逐帧拆解。"});
  assert.equal(reviewArticle(item).action, "verify");
  assert.equal(reviewArticle({...item,originalAvailable:true}).action, "read");
  assert.equal(reviewArticle({...item,exactUrl:"https://studio.example/news/test"}).action, "read");
});

test("editorial screening distinguishes a deal from a test, with evidence separate from score", () => {
  assert.equal(reviewArticle(entry("SmallHD 监视器限时降价 50%，仅售 199 美元")).action, "brief");
  assert.equal(reviewArticle(entry("降价后值得买吗？SmallHD 监视器实测", {summary:"在片场用波形图对比三种信号，测得 1000 尼特并演示曝光设置。"})).action, "read");
  assert.equal(reviewArticle(entry("可灵发布自称全球首个全自动电影生成系统", {category:"ai",firstParty:true})).action, "verify");
  assert.equal(reviewArticle(entry("AI 编程助手支持数据库查询", {category:"ai"})).action, "verify");
  const feature = entry("发布 Voice 3.2，支持分镜剪辑", {category:"ai",summary:"公告称软件已经可以根据分镜生成视频，厂商表示效果有明显提升。"});
  assert.notEqual(reviewArticle(feature).action,"read");
  assert.equal(compareReports(feature,entry("Voice 3.2 发布，新增视频生成")).kind,"different");
  assert.equal(compareReports({...feature,title:"推出 Sora 3.2，支持分镜剪辑"},entry("Sora 3.2 发布，新增视频生成")).kind,"repeat");
  assert.equal(compareReports({...feature,title:"Sora 3.2 分镜剪辑实测"},entry("Sora 3.2 发布，新增视频生成")).kind,"progress");
  assert.equal(reviewArticle(entry("厂商发布新一代产品", {firstParty:true})).action, "normal");
  assert.equal(reviewArticle(entry("调色软件发布 4.2 修复，解决色彩偏移",{firstParty:true,summary:"修复在导出 Rec.709 视频时色彩偏移的问题，并附有升级说明。"})).action,"read");
  assert.equal(reviewArticle(entry("录音师详解拍摄现场如何避开电流噪声", {summary:null})).action, "verify");
  assert.equal(reviewArticle(entry("调色师实操演示如何匹配肤色", {category:"edu",summary:"用二级校色和矢量示波器匹配两个机位的肤色，给出节点设置与注意事项。",selected:false})).action, "read");
});

test("cross-language product aliases retrieve a repeated announcement, without collapsing a hands-on story", () => {
  const a=entry("富士发布 GFX ETERNA 55 Plus 双镜头套装");
  assert.equal(compareReports(a,entry("Fujifilm GFX ETERNA 55 Plus Filmmaking Camera Kit")).kind, "repeat");
  assert.equal(compareReports(a,entry("Fujifilm 推出双镜头 GFX Eterna 55 套装，称可省近 1 万美元")).kind, "repeat");
  assert.notEqual(compareReports(a,entry("富士发布 GFX ETERNA 55 基础套装")).kind, "repeat");
  assert.notEqual(compareReports(entry("可灵发布 Kling Image 4.0 图像模型预告"),entry("可灵发布 Image 4.0，支持原生 8K 图像生成")).kind, "repeat");
  assert.notEqual(compareReports(entry("品牌 A 发布 8K 电影机"),entry("品牌 B 发布 8K 电影机")).kind, "repeat");
  assert.equal(compareReports(a,entry("GFX ETERNA 55 Plus 套装上手实测")).kind, "progress");
  for (const [a,b] of [["Sony FX3 上市","Sony FX30 上市"],["DaVinci Resolve 21.2.2 更新","达芬奇 Resolve 21.2.3 更新"],
    ["第 79 届戛纳电影节开幕","第 80 届戛纳电影节开幕"],["灯光课程 第1期","灯光课程 第2期"],
    ["Canon EOS R5 Mark II 发布","Canon EOS R5 Mark III 发布"],["ARRI 发布新品","ARRI 官网更新"]]) {
    assert.notEqual(compareReports(entry(a!),entry(b!)).kind, "repeat");
  }
  assert.equal(compareReports(a,entry("GFX ETERNA 55 Plus 套装发布等本周新闻汇总")).kind,"roundup");
  assert.notEqual(compareReports(entry("佳能 R5 发布"),entry("Sony R5 发布")).kind,"repeat");
  assert.notEqual(compareReports(entry("索尼 FX3 发布新固件"),entry("索尼 FX3 发布新配件")).kind,"repeat");
  assert.notEqual(compareReports(entry("Sony FX3 发布新套装"),entry("Sony FX3 发布新套装预告")).kind,"repeat");
  assert.notEqual(compareReports(entry("Sony FX3 发布新套装"),entry("Sony FX3 发布新套装海外售价调整")).kind,"repeat");
});

test("a shadow queue groups once, gives primary sources priority and never writes a decision", () => {
  const a = entry("富士 GFX ETERNA 55 Plus 套装发布", {id:"a"});
  const b = entry("富士 GFX ETERNA 55 Plus 双镜头套装发布", {id:"b",firstParty:true});
  const c = {...a, id:"c", timeline:"2025-03-01T00:00:00Z"};
  const d = {...a, id:"d", independent:true};
  const group = evaluateQueue([c,a,b,d]);
  assert.equal(group.find(x=>x.id==="a")?.related?.id,"b");
  assert.equal(group.find(x=>x.id==="a")?.action,"combine");
  for(const id of ["b","c","d"])assert.notEqual(group.find(x=>x.id===id)?.action,"combine");
  assert.equal(a.selected,true);
});

test("shared fact or URL cannot override conflicting events and independent reviews", () => {
  const launch = entry("索尼 FX3 正式发布", {id:"launch", factId:"fx3", firstParty:true});
  for (const title of ["Sony FX3 发布固件", "索尼 FX3 降价", "Sony FX3 上手评测", "Sony FX3 发布后实验室测试", "Sony FX3 Camera Review"]) {
    const other = entry(title, {id:"other", factId:"fx3"});
    assert.equal(evaluateQueue([launch,other])[1]!.related?.kind, "progress", title);
    assert.notEqual(compareReports({...launch,exactUrl:"1"},{...other,exactUrl:"1"}).kind, "repeat", title);
  }
  assert.equal(compareReports(launch,entry("Sony FX3 上市",{factId:"fx3"})).kind,"repeat");
});
