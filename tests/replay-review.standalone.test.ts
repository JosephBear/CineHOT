import test from "node:test";
import assert from "node:assert/strict";
import { replaySelection, replayRelations, benchmarkCases } from "../scripts/replay-review.ts";

test("anonymized exports preserve the need to verify news indexes",()=>{
  const entry={...example,id:"index",exactUrl:"2",title:"摄影机实测",summary:"团队逐项对比两台摄影机在同一布光条件下的实拍表现。"};
  assert.deepEqual(replaySelection([{...entry,indexOnly:true}],[]).pending,["index"]);
  assert.deepEqual(replaySelection([entry],[]).pending,[]);
});

test("a proposed merger retains a selected representative and counts only actual extra cards",()=>{
  const source={...example,id:"a",firstParty:true,title:"Sony FX3 Camera Kit 现已上市"};
  const article={...example,id:"b",title:"索尼发布 FX3 新套装",selected:true};
  const labels=[{id:"a",decision:"read",event:"fx3"},{id:"b",decision:"combine",event:"fx3"}];
  const solo = replaySelection([source,article],labels);
  assert.equal(solo.duplicateCards.baseline.extra,0);
  assert.equal(solo.duplicateCards.candidate.selected,1);
  const both=replaySelection([{...source,selected:true},article],labels);
  assert.equal(both.duplicateCards.baseline.extra,1);
  assert.equal(both.duplicateCards.candidate.extra,0);
  assert.equal(both.duplicateCards.candidate.selected,1);
});

test("a visible primary counts as a card even when excluded from binary scoring", () => {
  const main={...example,id:"a",firstParty:true,title:"Sony FX3 新套装发布",selected:true};
  const duplicate={...main,id:"b",firstParty:false};
  const repeated={id:"b",decision:"combine",event:"a",primaryId:"a"};
  for(const decision of ["normal","verify","uncertain",null]){
    const labels=decision ? [{id:"a",decision,event:"a"},repeated] : [repeated];
    const out=replaySelection([main,duplicate],labels);
    assert.equal(out.assessed,1);
    assert.deepEqual(out.duplicateCards.baseline,{selected:2,covered:2,extra:1,rate:0.5});
    assert.deepEqual(out.duplicateCards.candidate,{selected:1,covered:1,extra:0,rate:0});
  }
  assert.throws(()=>replaySelection([main,duplicate],[{...repeated,split:"holdout"}],"holdout"));
  assert.throws(()=>replaySelection([main,duplicate],[repeated,{id:"a",decision:"normal",event:"other"}]));
});

const example = {title:"拍摄案例", summary:"该片的幕后创作使用四台摄影机，结合了现场曝光测试和实景调色。", source:"媒体", publishedAt:"2026-11-25T00:00:00Z", selected:false, category:"gear"};
test("offline screening reports both kinds of error; provisional or split-contaminated data cannot validate a release",()=>{
  const rows = [{id:"a",...example},{id:"b",...example,title:"周末促销限时降价",selected:true},{id:"c",...example}];
  const labels = [{id:"a",decision:"read",event:"one"},{id:"b",decision:"brief",event:"two"},{id:"c",decision:"verify",event:"three"}];
  const out = replaySelection(rows,labels);
  assert.equal(out.assessed,2);
  assert.equal(out.baseline?.fn,1);
  assert.equal(out.baseline?.fp,1);
  assert.equal(out.excluded,1);
  assert.equal(out.candidate?.fp,0);
  assert.throws(()=>replaySelection(rows,[labels[0],labels[0]]));
  assert.throws(()=>replaySelection(rows,[{...labels[0],split:"development"},{...labels[1],event:"one",split:"holdout"}]));
  assert.throws(()=>replaySelection(rows,[{...labels[0],split:"development"},{...labels[1],event:" one ",split:"holdout"}]));
  assert.throws(()=>replaySelection(rows,[{...labels[0],event:" ",split:"holdout"}]));
  assert.equal(replaySelection(rows,[]).candidate,null);
});

test("version, edition, interview and mixed-roundup controls do not collapse into product releases",()=>{
  const fixtures = benchmarkCases();
  assert.ok(fixtures.length>=120);
  const out = replayRelations(fixtures);
  assert.equal(out.falseMerges.length,0);
  assert.equal(out.retrieved,out.positive);
  assert.ok(out.positive>=24);
  assert.ok(out.repeated>=24);
  assert.equal(out.queuePairs,out.positive);
  const one=fixtures[0]!;
  const incomplete=replayRelations([{...one,b:{...one.b,summary:null}}]);
  assert.equal(incomplete.queuePairs,0);
  assert.equal(incomplete.repeated,0);
});
