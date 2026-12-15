import { Link } from "react-router";
import { EDUCATION_DIRECTIONS, GUIDE_STEPS, type EducationResource, type GuideView } from "@aihot/contracts/education";
import { beijingDate } from "@aihot/contracts/time";
import { IconArrowUpRight } from "../components/icons";

export function Resource({ item, note }: { item: EducationResource; note?: string }) {
  const path = item.kind === "story" ? "/story/" : "/items/";
  return (
    <div className="min-w-0 [overflow-wrap:anywhere]">
      <Link className="text-[16px] font-semibold leading-relaxed text-ink hover:text-accent" to={path + item.id}>
        {item.title}
      </Link>
      {note && <p className="mt-1.5 text-[14px] leading-relaxed text-accent">{note}</p>}
      {item.summary && <p className="mt-1.5 max-w-[760px] text-pretty text-[14px] leading-[1.8] text-ink-2">{item.summary}</p>}
      <div className="mt-1 flex flex-wrap items-center gap-x-3 text-[12.5px] text-ink-3">
        <span>{item.source}</span>
        <time dateTime={item.at} className="num">{beijingDate(item.at)}</time>
        <a href={item.url} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-10 items-center gap-0.5 font-medium text-accent hover:underline">
          {item.kind === "story" ? "阅读相关原文" : "阅读原文"}<IconArrowUpRight size={15} />
        </a>
      </div>
    </div>
  );
}

export function GuideReading({ guide, preview = false }: { guide: GuideView; preview?: boolean }) {
  const Heading = preview ? "h2" : "h1";
  return (
    <article className="min-w-0 [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center gap-x-3 text-[12.5px] text-ink-3">
        <span className="font-semibold text-accent">教学专题</span>
        <span>{guide.count} 条资料</span>
        {guide.updatedAt && <time dateTime={guide.updatedAt}>{beijingDate(guide.updatedAt)} 更新</time>}
      </div>
      <Heading data-page-title="" className="mt-2 text-[24px] font-bold leading-snug text-ink lg:text-[28px]">{guide.title}</Heading>
      <p className="mt-3 text-pretty text-[16px] leading-[1.85] text-ink-2">{guide.intro}</p>
      <ol className="my-6 space-y-5 rounded-card bg-accent-softer px-4 py-5 lg:px-6 dark:bg-accent-soft">
        {guide.steps.map((step, i) => (
          <li key={i} className="grid grid-cols-[27px_1fr] gap-2">
            <span className="num text-[14px] font-semibold text-accent">0{i + 1}</span>
            <div className="min-w-0">
              <h3 className="text-[14px] font-semibold text-ink">{GUIDE_STEPS[i]}</h3>
              <p className="mt-1 text-pretty text-[15px] leading-[1.8] text-ink-2">{step}</p>
            </div>
          </li>
        ))}
      </ol>
      {guide.refs.length > 0 && (
        <section className="mt-8">
          <h2 className="border-b border-line pb-3 text-[18px] font-semibold text-ink">推荐阅读</h2>
          <ol className="divide-y divide-line-soft">
            {guide.refs.map((entry, i) => (
              <li key={entry.kind + entry.id} className="flex gap-3 pb-2 pt-4">
                <span className="num shrink-0 whitespace-nowrap pt-0.5 text-[14px] font-semibold text-accent">{String(i + 1).padStart(2, "0")}</span>
                <Resource item={entry} note={entry.note} />
              </li>
            ))}
          </ol>
        </section>
      )}
      {guide.latest.length > 0 && (
        <section className="mt-8">
          <h2 className="border-b border-line pb-3 text-[18px] font-semibold text-ink">
            {guide.direction && EDUCATION_DIRECTIONS[guide.direction]}近期资料
          </h2>
          <ul className="divide-y divide-line-soft">
            {guide.latest.map(entry => <li key={entry.id} className="pb-2 pt-4"><Resource item={entry} /></li>)}
          </ul>
        </section>
      )}
      {guide.count === 0 && <p className="text-[14px] leading-relaxed text-ink-3">目前没有可公开阅读的配套资料。</p>}
    </article>
  );
}
