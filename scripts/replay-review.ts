// Pure offline comparison against a frozen public snapshot. No calls to models, sources or database.
import { readFileSync } from "node:fs";
import { z } from "zod";
import { compareReports, evaluateQueue, REVIEW_VERSION, type EditorialItem } from "@aihot/industry/review";
import { lexicalSimilarity, reportText } from "@aihot/backend/events/relate";
import { LEXICAL_MIN, RECALL_DAYS } from "@aihot/backend/events/recall";
import { binaryMetrics } from "./eval-tools.ts";
import { parseRelationGoldJsonl, type RelationGoldRow } from "./eval-relations-core.ts";

const date = z.string().refine(t=>Number.isFinite(Date.parse(t)));
const record = z.object({
  id: z.string().trim().min(1), title:z.string().min(1), summary:z.string().nullable(), category:z.string().nullable(),
  source:z.union([z.string(),z.object({name:z.string()}).transform(s=>s.name)]), firstParty:z.boolean().default(false),
  selected:z.boolean(), publishedAt:date.nullish(),discoveredAt:date.nullish(),timeline:date.optional(),
  independent:z.boolean().optional(), composite:z.boolean().optional(),factId:z.string().nullish(),exactUrl:z.string().optional(),
  indexOnly:z.boolean().optional(), originalAvailable:z.boolean().optional(),
}).transform(x=>({...x,timeline:date.parse(x.timeline??x.discoveredAt??x.publishedAt)}));
const annotation=z.object({
  id:z.string().trim().min(1), event:z.string().trim().min(1).optional(), primaryId:z.string().trim().min(1).optional(),
  decision:z.enum(["read","brief","verify","combine","normal","uncertain"]),
  split:z.enum(["development","holdout","provisional"]).default("provisional"),
});

export function replaySelection(raw: unknown, labels: unknown, split: "development"|"holdout"|"provisional"="provisional") {
  const records=z.array(record).max(5000).parse(raw);
  const annotations=z.array(annotation).parse(labels);
  const articles=new Map(records.map(x=>[x.id,x]));
  if(articles.size!==records.length) throw Error("duplicate article id");
  const byId=new Map(annotations.map(x=>[x.id,x]));
  if(byId.size!==annotations.length) throw Error("duplicate decision");
  const events=new Map<string,string>();
  const primaryEvents=new Map<string,string>();
  for(const label of annotations){
    if(!articles.has(label.id)) throw Error("decision outside snapshot");
    if(label.split!=="provisional" && !label.event)throw Error("split requires event id");
    if(label.primaryId){
      const primary=byId.get(label.primaryId);
      if(label.decision!=="combine" || label.id===label.primaryId || !articles.has(label.primaryId) || primary?.decision==="combine"
          || (!primary && label.split!=="provisional"))
        throw Error("invalid primary report");
      const event=label.event ?? label.primaryId;
      if((primary && (primary.split!==label.split || (primary.event && primary.event!==event))) ||
          (primaryEvents.has(label.primaryId) && primaryEvents.get(label.primaryId)!==event))
        throw Error("inconsistent primary report event");
      primaryEvents.set(label.primaryId,event);
    }
    if(!label.event)continue;
    if(events.has(label.event) && events.get(label.event)!==label.split)throw Error("event crosses splits");
    events.set(label.event,label.split);
  }
  const chosen=records.filter(x=>split==="provisional" ? (!byId.has(x.id)||byId.get(x.id)?.split===split) : byId.get(x.id)?.split===split);
  const results=evaluateQueue(chosen).map(s=>{
    const before=articles.get(s.id)!.selected;
    // Do not treat a request for verification as a negative. Keep the baseline for undecided entries.
    const after=s.action==="read" || ((s.action==="verify"||s.action==="normal") && before);
    const decision=byId.get(s.id)?.decision;
    const gold=decision==="read" ? true : decision==="brief"||decision==="combine" ? false : null;
    return {...s,before,after,gold};
  });
  const judged = results.filter(x=>x.gold!==null);
  const measure=(side:"before"|"after")=>judged.length ? binaryMetrics(judged.map(x=>({gold:x.gold!,predicted:x[side]}))) : null;
  function redundant(side:"before"|"after"){
    // Coverage depends on visible event members, even when their binary label is undecided.
    const selected=results.filter(x=>x[side]);
    // Only explicit repeated reports with another visible card in their annotated event are redundant.
    const groups=new Map<string,{total:number;repeats:number}>();
    for(const row of selected) {
      const label=byId.get(row.id);
      const event=label?.event ?? label?.primaryId ?? primaryEvents.get(row.id);
      if(!event)continue;
      const group=groups.get(event) ?? {total:0,repeats:0};
      group.total++;
      if(label?.decision==="combine")group.repeats++;
      groups.set(event,group);
    }
    const covered=[...groups.values()].reduce((n,g)=>n+g.total,0);
    const extra=[...groups.values()].reduce((n,g)=>n+Math.min(g.total-1,g.repeats),0);
    return {selected:selected.length,covered,extra,rate:covered?extra/covered:null};
  }
  return {ruleVersion:REVIEW_VERSION, split, count:chosen.length,assessed:judged.length,excluded:chosen.length-judged.length,
    baseline:measure("before"),candidate:measure("after"),duplicateCards:{baseline:redundant("before"),candidate:redundant("after")},
    changed:results.filter(x=>x.before!==x.after), conflicts:judged.filter(x=>x.after!==x.gold),
    pending:results.filter(x=>x.action==="verify").map(x=>x.id),extraModelCalls:0};
}

// Controlled fixtures exercise the same announcement under several editorial angles.
// They test invariants, not real-world accuracy. Keep independent labelled pairs separate.
export function benchmarkCases(): RelationGoldRow[] {
  const models = ["FX3","FX30","FX6","FX9","A7S","Z9","Z8","R5","C70","C80","C300","C400","XH2","GH6","GH7","S5","S9","B12","M50","K3","D850","D750","X100V","X100VI","Z50","X30","X20","X90","H8","H6"];
  return models.flatMap((model,i)=>{
    const a={title:model+" 发布新套装",summary:"公告列出了相机套装内配件清单、上市地区及发售时间。",source:"厂商",publishedAt:"2026-12-01T00:00:00Z",firstParty:true,frame:null};
    const pair=(title:string,relation:RelationGoldRow["gold"]["relation"]):RelationGoldRow=>({
      caseId:model+"-"+relation, a,b:{...a,title,source:"媒体",firstParty:false,summary:"媒体报道这组器材的交付范围与定价，并记录相关背景。"},gold:{relation},
    });
    return [
      pair(model+" Camera Kit 现已上市","SAME_OCCURRENCE"), pair(model+" 套装实测与幕后采访","SAME_STORY"),
      pair(models[(i+1)%models.length]+" 套装发布","UNRELATED"), pair("本周新闻汇总 "+model+" 套装与其他器材","ROUNDUP"),
    ];
  });
}
export function replayRelations(pairs:RelationGoldRow[]) {
  const rows=pairs.map(p=>{
    const asItem=(input:RelationGoldRow["a"]):EditorialItem=>({...input,timeline:input.publishedAt??"",id:input.title,category:null,selected:true});
    const sim=lexicalSimilarity(reportText(p.a.title,p.a.summary),reportText(p.b.title,p.b.summary));
    const within = !p.a.publishedAt || !p.b.publishedAt || Math.abs(Date.parse(p.a.publishedAt)-Date.parse(p.b.publishedAt))<=RECALL_DAYS*86400000;
    const a={...asItem(p.a),id:"a"},b={...asItem(p.b),id:"b"};
    const kind=compareReports(a,b).kind;
    const queue=evaluateQueue([a,b]);
    const paired=queue.some(item=>!!item.related);
    const lexical=within && sim>=LEXICAL_MIN;
    return {id:p.caseId,gold:p.gold.relation,lexical,retrieved:lexical || paired,paired,repeat:queue.some(x=>x.action==="combine"),kind};
  });
  const positive=rows.filter(x=>x.gold==="SAME_OCCURRENCE");
  return {count:rows.length,positive:positive.length,lexical:positive.filter(x=>x.lexical).length,retrieved:positive.filter(x=>x.retrieved).length,
    queuePairs:positive.filter(x=>x.paired).length,repeated:positive.filter(x=>x.repeat).length,falseMerges:rows.filter(x=>x.repeat && x.gold!=="SAME_OCCURRENCE"),
    missed:positive.filter(x=>!x.repeat)};
}

if(import.meta.main) {
  const [snapshot,labels,split,relations]=process.argv.slice(2);
  if(!snapshot)throw Error("Usage: node scripts/replay-review.ts snapshot.json [labels.json] [provisional|development|holdout] [pairs.jsonl]");
  const json=(file:string):unknown=>JSON.parse(readFileSync(file,"utf8"));
  const input=json(snapshot);
  const batch=Array.isArray(input) ? {snapshot:input,labels:[]} : z.object({snapshot:z.array(z.unknown()),labels:z.array(z.unknown())}).parse(input);
  const output=replaySelection(batch.snapshot,labels?json(labels):batch.labels,z.enum(["provisional","development","holdout"]).default("provisional").parse(split));
  const pairs=parseRelationGoldJsonl(readFileSync(relations??"industry/relation-gold.cinehot.jsonl","utf8"));
  console.log(JSON.stringify({...output,industryPairs:replayRelations(pairs),synthetic:replayRelations(benchmarkCases())},null,2));
}
