import { useState } from "react";
import { Link, useNavigate } from "react-router";
import { SITE } from "@aihot/site";
import {
  EDUCATION_DIRECTIONS, GUIDE_STEPS, type EducationAdmin, type GuideDraft, type GuideEditor,
} from "@aihot/contracts/education";
import type { PoolResponse } from "@aihot/contracts/site";
import type { Route } from "./+types/education";
import { useAdminAction } from "../../features/admin/action";
import { bj } from "../../features/admin/format";
import { toast } from "../../features/admin/toast";
import { AdminPage, Badge, Button, ButtonLink, Card, Input, ReasonDialog, Select, Textarea } from "../../features/admin/ui";
import { adminGet } from "../../lib/admin.server";
import { GuideReading } from "../education-reading";

export async function loader({ request }: Route.LoaderArgs) {
  const slug = new URL(request.url).searchParams.get("slug") ?? "";
  return adminGet<EducationAdmin>(request, "/api/admin/education" + (slug ? "?slug=" + encodeURIComponent(slug) : ""));
}

export const meta: Route.MetaFunction = () => [{ title: `教学专题 · ${SITE.name} 后台` }];
const path = (slug: string) => "/admin/education?slug=" + encodeURIComponent(slug);
const versionName = (n: number) => n === 0 ? "初始版" : `第 ${n} 版`;
const label = "block space-y-1.5 text-[13px] font-medium text-ink-2";
type Reference = GuideDraft["refs"][number];

function ReferencePicker({ refs, update, editor }: { refs: Reference[]; update: (rows: Reference[]) => void; editor: GuideEditor | null }) {
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<PoolResponse["items"] | null>(null);
  const [loading, setLoading] = useState(false);
  const [titles, setTitles] = useState<Record<string, string>>({});
  const [link, setLink] = useState("");
  const add = (kind: Reference["kind"], id: string, title?: string) => {
    if (refs.some(r => r.kind === kind && r.id === id)) return toast("这条资料已在列表中", "error");
    if (refs.length >= 40) return toast("每个专题最多引用 40 条资料", "error");
    if (title) setTitles({ ...titles, [id]: title });
    update([...refs, { kind, id, note: "" }]);
    setLink("");
  };
  const move = (index: number, by: number) => {
    const next = refs.slice();
    next.splice(index + by, 0, ...next.splice(index, 1));
    update(next);
  };
  return (
    <Card title="推荐阅读" right={<span>{refs.length} / 40</span>}>
      <p className="mb-3 text-[13px] leading-relaxed text-ink-3">
        从公开资料中选文，按阅读顺序排列。具体的阅读提示写在对应资料下，撤稿后提示会一起隐藏。
      </p>
      <form className="flex gap-2" onSubmit={async e => {
        e.preventDefault();
        if (!query.trim() || loading) return;
        setLoading(true);
        try {
          const res = await fetch("/api/site/pool?" + new URLSearchParams({ q: query.trim() }), { cache: "no-store" });
          if (!res.ok) throw new Error();
          const page: PoolResponse = await res.json();
          setItems(page.items);
        } catch {
          toast("暂时无法搜索，请稍后重试", "error");
        } finally {
          setLoading(false);
        }
      }}>
        <Input aria-label="搜索公开文章" placeholder="输入标题或摘要关键词" className="min-w-0" maxLength={120} value={query} onChange={e => setQuery(e.target.value)} />
        <Button type="submit" busy={loading} disabled={!query.trim()}>查找文章</Button>
      </form>
      {items && (
        <div className="mt-3 max-h-56 overflow-auto rounded-control bg-bg-sunk px-3 text-[13px] text-ink-2">
          {items.length === 0 && <p className="py-2">未找到公开文章。</p>}
          {items.map(item => (
            <div key={item.id} className="flex items-center justify-between gap-2 border-b border-line-soft py-2">
              <Link to={"/items/" + item.id} target="_blank" rel="noreferrer" className="min-w-0 break-words hover:text-accent">
                {item.title} <span className="text-[12px] text-ink-3">{item.source.name}</span>
              </Link>
              <Button size="sm" disabled={refs.some(r => r.id === item.id)} onClick={() => add("item", item.id, item.title)}>加入</Button>
            </div>
          ))}
        </div>
      )}
      <form className="mt-3 flex gap-2" onSubmit={e => {
        e.preventDefault();
        const match = /^(?:https?:\/\/[^/]+)?\/(items|story)\/([a-zA-Z0-9_-]{1,80})\/?(?:[?#].*)?$/.exec(link.trim());
        if (!match) return toast("请粘贴站内 /items/ 或 /story/ 链接", "error");
        add(match[1] === "story" ? "story" : "item", match[2]);
      }}>
        <Input className="min-w-0" aria-label="站内资料链接" placeholder="也可以粘贴站内文章或事件链接" value={link} onChange={e => setLink(e.target.value)} />
        <Button type="submit" disabled={!link.trim()}>加入链接</Button>
      </form>
      <ol className="mt-2 divide-y divide-line">
        {refs.map((r, i) => {
          const saved = editor?.content.refs.some(v => v.id === r.id && v.kind === r.kind);
          const resolved = editor?.preview.refs.find(v => v.id === r.id && v.kind === r.kind);
          return (
            <li key={r.kind + r.id} className="space-y-2 py-3">
              <div className="text-[13px] text-ink [overflow-wrap:anywhere]">
                {i + 1}. {resolved?.title ?? titles[r.id] ?? r.id}
                {saved && !resolved && <span className="ml-2 text-hot">不可见或原文重复，请移除或替换</span>}
              </div>
              <Input aria-label={`第 ${i + 1} 条阅读提示`} maxLength={160} value={r.note} placeholder="阅读提示（选填）"
                onChange={e => update(refs.map((v, n) => n === i ? { ...v, note: e.target.value } : v))} />
              <div className="flex flex-wrap gap-2">
                <Button size="sm" disabled={i === 0} onClick={() => move(i, -1)}>上移</Button>
                <Button size="sm" disabled={i === refs.length - 1} onClick={() => move(i, 1)}>下移</Button>
                <Button size="sm" tone="ghost" onClick={() => update(refs.filter((_, n) => n !== i))}>移除</Button>
              </div>
            </li>
          );
        })}
      </ol>
    </Card>
  );
}

const actions = {
  save: { title: "保存草稿", help: "保存后刷新下方预览，线上版本保持不变。" },
  publish: { title: "发布草稿", help: "把已保存的草稿设为当前版本。资料库开放时读者可以立即看到。" },
  withdraw: { title: "撤回专题", help: "从资料库移除整个专题，保留草稿和已发布的版本。" },
  restore: { title: "恢复版本", help: "将选中的历史版本设为当前版本。已有草稿会保留，已失效的资料仍会隐藏。" },
};
type Action = keyof typeof actions;

function Editor({ editor, enabled }: Pick<EducationAdmin, "editor" | "enabled">) {
  const { run, busy } = useAdminAction();
  const navigate = useNavigate();
  const [slug, setSlug] = useState(editor?.slug ?? "");
  const [draft, setDraft] = useState<GuideDraft>(editor?.content ?? { title: "", intro: "", steps: ["", "", ""], refs: [], direction: "" });
  const [confirm, setConfirm] = useState<{ action: Action; version?: number } | null>(null);
  const dirty = !editor || JSON.stringify(draft) !== JSON.stringify(editor.content);
  const unpublished = editor?.current == null;
  const missing = editor && editor.content.refs.length !== editor.preview.refs.length;
  const action = confirm?.action ?? "save";
  return (
    <div className="grid items-start gap-5 xl:grid-cols-2">
      <div className="min-w-0 space-y-5">
        <Card title={editor ? "编辑专题" : "新建专题"} right={editor && <Badge>{unpublished ? "未公开" : versionName(editor.current!)}</Badge>}>
          <div className="space-y-4">
            <label className={label}>网址末段
              <Input value={slug} maxLength={60} disabled={!!editor} onChange={e => setSlug(e.target.value)} placeholder="例如 scene-lighting" />
            </label>
            <label className={label}>专题标题
              <Input value={draft.title} maxLength={60} onChange={e => setDraft({ ...draft, title: e.target.value })} />
            </label>
            <label className={label}>导读
              <Textarea value={draft.intro} maxLength={400} placeholder="说明要解决的创作问题，文章与事件请在推荐阅读中引用。"
                onChange={e => setDraft({ ...draft, intro: e.target.value })} />
            </label>
            {GUIDE_STEPS.map((name, i) => (
              <label className={label} key={name}>{name}
                <Textarea rows={2} value={draft.steps[i]} maxLength={240} onChange={e => {
                  const steps: GuideDraft["steps"] = [...draft.steps];
                  steps[i] = e.target.value;
                  setDraft({ ...draft, steps });
                }} />
              </label>
            ))}
            <label className={label}>自动补充近期资料
              <Select value={draft.direction} onChange={e => setDraft({ ...draft, direction: e.target.value as GuideDraft["direction"] })}>
                <option value="">仅用手选资料</option>
                {Object.entries(EDUCATION_DIRECTIONS).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
              </Select>
            </label>
          </div>
        </Card>
        <ReferencePicker refs={draft.refs} update={refs => setDraft({ ...draft, refs })} editor={editor} />
        <div className="flex flex-wrap items-center gap-2">
          <Button tone="primary" disabled={busy || !slug || !draft.title.trim() || !dirty} onClick={() => setConfirm({ action: "save" })}>保存草稿并预览</Button>
          {editor?.hasDraft && <Button disabled={busy || dirty || !!missing} onClick={() => setConfirm({ action: "publish" })}>发布草稿</Button>}
          {!unpublished && <Button disabled={busy || dirty} onClick={() => setConfirm({ action: "withdraw" })}>撤回专题</Button>}
        </div>
      </div>
      <div className="min-w-0 space-y-5">
        <Card title={editor?.hasDraft ? "草稿预览" : "专题预览"}
          right={enabled && !unpublished && <Link className="text-accent" to={"/education/" + slug} target="_blank" rel="noreferrer">查看公开版</Link>}>
          {dirty && <p className="mb-4 text-[13px] text-ink-3">保存草稿后可查看最新预览。切换专题前请先保存。</p>}
          {missing && <p className="mb-4 text-[13px] text-hot">已隐藏失效或重复引用，请检查推荐阅读列表。</p>}
          {editor && <GuideReading guide={editor.preview} preview />}
        </Card>
        {editor && (
          <Card title="发布记录" right={<Link className="text-accent" to={"/admin/audit?subject=education:" + slug}>审计记录</Link>}>
            {!editor.versions.length && <p className="text-[13px] text-ink-3">还没有发布过。</p>}
            <ul className="divide-y divide-line">
              {editor.versions.map(v => (
                <li key={v.version} className="flex items-center justify-between gap-3 py-2 text-[13px] text-ink">
                  <div className="min-w-0 [overflow-wrap:anywhere]">
                    {versionName(v.version)} · {v.title}
                    {v.publishedAt && <div className="mt-1 text-[12px] text-ink-3">{bj(v.publishedAt, true)}</div>}
                  </div>
                  {editor.current === v.version ? <Badge tone="ok">当前</Badge> :
                    <Button size="sm" disabled={busy || dirty} onClick={() => setConfirm({ action: "restore", version: v.version })}>恢复</Button>}
                </li>
              ))}
            </ul>
          </Card>
        )}
      </div>
      <ReasonDialog open={!!confirm} title={actions[action].title + (confirm?.version !== undefined ? " · " + versionName(confirm.version) : "")}
        description={actions[action].help} busy={busy} danger={action === "withdraw"} confirmLabel={actions[action].title}
        onClose={() => setConfirm(null)} onSubmit={async reason => {
          const result = await run("POST", `/api/admin/education/${encodeURIComponent(slug)}/${action}`,
            { reason, revision: editor?.revision ?? 0, ...(action === "save" && { draft }), version: confirm?.version },
            { revalidate: !!editor, success: "专题已更新" });
          if (!result) return false;
          if (!editor) navigate(path(slug), { replace: true });
          return true;
        }} />
    </div>
  );
}

export default function EducationPage({ loaderData: { editor, enabled, guides } }: Route.ComponentProps) {
  return (
    <AdminPage title="教学专题"
      subtitle={enabled ? "资料库已开放。每次发布会保留版本，引用只展示当前可见的公开资料。" : "资料库尚未开放。可在后台编辑和预览，发布版本暂不对读者显示。"}
      actions={<ButtonLink to="/admin/education">新建专题</ButtonLink>}>
      <nav aria-label="选择教学专题" className="mb-5 flex flex-wrap gap-2">
        {guides.map(g => (
          <Link to={path(g.slug)} key={g.slug} className={`rounded-control border px-3 py-2 text-[13px] [overflow-wrap:anywhere] ${editor?.slug === g.slug ? "border-accent text-accent" : "border-line text-ink-2 hover:text-accent"}`}>
            {g.title}{g.hasDraft ? " · 草稿" : g.current === null ? " · 已撤回" : ""}
          </Link>
        ))}
      </nav>
      <Editor key={editor ? `${editor.slug}-${editor.revision}` : "new"} editor={editor} enabled={enabled} />
    </AdminPage>
  );
}
