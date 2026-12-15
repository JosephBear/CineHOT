import { useEffect, useState } from "react";
import { Link, redirect, useRevalidator, type LoaderFunctionArgs } from "react-router";
import { SITE } from "@aihot/site";
import { addDays } from "@aihot/contracts/time";
import { overviewDays, type AdminOverview, type OverviewCost, type OverviewStep, type SourcePerformance } from "@aihot/contracts/admin-overview";
import { adminGet } from "../../lib/admin.server";
import { ago, bj, num, pct } from "../../features/admin/format";
import { AdminPage, Badge, Button, Card, DataTable, Empty, Input, Select } from "../../features/admin/ui";

export async function loader({ request }: LoaderFunctionArgs) {
  const days = overviewDays(new URL(request.url).searchParams.get("days"));
  const result = await adminGet<AdminOverview | { enabled: false }>(request, "/api/admin/overview?days=" + days);
  if (!result.enabled) throw redirect("/admin/sources");
  return result;
}

export const meta = () => [{ title: `运营总览 · ${SITE.name} 后台` }, { name: "robots", content: "noindex, nofollow" }];
export const headers = () => ({ "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex, nofollow" });

const link = "text-accent hover:underline";
const note = "text-[12.5px] leading-relaxed text-ink-3";
const states = {
  low: ["容量预警","warn"], ok: ["正常","ok"], off: ["开关关闭","muted"], idle: ["尚未运行","muted"], unknown: ["数据不足","muted"],
  quiet: ["暂无新稿","info"], failed: ["任务失败","bad"], stale: ["数据过期","warn"], waiting: ["待处理","warn"], budget: ["等待额度","warn"],
} as const;
const windows = [[1,"24 小时"],[7,"7 天"],[30,"30 天"]] as const;
const costText = (n: number | null) => n === null ? "—" : n.toLocaleString("zh-CN", { maximumFractionDigits: 10 });
function bytes(n?: number | null) {
  if (n == null) return "未采样";
  const power = Math.min(4, Math.floor(Math.log(Math.max(1,n))/Math.log(1024)));
  return num(n/1024**power, power ? 1 : 0) + " " + ["B","KiB","MiB","GiB","TiB"][power];
}

function Stage({ step, checked, days }: { step: OverviewStep; checked: number; days: number }) {
  const [status, tone] = states[step.state];
  const statusText = step.key === "disk" && step.state === "ok" ? "已采样" : step.key === "mail" && step.state === "idle" ? "尚未投递" : status;
  const label = step.key === "budget" || step.key === "disk" ? "采样" : step.key === "backup" ? "上传" : "成功";
  const next = { collect: "计划抓取", ingest: "下次抓取", score: "复查或重试", group: "下次巡检", publish: "随处理完成",
    daily: "下次计划", budget: "滚动计算", disk: "下次采样", backup: "下次备份", mail: "业务巡检" }[step.key];
  return (
    <Link to={step.href.startsWith("#") ? `?days=${days}${step.href}` : step.href} className="block rounded-panel bg-surface px-4 py-3.5 ring-1 ring-line transition-colors hover:ring-accent">
      <div className="flex items-center justify-between gap-1">
        <h2 className="text-[14px] font-semibold text-ink">{step.title}</h2>
        <Badge tone={tone}>{statusText}</Badge>
      </div>
      <div className="num mt-3 text-[18px] font-semibold tracking-tight text-ink">
        {step.lastSuccessAt ? ago(step.lastSuccessAt,checked) : "—"}
      </div>
      <div className="num mb-2 text-[12px] text-ink-3">{label}　{bj(step.lastSuccessAt)}</div>
      <div className="text-[12.5px] text-ink-2">{step.hint}</div>
      <div className="mt-2 flex items-end justify-between gap-1 text-[11.5px] text-ink-3">
        <div>{step.since && <div className="text-amber">异常始于 {bj(step.since)} · {ago(step.since,checked)}</div>}
          {step.nextAt ? `${next} ${bj(step.nextAt)}` : step.state === "off" ? "未安排" : ["budget","publish"].includes(step.key) ? next : "下次时间未知"}
        </div>
        <span className="text-accent" aria-hidden>↗</span>
      </div>
    </Link>
  );
}

function Evidence({ r }: { r: AdminOverview }) {
  const { worker, queue, queuedJobs, issues, dailyHistory: history } = r;
  return (
    <div className="mt-4 grid gap-4 md:grid-cols-2">
      <Card title="积压与待核对" right={<Link to="/admin/runs" className={link}>运行记录</Link>}>
        <div className="space-y-2 text-[13px] text-ink-2">
          <p>worker　{worker?.at ? `${worker.alive ? "心跳正常" : "心跳过期"} · ${bj(worker.at)} · ${worker.release ?? "版本未知"}` : "未收到心跳"}</p>
          <p>待处理 {num(queue?.pending)} 篇 · 等待额度 {num(queue?.budgetWaiting)} 篇 · 终态失败 {num(queue?.failed)} 篇</p>
          {queue?.oldestId && <p>最早入库　<Link to={"/admin/content/"+queue.oldestId} className={link}>{bj(queue.oldestAt,true)}　查看文章</Link></p>}
          <p>排队及重试 {num(queuedJobs?.count)} 项 {queuedJobs?.oldestAt && `· 最早 ${bj(queuedJobs.oldestAt)}`}</p>
          <p>待确认回执 {num(issues?.count)} 笔 {issues?.oldestAt && `· 最早 ${bj(issues.oldestAt)}`}</p>
          <p className={note}>评分只认当前版本的 worker 启动后收到的真实评分。校园缓存和连通性须从校内另行核实。</p>
        </div>
      </Card>
      <Card title="日报完整度" right={<Link className={link} to="/daily">查看日报</Link>}>
        {history ? <div className="space-y-2 text-[13px] text-ink-2">
          <div className="flex items-center gap-3"><strong className="num text-[20px]">{history.published} / {history.expected} 期</strong>
            <Badge tone={history.dueMissing ? "warn" : "ok"}>{history.dueMissing ? "当期缺失" : "当期已出"}</Badge>
          </div>
          <p>{history.start} 至 {history.due} · 完成度 {pct(history.published/history.expected)}</p>
          <div className="flex gap-px" aria-hidden>{Array.from({ length: history.expected }, (_,i)=>{
            const day = addDays(history.start,i);
            const gap = history.missing.includes(day) || (day===history.due && history.dueMissing);
            return <span key={day} className={`h-4 flex-1 rounded-mark ${gap ? "bg-amber" : "bg-ok/65"}`} title={day} />;
          })}</div>
          <p>历史缺期　{history.missing.join("、") || "无"}</p>
          <p className={note}>统计最近 60 个应出刊日，从首期算起。历史补写失败可在<Link className={link} to="/admin/runs">运行记录</Link>中核对。</p>
        </div> : <Empty>尚无足够的日报记录</Empty>}
      </Card>
    </div>
  );
}

function Performance({ rows }: { rows: SourcePerformance[] | null }) {
  const [search,setSearch] = useState("");
  const [filter,setFilter] = useState("all");
  const shown = rows?.filter(r => (r.name+" "+r.id).toLowerCase().includes(search.trim().toLowerCase()) &&
    (filter==="all" || (filter==="disabled" ? !r.enabled : r.enabled &&
      (filter==="failed" ? r.failed || r.detailFailures || r.bodyFailures || r.health==="failing"
        : filter==="empty" ? r.emptyReads>0 : !r.added))));
  const rate = (n: number, failed: number) => n ? pct((n-failed)/n) : "暂无样本";
  return <section id="sources" className="scroll-mt-28 space-y-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="font-semibold text-ink">信源绩效　<span className={note}>{num(shown?.length)} 个来源</span></h2>
      <div className="flex max-w-full flex-wrap gap-2 sm:[&>*]:w-auto">
        <Input aria-label="搜索信源" placeholder="信源名称或 ID" value={search} onChange={e=>setSearch(e.target.value)} />
        <Select aria-label="信源状态" value={filter} onChange={e=>setFilter(e.target.value)}>
          <option value="all">全部信源</option><option value="failed">有失败</option><option value="empty">返回过空列表</option><option value="quiet">无新增</option><option value="disabled">已停用</option>
        </Select>
      </div>
    </div>
    <Card pad={false} scrollable>
      {!shown ? <Empty>信源指标暂不可用</Empty> : <DataTable rows={shown} rowKey={r=>r.id} empty="没有符合条件的信源" columns={[
        {key:"source",label:"信源",className:"min-w-44",render:r=><><Link className={link} to={"/admin/sources/"+encodeURIComponent(r.id)}>{r.name}</Link>
          <div className={note}>{r.enabled ? r.mode==="editorial" ? "编辑内容" : r.mode==="hot_signal" ? "热度信号" : "隔离" : "停用"} · {r.intervalMinutes} 分钟</div></>},
        {key:"last",label:"最新成功 / 抓取",className:"whitespace-nowrap",render:r=><>{bj(r.lastOkAt)}<div className={note}>{bj(r.lastFetchAt)}</div></>},
        {key:"runs",label:"失败 / 抓取",align:"right",render:r=><span className={r.failed ? "text-hot" : ""}>{r.failed} / {r.runs}</span>},
        {key:"rate",label:"成功率",className:"whitespace-nowrap",align:"right",render:r=>rate(r.runs,r.failed)},
        {key:"empty",label:"空列表 / 未变化",className:"whitespace-nowrap",align:"right",render:r=><><span className={r.emptyReads ? "text-hot" : ""}>{num(r.emptyReads)}</span> / {num(r.unchangedReads)}</>},
        {key:"prior",label:"上期成功率",className:"whitespace-nowrap",align:"right",render:r=>rate(r.previousRuns,r.previousFailed)},
        {key:"detail",label:"详情失败",align:"right",render:r=>num(r.detailFailures)},
        {key:"discoveries",label:"渠道发现",align:"right",render:r=>num(r.discoveries)},
        {key:"added",label:"来源新增",align:"right",render:r=>num(r.added)},
        {key:"body",label:"正文未确认",align:"right",render:r=>r.bodyExample ? <Link className={link} to={"/admin/content/"+r.bodyExample}>{r.bodyFailures}</Link> : r.bodyFailures},
        {key:"scored",label:"评分完成",align:"right",render:r=>num(r.scored)},
        {key:"listed",label:"公开",align:"right",render:r=>num(r.listed)},
        {key:"selected",label:"精选",align:"right",render:r=>num(r.selected)},
        {key:"selectionRate",label:"精选率",className:"whitespace-nowrap",align:"right",render:r=>r.selectionRate===null ? "暂无样本" : <span title={`已评分且精选 ${r.selectedScored} / 已评分 ${r.scored}`}>{pct(r.selectionRate)}</span>},
      ]}/>}
    </Card>
    <p className={note}>抓取成功率排除跳过和预算暂停，上期为紧邻的等长窗口。空列表指成功读取后解析出 0 条候选，未变化指上游返回 304。有候选但均为旧稿时也可能无新增。渠道发现按信源和文章去重，其余结果按文章所属来源统计。精选率只在同批新增且当前修订已完成模型评分的文章中计算。</p>
  </section>;
}

function Costs({ r }: { r: AdminOverview }) {
  const [purpose,setPurpose] = useState("all");
  const [owner,setOwner] = useState("all");
  const [service,setService] = useState("all");
  const rows = r.costs?.filter(c => (purpose==="all" || c.evaluation===(purpose==="eval")) &&
    (owner==="all" || (owner==="shared" ? !c.sourceId : c.sourceId===owner)) && (service==="all" || c.service===service));
  const names = new Map(r.sources?.map(s=>[s.id,s.name]));
  const fields = ["actual","estimated","unknown","missingPrice","attempts","retries"] as const;
  const totals = new Map<string, Pick<OverviewCost,typeof fields[number]>>();
  for (const row of rows ?? []) {
    const key = row.currency || "币种未知";
    const sum = totals.get(key) ?? { actual:null, estimated:null, unknown:0, missingPrice:0, attempts:0, retries:0 };
    for (const f of fields) if (row[f]!==null) sum[f]=(sum[f] ?? 0)+row[f];
    totals.set(key,sum);
  }
  return <section id="costs" className="scroll-mt-28 space-y-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="font-semibold text-ink">费用归因</h2>
      <div className="flex max-w-full flex-wrap gap-2 sm:[&>*]:w-auto">
        <Select aria-label="用途" value={purpose} onChange={e=>setPurpose(e.target.value)}>
          <option value="all">全部用途</option><option value="live">日常运行</option><option value="eval">评测</option>
        </Select>
        <Select aria-label="服务" value={service} onChange={e=>setService(e.target.value)}>
          <option value="all">全部服务</option>
          {[...new Set(r.costs?.map(c=>c.service))].map(s=><option key={s} value={s}>{s}</option>)}
        </Select>
        <Select aria-label="费用归属" value={owner} onChange={e=>setOwner(e.target.value)}>
          <option value="all">全部归属</option><option value="shared">公共费用</option>
          {[...new Set(r.costs?.map(c=>c.sourceId))].map(id=>id && <option key={id} value={id}>{names.get(id) ?? id}</option>)}
        </Select>
      </div>
    </div>
    {[...totals].map(([currency,t])=><div key={currency} className="num flex flex-wrap gap-x-5 gap-y-1 text-[13px] text-ink-2">
      <strong>{currency}</strong><span>回传金额 {costText(t.actual)}</span><span>估算金额 {costText(t.estimated)}</span>
      <span>无法估算 {num(t.unknown)} 次{t.unknown > 0 && `（缺单价 ${num(t.missingPrice)}，用量或金额信息不足 ${num(t.unknown-t.missingPrice)}）`}</span>
      <span>尝试 {num(t.attempts)} 次，含重试 {num(t.retries)} 次</span>
    </div>)}
    <Card scrollable pad={false}>
      {rows ? <DataTable rows={rows} rowKey={c=>JSON.stringify([c.service,c.model,c.purpose,c.evaluation,c.sourceId,c.currency])} empty="没有符合条件的请求尝试" columns={[
        {key:"use",label:"用途",className:"whitespace-nowrap",render:c=>c.evaluation ? "评测" : "日常"},
        {key:"model",label:"服务 / 模型",render:c=><>{c.service}<div className={note}>{c.model || "—"}</div></>},
        {key:"step",label:"步骤",render:c=><>{c.step}{c.step!==c.purpose && <div className={note}>{c.purpose}</div>}</>},
        {key:"source",label:"归属",render:c=>c.sourceId ? <Link to={"/admin/sources/"+encodeURIComponent(c.sourceId)} className={link}>{names.get(c.sourceId) ?? c.sourceId}</Link> : "公共费用"},
        {key:"attempt",label:"尝试 / 含重试",align:"right",render:c=>`${c.attempts} / ${c.retries}`},
        {key:"currency",label:"币种",render:c=>c.currency || "—"},
        {key:"paid",label:"已回传",align:"right",render:c=>costText(c.actual)},
        {key:"estimated",label:"估算",align:"right",render:c=>costText(c.estimated)},
        {key:"unknown",label:"无法估算",align:"right",render:c=>num(c.unknown)},
        {key:"missingPrice",label:"其中缺单价",align:"right",render:c=>num(c.missingPrice)},
      ]}/> : <Empty>费用暂不可用</Empty>}
    </Card>
    <p className={note}>仅计实际发送尝试，复用回执不重复计费。批量向量请求计入公共费用。优先采用回传金额，缺失时用已有估算或当前单价。缺单价时请核对服务和模型对应的价格。金额按币种分列，最终费用以服务商账单为准。</p>
    <div id="budget" className="scroll-mt-28">
      <Card title="实时请求预算" right={<Link to="/admin/settings" className={link}>预算设置</Link>} pad={false} scrollable>
        {r.budgets ? <DataTable rows={r.budgets} rowKey={b=>b.service} dense columns={[
          {key:"service",label:"服务",render:b=>b.service},
          {key:"minute",label:"分钟",align:"right",render:b=><Usage used={b.minute} limit={b.perMinute}/>},
          {key:"hour",label:"小时",align:"right",render:b=><Usage used={b.hour} limit={b.perHour}/>},
          {key:"day",label:"滚动 24 小时",align:"right",render:b=><Usage used={b.day} limit={b.perDay}/>},
          {key:"reset",label:"日限额上次重置",align:"right",render:b=>bj(b.resetAt,true)},
        ]}/> : <Empty>预算统计暂不可用</Empty>}
      </Card>
    </div>
  </section>;
}

function Usage({used,limit}: {used:number;limit:number}) {
  return <span className={used>=limit ? "font-medium text-hot" : ""}>{num(used)} / {num(limit)}{!limit ? " · 暂停" : used>=limit ? " · 已用尽" : ""}</span>;
}

function Storage({ r }: { r: AdminOverview }) {
  const { storage:s, backup, mail } = r;
  return <section id="storage" className="scroll-mt-28 space-y-3">
    <h2 className="font-semibold text-ink">存储与备份</h2>
    <div className="grid gap-4 md:grid-cols-2">
      <Card title="数据卷" right={<span>采样 {bj(s?.sampledAt)}</span>}>
        {!s?.disks.length && <p className={note}>没有可用的文件系统容量样本。</p>}
        {s?.disks.map((d,i)=><div key={d.id} className="mb-4">
          <div className="flex flex-wrap justify-between gap-2 text-[13px]"><strong>文件系统 {i+1} · 可用 {pct(d.freeBytes/d.totalBytes)}</strong><span>{bytes(d.freeBytes)} / {bytes(d.totalBytes)}</span></div>
          <div className="my-2 h-2 overflow-hidden rounded-full bg-bg-sunk"><div className="h-full bg-accent" style={{width:pct(1-d.freeBytes/d.totalBytes)}} /></div>
          <p className={note}>{d.daysLeft===null ? "近七天样本不足或净增长不为正，不预测剩余天数。" : `按近七天净增长估计，还可用 ${num(d.daysLeft,1)} 天。`}</p>
        </div>)}
        <p className="text-[13px]">卷内文件 {bytes(s?.data?.bytes)} · 其中备份目录 {bytes(s?.data?.backupBytes)}</p>
        <p className={note}>只显示 worker 可见的文件系统。宿主机和其他卷的容量未核实。</p>
      </Card>
      <Card title="数据库" right={<strong>{bytes(s?.database?.bytes)}</strong>}>
        {s?.database ? <dl className="space-y-1 text-[13px] text-ink-2">{s.database.tables.map(t=>
          <div key={t.name} className="flex justify-between gap-3"><dt className="break-all">{t.name}</dt><dd className="num shrink-0">{bytes(t.bytes)}</dd></div>)}</dl>
        : <Empty>等待数据库容量样本</Empty>}
      </Card>
      <Card title="清理预览" right={<Badge>只读</Badge>}>
        {s?.data?.caches.map(c=><div key={c.kind} className="mb-3 text-[13px]">
          <strong>{c.kind==="imgcache" ? "图片缓存" : "分享图缓存"}</strong>　{num(c.files)} 个 · {bytes(c.bytes)}
          <p className={note}>超过 30 天 {num(c.expired)} 个，预计可释放 {bytes(c.reclaimable)}</p>
        </div>) ?? <Empty>等待缓存采样</Empty>}
        <p className={note}>只预览可再生缓存。原文、报告、回执、审计和备份均不在范围内。</p>
      </Card>
      <Card title="备份核对" right={<Link className={link} to="/admin/runs">任务记录</Link>}>
        <div className="space-y-2 text-[13px]">
          <p>本地生成　{backup?.localAt ? bj(backup.localAt,true) : "未核实"}</p>
          <p>异地上传　{backup?.uploadedAt ? bj(backup.uploadedAt,true) : "未核实"}</p>
          <p>恢复演练　未接入验证记录</p>
          <p className={note}>最新有效清单大小 {backup?.verifiedBytes != null ? bytes(backup.verifiedBytes) : "未知"}。目录占用包括历史文件，不能证明备份可以恢复。</p>
        </div>
      </Card>
    </div>
    <div id="mail" className="scroll-mt-28">
      <Card title="告警邮件" right={<Link className={link} to="/admin/alerts">投递记录</Link>}>
        {mail ? <div className="flex flex-wrap gap-x-5 gap-y-2 text-[13px]">
          <span>{!mail.enabled ? "开关关闭" : !mail.configured ? "配置不完整" : "已启用"}</span>
          <span>上次尝试 {bj(mail.lastAttemptAt)}</span><span>上次中继受理 {bj(mail.lastSentAt)}</span>
          <span>排队 {mail.pending}</span><span>失败 {mail.failed}</span><span>待核实 {mail.unknown}</span>
          {mail.mutedUntil && <span>静默至 {bj(mail.mutedUntil)}</span>}
        </div> : <Empty>投递状态暂不可用</Empty>}
      </Card>
    </div>
  </section>;
}

export default function AdminIndex({ loaderData: r }: { loaderData: AdminOverview }) {
  const refresh = useRevalidator();
  useEffect(() => {
    const timer = setInterval(() => {
      if (document.visibilityState==="visible" && refresh.state==="idle") void refresh.revalidate();
    }, 300_000);
    return () => clearInterval(timer);
  }, [refresh]);
  return (
    <AdminPage title="运营总览" subtitle={`主站 · ${r.timezone} · 数据截至 ${bj(r.through,true)} · 可见时每 5 分钟刷新`}
      actions={<Button type="button" disabled={refresh.state!=="idle"} onClick={()=>void refresh.revalidate()}>{refresh.state==="idle" ? "刷新数据" : "刷新中…"}</Button>}>
      <nav aria-label="总览分区" className="mb-4 flex flex-wrap gap-x-5 gap-y-2 text-[13px]">
        <a className={link} href="#sources">信源绩效</a><a className={link} href="#costs">费用归因</a><a className={link} href="#budget">预算</a>
        <a className={link} href="#storage">存储与备份</a><a className={link} href="#mail">告警邮件</a>
      </nav>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
        {r.steps.map(s=><Stage key={s.key} step={s} days={r.days} checked={Date.parse(r.through)} />)}
      </div>
      <Evidence r={r} />
      <div className="mt-7 space-y-7">
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-5">
          <span className={note}>信源与费用　{bj(r.from)} 至 {bj(r.through)}</span>
          <div className="flex gap-1 rounded-control bg-bg-sunk p-1">
            {windows.map(([days,label])=><Link key={days} preventScrollReset to={`/admin?days=${days}`}
              aria-current={days===r.days ? "page" : undefined}
              className={`rounded-control px-3 py-1 text-[13px] ${days===r.days ? "bg-surface text-ink shadow-sm" : "text-ink-3 hover:text-ink"}`}>{label}</Link>)}
          </div>
        </div>
        <Performance rows={r.sources}/>
        <Costs key={r.days} r={r}/>
        <Storage r={r}/>
      </div>
    </AdminPage>
  );
}
