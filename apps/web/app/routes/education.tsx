import { Form, Link, useNavigation } from "react-router";
import { EDUCATION_DAYS, EDUCATION_DIRECTIONS, EDUCATION_KINDS, type EducationFilters, type EducationIndex } from "@aihot/contracts/education";
import { beijingDate } from "@aihot/contracts/time";
import type { Route } from "./+types/education";
import { loadOr404 } from "../lib/api.server";
import { listPath, pageMeta } from "../lib/seo";
import { IconArrowRight, IconChevronRight, IconRss } from "../components/icons";
import { PhoneBar } from "../components/shell/PhoneBar";
import { navUp } from "../components/shell/nav";
import type { Screen } from "../components/shell/screens";
import { EmptyState } from "../components/ui/Page";
import { Pagination } from "../features/feed/DayList";
import { Resource } from "./education-reading";

export const handle: Screen = { home: navUp("/topics").tab, name: "资料库" };
export const headers: Route.HeadersFunction = () => ({ "Cache-Control": "no-store", "X-Accel-Expires": "0" });

export async function loader({ request }: Route.LoaderArgs) {
  if (process.env.EDUCATION_ENABLED !== "true") throw new Response("Not found", { status: 404 });
  const { searchParams } = new URL(request.url);
  const params = Object.fromEntries(["kind", "direction", "source", "days", "q", "page"].map(k => [k, searchParams.get(k)]));
  return loadOr404<EducationIndex>(listPath("/api/site/education", params), { signal: request.signal });
}

function href(filters: EducationFilters, page: number) {
  return listPath("/education", { ...filters, page: page > 1 ? page : null });
}

export function meta({ loaderData }: Route.MetaArgs) {
  const path = loaderData ? href(loaderData.filters, loaderData.page) : "/education";
  return pageMeta({ title: "影像教育资料库", path, noindex: !loaderData || path !== "/education",
    description: "按创作方向和来源找电影课程、大师班与学生作品复盘，跟随专题导读完成练习，再回到原作者页面阅读。" });
}

const field = "h-11 w-full min-w-0 rounded-control border border-line-strong bg-surface px-2 text-[15px] text-ink outline-none focus:border-accent lg:h-10 lg:text-[14px]";

function Filters({ filters: f, sources }: Pick<EducationIndex, "filters" | "sources">) {
  const navigation = useNavigation();
  const busy = navigation.state !== "idle" && navigation.location?.pathname === "/education";
  return (
    <Form method="get" role="search" aria-label="筛选教学资料" preventScrollReset key={href(f, 1)} className="space-y-2.5">
      <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
        <select name="kind" aria-label="教学类型" className={field} defaultValue={f.kind}>
          <option value="">全部类型</option>
          {Object.entries(EDUCATION_KINDS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        <select name="direction" aria-label="创作方向" className={field} defaultValue={f.direction}>
          <option value="">全部方向</option>
          {Object.entries(EDUCATION_DIRECTIONS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        <select name="source" aria-label="来源" className={field} defaultValue={f.source}>
          <option value="">全部来源</option>
          {f.source && !sources.includes(f.source) && <option value={f.source}>原来源暂无资料</option>}
          {sources.map(s => <option key={s} value={s}>{s}</option>)}
        </select>
        <select name="days" aria-label="时间范围" className={field} defaultValue={f.days}>
          <option value="">全部时间</option>
          {EDUCATION_DAYS.map(days => <option key={days} value={days}>近 {days} 天</option>)}
        </select>
      </div>
      <div className="flex items-center gap-2.5">
        <input name="q" type="search" defaultValue={f.q} aria-label="关键词" maxLength={120}
          placeholder="搜索标题或摘要" className={field + " flex-1 placeholder:text-ink-4"} />
        <button type="submit" disabled={busy} className="h-11 rounded-control bg-accent px-5 text-[14px] font-medium text-accent-contrast hover:bg-accent-ink disabled:opacity-70 lg:h-10">
          {busy ? "查找中" : "筛选"}
        </button>
        <Link to="/education" preventScrollReset className="px-1 py-2 text-[14px] text-ink-3 hover:text-accent">重置</Link>
      </div>
    </Form>
  );
}

export default function Education({ loaderData: data }: Route.ComponentProps) {
  const { guides, filters, sources, page, items, pageCount, total } = data;
  return (
    <div className="mx-auto max-w-[1080px] pb-10">
      <PhoneBar title="影像教育资料库" back={{ to: "/topics/film-education", label: "影像教育" }} />
      <header className="flex flex-wrap items-center justify-between gap-3 pt-3 lg:pt-1">
        <h1 data-page-title="" className="text-[24px] font-bold leading-snug text-ink">影像教育资料库</h1>
        <div className="flex flex-wrap items-center gap-x-4 text-[13px] text-ink-3">
          <Link to="/topics/film-education" className="hover:text-accent">教育动态</Link>
          <Link to="/all?category=tip" className="hover:text-accent">单项技巧</Link>
          <a href="/feed/category/edu.xml" className="inline-flex items-center gap-1 hover:text-accent"><IconRss size={14} />教育订阅</a>
        </div>
      </header>
      {guides.length > 0 && (
        <section aria-labelledby="education-guides" className="mt-6">
          <h2 id="education-guides" className="mb-3 text-[16px] font-semibold text-ink">教学专题</h2>
          <ul className="divide-y divide-line rounded-card border border-line bg-surface lg:grid lg:grid-cols-3 lg:gap-3 lg:divide-y-0 lg:border-0 lg:bg-transparent">
            {guides.map(g => (
              <li key={g.slug} className="min-w-0">
                <Link to={"/education/" + g.slug} className="group flex h-full items-center gap-2 px-4 py-3 [overflow-wrap:anywhere] lg:card lg:card-hover lg:flex-col lg:items-start lg:p-4">
                  <span className="flex-1 text-[15px] font-semibold text-ink group-hover:text-accent lg:flex-none">{g.title}</span>
                  <span className="hidden flex-1 text-[13px] leading-relaxed text-ink-3 lg:line-clamp-3">{g.intro}</span>
                  <span className="flex items-center text-[12px] text-ink-3 lg:w-full lg:gap-2">
                    {g.count} 条
                    {g.updatedAt && <time className="hidden lg:inline" dateTime={g.updatedAt}>{beijingDate(g.updatedAt)} 更新</time>}
                    <IconChevronRight size={15} className="ml-1 text-accent lg:hidden" />
                    <IconArrowRight size={16} className="ml-auto hidden text-accent lg:block" />
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}
      <section aria-labelledby="education-materials" className="mt-7">
        <div className="mb-3 flex items-center justify-between gap-3">
          <h2 id="education-materials" className="text-[16px] font-semibold text-ink">教学资料</h2>
          <span role="status" className="num text-[13px] text-ink-3">共 {total} 条</span>
        </div>
        <Filters filters={filters} sources={sources} />
        {items.length === 0 ? (
          <EmptyState title="暂时没有找到教学资料" action={<Link to="/all?category=edu" className="text-[14px] text-accent">浏览全部教育动态</Link>}>
            {Object.values(filters).some(Boolean) ? "试试减少筛选条件，或换一个关键词。" : "有新课程或讲座时，资料会出现在这里。"}
          </EmptyState>
        ) : (
          <ul className="mt-5 divide-y divide-line border-t border-line">
            {items.map(item => (
              <li key={item.id} className="pb-2 pt-5 lg:grid lg:grid-cols-[128px_minmax(0,1fr)] lg:gap-3">
                <div className="mb-2 pt-0.5 text-[13px] font-medium text-accent">{item.format ? EDUCATION_KINDS[item.format] : "影像教育"}</div>
                <div className="min-w-0">
                  {(item.speaker || item.level) && (
                    <div className="mb-1.5 flex flex-wrap gap-x-4 gap-y-1 text-[13px] text-ink-3 [overflow-wrap:anywhere]">
                      {item.speaker && <span>主讲人 {item.speaker}</span>}
                      {item.level && <span>适用阶段 {item.level}</span>}
                    </div>
                  )}
                  <Resource item={item} />
                </div>
              </li>
            ))}
          </ul>
        )}
        <Pagination page={page} pageCount={pageCount} href={p => href(filters, p)} />
      </section>
    </div>
  );
}
