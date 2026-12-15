import { useState } from "react";
import type { AlertHistory } from "@aihot/contracts/review";
import { AdminPage, Button, Card, Empty, Select } from "../../features/admin/ui";
import { useAdminAction } from "../../features/admin/action";
import { bj } from "../../features/admin/format";
import { adminGet } from "../../lib/admin.server";
import type { Route } from "./+types/alerts";

export function loader({ request }: Route.LoaderArgs) {
  return adminGet<AlertHistory>(request, "/api/admin/alerts/mail");
}
export const meta: Route.MetaFunction = () => [{ title: "告警投递 · CineHOT" }];

const statusLabels: Record<string,string> = {pending:"待投递",sending:"发送中",sent:"中继已受理",failed:"失败",unknown:"结果未知",cancelled:"已取消"};
const kinds: Record<string,string> = {open:"首次",escalation:"升级",reminder:"提醒",recovery:"恢复"};

export default function Alerts({ loaderData:{status,rows} }: Route.ComponentProps) {
  const {run,busy} = useAdminAction();
  const [minutes,setMinutes] = useState(30);
  const [reason,setReason] = useState("upgrade");
  const configure = (cancel: boolean) => run("POST", "/api/admin/alerts/maintenance",
    {until:cancel ? null : new Date(Date.now()+minutes*60000).toISOString(), reason:cancel ? "cancel" : reason},
    {success:cancel ? "已取消静默" : "已设置限时静默"});
  function reconcile(id:string,result:"sent"|"failed") {
    const info = result==="sent" ? "已被中继受理" : "未被中继受理，记录为失败且不再重试";
    if (window.confirm("请先核对邮件中继的记录。确认本次投递"+info+"？")) {
      void run("POST","/api/admin/alerts/reconcile",{id,result,reason:"provider_checked"},{success:"已保存核对结果"});
    }
  }
  return <AdminPage title="告警投递" subtitle="查看站内邮件告警与投递状态。独立站外探测另行运行，维护期间仍会检查公开入口。">
    <div className="mb-5 grid gap-4 lg:grid-cols-2">
      <Card title="邮件中继">
        <p className="mb-2 text-lg font-medium">{!status.enabled ? "外发已关闭" : !status.configured ? "配置未完整" : "外发已启用"}</p>
        <p className="text-sm text-ink-2">待处理 {status.pending}　当前失败 {status.failed}　历史失败 {status.historicalFailed}　未知 {status.unknown}</p>
        <p className="mt-3 text-sm text-ink-3">最近一次中继受理　{status.lastSentAt ? bj(status.lastSentAt,true) : "暂无记录"}</p>
      </Card>
      <Card title="维护静默">
        {status.mutedUntil ? <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-sm">静默至 {bj(status.mutedUntil,true)}</span>
          <Button disabled={busy} onClick={()=>configure(true)}>提前结束</Button>
        </div> : <div className="flex flex-wrap items-center gap-2">
          <Select aria-label="静默原因" value={reason} onChange={e=>setReason(e.target.value)}>
            <option value="upgrade">版本升级</option><option value="backup">备份</option><option value="repair">故障维修</option>
          </Select>
          <Select aria-label="静默时长" value={minutes} onChange={e=>setMinutes(Number(e.target.value))}>
            {[15,30,60,120].map(n=><option key={n} value={n}>{n} 分钟</option>)}
          </Select>
          <Button disabled={busy} onClick={()=>configure(false)}>限时静默</Button>
        </div>}
      </Card>
    </div>
    <Card title="最近 20 次投递">
      {!rows.length && <Empty>暂无投递记录</Empty>}
      {rows.map(row=><div key={row.id} className="flex flex-wrap items-center gap-3 border-b border-line py-3 text-sm last:border-0">
        <span className="text-xs text-ink-3">{bj(row.attemptedAt ?? row.firstAt,true)}</span>
        <span className="min-w-0 flex-1 break-words">{row.issue} · {kinds[row.kind] ?? row.kind}</span>
        <span>{statusLabels[row.status] ?? row.status} · {row.attempts} 次</span>
        {row.status==="unknown" && <div className="flex w-full flex-wrap items-center gap-2">
          <code className="text-xs break-all">{row.id}</code>
          <Button size="sm" disabled={busy} onClick={()=>reconcile(row.id,"sent")}>核实已受理</Button>
          <Button size="sm" disabled={busy} onClick={()=>reconcile(row.id,"failed")}>核实未受理</Button>
        </div>}
      </div>)}
    </Card>
  </AdminPage>;
}
