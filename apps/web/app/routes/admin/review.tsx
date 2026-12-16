import { useState } from "react";
import { Link } from "react-router";
import { isNewsIndexLink } from "@aihot/industry/news-index";
import { REVIEW_ACTION, REVIEW_REASON, REASONS, type ReviewAction, type ReviewRow, type ReviewQueue } from "@aihot/contracts/review";
import { adminGet } from "../../lib/admin.server";
import { useAdminAction } from "../../features/admin/action";
import { AdminPage, Button, Card, Empty, Input, Select } from "../../features/admin/ui";
import { bj } from "../../features/admin/format";
import type { Route } from "./+types/review";

export function loader({ request }: Route.LoaderArgs) {
  return adminGet<ReviewQueue>(request, "/api/admin/review");
}
export const meta: Route.MetaFunction = () => [{ title: "内容审核 · CineHOT" }];

function downloadReview(rows: ReviewRow[], ruleVersion: string, generatedAt: string) {
  const urlGroups = new Map(rows.map((item,index)=>[item.url,String(index)]));
  const snapshot = rows.map(({ id, title, summary, source, timeline, selected, category, firstParty, independent, composite, factId, url, originalAvailable }) =>
    ({ id, title, summary, source, timeline, selected, category, firstParty, independent, composite, factId,
      ...(url && !originalAvailable && isNewsIndexLink(url) ? { indexOnly: true } : {}),
      exactUrl: url ? urlGroups.get(url) : undefined }));
  const labels = rows.filter(r => r.decision).map(({id,decision,reason,primaryId}) => ({
    id, decision, reason, split:"provisional", event:primaryId ?? id, primaryId:primaryId ?? undefined,
  }));
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([JSON.stringify({ruleVersion,generatedAt,snapshot,labels})], { type:"application/json" }));
  link.download = "cinehot-review-" + generatedAt.slice(0,10) + ".json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

const actions = Object.keys(REVIEW_ACTION) as ReviewAction[];
function Evidence({ item }: { item: ReviewRow }) {
  return <div className="min-w-0">
    <div className="mb-1 text-xs text-ink-3">{item.source} · {bj(item.timeline)} · {item.originalAvailable ? "正文已保存" : "正文未核实"}</div>
    <h2 className="text-base leading-6 font-semibold break-words">{item.title}</h2>
    <p className="mt-2 text-sm leading-6 break-words text-ink-2">{item.summary || "摘要缺失，请先检查原文。"}</p>
    <div className="mt-2 flex gap-4 text-sm text-accent">
      {item.url && <a href={item.url} target="_blank" rel="noreferrer">对照原文 ↗</a>}
      <Link to={"/admin/content/" + encodeURIComponent(item.id)}>查看处理记录</Link>
    </div>
  </div>;
}

function Decision({ item, byId, blind }: { item: ReviewRow; byId: Map<string,ReviewRow>; blind: boolean }) {
  const {run,busy} = useAdminAction();
  const [decision,setDecision] = useState<ReviewAction | "">("");
  const [reason,setReason] = useState("");
  const [primary,setPrimary]=useState(blind ? "" : item.primaryId ?? (item.action==="combine" ? item.related?.id ?? "" : ""));
  const candidate = byId.get(primary);
  const related = decision==="combine" ? (candidate?.primaryId ? undefined : candidate) :
    blind ? undefined : byId.get(item.primaryId ?? item.related?.id ?? "");
  const save = () => run("POST", "/api/admin/review/"+encodeURIComponent(item.id), {
    version:item.version, decision, reason, ...(decision==="combine" ? {relatedId:related?.id,relatedVersion:related?.version} : {}),
  }, {success:"已保存审核标注。公开列表未变。"});
  return <Card>
    <div className="flex flex-wrap items-center gap-2 pb-3 text-xs text-ink-3">
      <span className="rounded-control bg-bg px-2 py-1 font-medium">{item.decision ? "已复核" : "待审核"}</span>
      {!blind && <><span>{item.selected ? "当前精选" : "普通动态"} · {item.score ?? "未评分"}</span>
        <span className="font-semibold text-accent">建议{REVIEW_ACTION[item.action]}</span></>}
    </div>
    <div className={related ? "grid gap-4 md:grid-cols-2" : ""}>
      <Evidence item={item}/>
      {related && <div className="rounded-control bg-bg p-3"><div className="mb-2 text-xs font-medium text-ink-3">关联稿对照</div><Evidence item={related}/></div>}
    </div>
    {!blind && <p className="mt-3 border-l-2 border-accent pl-3 text-sm text-ink-2">
      {item.related && item.related.id!==related?.id && <>系统对照稿《{item.related.title}》。 </>}
      {item.reasons.join("。")}
    </p>}
    {!blind && item.decision && item.reason && <p className="mt-3 text-sm font-medium">已标注 · {REVIEW_ACTION[item.decision]} · {REVIEW_REASON[item.reason]}</p>}
    {decision==="combine" && <div className="mt-3 min-w-0"><Select aria-label="指定主稿" value={related?.id ?? ""} onChange={e=>setPrimary(e.target.value)}>
      <option value="">选择同一事件的主稿</option>
      {[...byId.values()].filter(r=>r.id!==item.id && !r.primaryId).map(r=>
        <option key={r.id} value={r.id}>{r.source} · {r.title}</option>)}
    </Select></div>}
    <div className="mt-4 flex flex-col gap-2 sm:flex-row">
      <Select aria-label="审核决定" value={decision} onChange={e=>{setDecision(e.target.value as ReviewAction|"");setReason("");}}>
        <option value="">选择审核决定</option>{actions.map(k=><option key={k} value={k}>{REVIEW_ACTION[k]}</option>)}
      </Select>
      <Select aria-label="决定依据" value={reason} disabled={!decision} onChange={e=>setReason(e.target.value)}>
        <option value="">选择依据</option>{decision && REASONS[decision].map(k=><option key={k} value={k}>{REVIEW_REASON[k]}</option>)}
      </Select>
      <Button className="shrink-0" disabled={!decision || !reason || busy || (decision==="combine" && !related)} onClick={save}>保存标注</Button>
    </div>
  </Card>;
}

export default function EditorialQueue({loaderData:{rows, generatedAt, ruleVersion, limit}}: Route.ComponentProps) {
  const [view,setView] = useState("pending");
  const [query,setQuery]=useState("");
  const [blind,setBlind]=useState(false);
  const [size,setSize]=useState(12);
  const byId=new Map(rows.map(row=>[row.id,row]));
  const show:Record<string,(r:ReviewRow)=>boolean> = {
    pending:r=>!r.decision, done:r=>!!r.decision, all:()=>true, missed:r=>r.action==="read"&&!r.selected,
    risk:r=>r.selected && ["brief","verify","combine"].includes(r.action),
  };
  const shown=rows.filter(r=> (show[view]?.(r) ?? r.action===view) && (r.title+" "+r.source+" "+r.id).toLowerCase().includes(query.trim().toLowerCase()));
  const pending=rows.filter(r=>!r.decision).length;
  return <AdminPage title="内容审核" subtitle={"取最近 "+limit+" 篇可见动态。标注供离线校准，不改变线上精选、归组和文章可见性。"} actions={
    <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={blind} onChange={e=>{setBlind(e.target.checked);setView("pending");setSize(12)}}/>隐藏模型分数与建议</label>}>
    <div className="mb-4 flex flex-wrap items-center gap-4 text-sm">
      <strong>待审核 {pending}</strong><span>已标注 {rows.length-pending}</span>
      {!blind && <Button size="sm" disabled={!rows.length} onClick={()=>downloadReview(rows,ruleVersion,generatedAt)}>导出本批与标注</Button>}
      {!blind && <><span>精选需复核 {rows.filter(show.risk!).length}</span><span>建议补看 {rows.filter(show.missed!).length}</span></>}
      <span className="ml-auto text-xs text-ink-3">{ruleVersion} · {bj(generatedAt)}</span>
    </div>
    <div className="mb-4 flex flex-col gap-2 sm:flex-row">
      <Select aria-label="审核队列" value={view} onChange={e=>{setView(e.target.value);setSize(12)}}>
        <option value="pending">待审核</option><option value="done">已标注</option><option value="all">全部</option>
        {!blind && <><option value="risk">精选需复核</option><option value="missed">建议补看</option>
          {actions.map(a=><option key={a} value={a}>{REVIEW_ACTION[a]}</option>)}</>}
      </Select>
      <Input aria-label="搜索待审稿" placeholder="标题、信源或文章 ID" value={query} onChange={e=>{setQuery(e.target.value);setSize(12)}}/>
    </div>
    <div className="space-y-4">{shown.slice(0,size).map(r=><Decision key={r.version+String(blind)} item={r} byId={byId} blind={blind}/> )}</div>
    {!shown.length && <Empty>当前条件下没有稿件</Empty>}
    {shown.length>size && <div className="mt-4"><Button onClick={()=>setSize(n=>n+12)}>继续查看 · 还剩 {shown.length-size} 篇</Button></div>}
  </AdminPage>;
}
