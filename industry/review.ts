// Editorial screening for a private comparison. Neither the production threshold nor seats are changed.
import { isNewsIndexLink } from "./news-index.ts";
export const REVIEW_VERSION = "cinehot-review-5";
export const DECISIONS = ["read", "brief", "verify", "combine", "normal"] as const;
export type Recommendation = typeof DECISIONS[number];
export type EditorialItem = {
  id: string; title: string; summary: string | null; category: string | null; source: string;
  firstParty: boolean; timeline: string; selected: boolean; independent?: boolean;
  factId?: string | null; exactUrl?: string; composite?: boolean; originalAvailable?: boolean;
  /** Private exports replace every link with a local group number. */
  indexOnly?: boolean;
};
export type Comparison = { kind: "repeat" | "progress" | "roundup" | "different"; reason: string };
export type Suggestion = { id: string; action: Recommendation; reasons: string[];
  related?: { id: string; title: string; kind: Comparison["kind"] } };

const practical = /实测|实拍|片场|分镜|台词|访谈|采访|专访|主创|幕后|复盘|对谈|测试|对比|布光|调色|混音|剪辑技巧|实操|拆解|演示如何|拍摄手法|教学|案例分析|实战|制作流程|工作流|hands.on|behind the scenes|interview|tutorial/i;
const marketing = /限时|促销|省下|立减|降价|折扣|特惠|抢购|折起|优惠|仅售|清仓|特卖|黑五|\b(?:save\s+\$|deals?|discount|off sale)\b/i;
const screen = /影视|视频|电影|摄影|镜头|剪辑|影像|分镜|角色一致|动画|特效|视效|虚拟制片|合成|调色|配音|音效|混音|渲染|拍摄|预演|口型|字幕|video|dubbing|filmmaking|vfx/i;
const hype = /全球[首最]|首个|业界第一|行业首|史上|颠覆|革命性|零误差|完美替代|唯一一款|全面超越|world.s first/i;
const roundup = /汇总|一周回顾|每周精选|本周新闻|周报|盘点|round.?up|weekly digest/i;
const clean = (s: string) => s.normalize("NFKC").replace(/[\u200b-\u200d\ufeff]/g, "").trim();

// A feature name in a launch announcement is not evidence of a hands-on test.
function hasMethod(title: string) {
  if (/发布|推出|新增|上线|支持|announce|launch/i.test(title)) {
    return /实测|实拍|实操|教程|上手|采访|专访|复盘|如何|拆解|对比测试|hands.on|tutorial|interview/i.test(title);
  }
  return practical.test(title);
}

export function reviewArticle(item: EditorialItem): Suggestion {
  const title = clean(item.title), summary = clean(item.summary ?? ""), text = title + " " + summary;
  const reasons: string[] = [];
  if (item.indexOnly || (!item.originalAvailable && item.exactUrl && isNewsIndexLink(item.exactUrl))) reasons.push("仅有新闻索引链接，需核对出版方原文");
  if (!title || summary.length < 18 || /(?:点击|扫码)查看全文|订阅后阅读|access denied|^sign in\b/i.test(summary)) reasons.push("缺少足够的摘要或可读证据");
  if (item.category === "ai" && !screen.test(text)) reasons.push("未找到与影视制作的明确联系");
  if (hype.test(text)) reasons.push(item.firstParty ? "厂商效果主张需独立核对" : "最高级或首创表述需核实");
  if (/网传|疑似|据传|或将|传闻|\brumou?rs?\b/i.test(title)) reasons.push("尚待证实的消息");
  if (reasons.length) return {id:item.id,action:"verify",reasons};
  const method = hasMethod(title) && /参数对比|搭建|技巧|设置|过程|场景|如何|采用|方法|条件|镜头|制作|机位|实测|原理|分镜|对比|现场|拆解|工艺|剪辑|设计|流程|布光|透视|测得|实拍|限制/.test(summary);
  if (marketing.test(title) && !method) return {id:item.id,action:"brief",reasons:["以折扣或促销为主，未见独立测试"]};
  if (method) return {id:item.id,action:"read",reasons:["含具体方法、制作决策或实测条件，建议核对原文"]};
  if (item.firstParty && /固件|修复|更新/.test(title) && /修复|解决|兼容/.test(summary) && screen.test(text))
    return {id:item.id,action:"read",reasons:["官方列出影响实际制作的修复或兼容变化，建议核对适用版本"]};
  if (/预告片|海报发布|报名开启|开启报名|获奖感言|宣传片|showreel/i.test(title)) return {id:item.id,action:"brief",reasons:["宣传性内容，优先核对有无新增制作信息"]};
  return {id:item.id,action:"normal",reasons:["未触发额外复核规则，保留原有选择"]};
}

function identity(item: EditorialItem) {
  const brands = [/佳能|\bcanon\b/i,/尼康|\bnikon\b/i,/索尼|\bsony\b/i,/松下|\bpanasonic\b/i,/富士|\bfuji(?:film)?\b/i];
  const brand=brands.findIndex(re=>re.test(item.title));
  let title = clean(item.title).toLowerCase()
    .replace(/富士(?:胶片)?|fuji(?:film)?/g," ").replace(/达芬奇(?:\s*resolve)?|davinci\s*resolve/g,"resolve")
    .replace(/(?:松下|panasonic|佳能|canon|索尼|sony|blackmagic design)/g," ")
    .replace(/\b([a-z]{1,3})[- ](?=\d)/g,"$1");
  // The two-lens announcement also appeared without the Plus suffix. A body or base kit is different.
  if (/双镜头|two.lens/.test(title) && /套装|\bkit\b/.test(title) && !/基础|base|仅机身|body only/.test(title)) {
    title=title.replace(/gfx\s*eterna\s*55\b(?!\s*plus)/,"gfx eterna 55 plus");
  }
  // Require a distinctive product, model or named release. A manufacturer or year alone is never enough.
  const keys = [...title.matchAll(/\b(?:gfx\s*eterna\s*\d+(?:\s*plus)?|(?:resolve|runway|veo|sora|premiere|after effects|blender|unreal engine|fusion|comfyui|kling)\s*\d+(?:\.\d+)*|[a-z]{1,10}\d+[a-z0-9]*(?:\s*(?:mark|mk)\s*(?:[ivx]+|\d+)|\s+(?:ii|iii|iv|plus|pro|max|ultra))?)\b/g)]
    .map(m=>m[0].replace(/\s+/g, ""));
  const version = title.match(/(?:\d+\.)+\d+|第\s*[\d一二三四五六七八九十百]+\s*[届期季]/g)?.join("/") ?? "";
  const event = /调价|售价调整|涨价|降价|price (change|increase|cut)/.test(title) ? "price" :
    /套装|套件|组合|\bkit\b/.test(title) ? "kit" : /固件|firmware/.test(title) ? "firmware" :
    /更新|修复|升级|update|resolve\s*\d+\./.test(title) ? "update" :
    /发布|推出|上市|亮相|announces?|launch/.test(title) ? "launch" : "";
  // A review deserves its own card even if the summary does not warrant a reading recommendation.
  const method = hasMethod(title) || /评测|上手|实验室测试|\breviews?\b|\blab tests?\b/.test(title);
  return {brand, keys, version, event, preview:/预告|预览|预热|先导|preview|teaser/.test(title), method, roundup:!!item.composite || roundup.test(title)};
}

type Features = ReturnType<typeof identity>;
const different: Comparison = {kind:"different",reason:"未确认是同一事实"};
function compare(a: EditorialItem, b: EditorialItem, x: Features, y: Features): Comparison {
  if (x.roundup || y.roundup) return {kind:"roundup",reason:"综合报道保留独立阅读入口"};
  if (x.brand>=0 && y.brand>=0 && x.brand!==y.brand) return different;
  const sameModel = x.keys.some(k=>y.keys.includes(k));
  const sameFact = a.factId && a.factId === b.factId;
  const sameUrl = a.exactUrl && a.exactUrl === b.exactUrl;
  if (x.version !== y.version || (x.keys.length && y.keys.length && !sameModel)) return different;
  if (x.preview !== y.preview) return sameModel ? {kind:"progress",reason:"预告和正式发布分开保留"} : different;
  if (x.method || y.method) return sameModel || sameFact
    ? {kind:"progress",reason:"同一主题的实测、访谈或教学，保留独立角度"} : different;
  // A fact can be corrected later, and a single product page can cover successive releases.
  if (x.event && y.event && x.event!==y.event && (sameUrl || sameFact)) return {kind:"progress",reason:"事件性质有差异，保留进展"};
  if (sameUrl) return {kind:"repeat",reason:"原文地址相同"};
  if (sameFact) return {kind:"repeat",reason:"已归入同一事实，复核是否需保留独立卡片"};
  if (x.keys.length!==1 || y.keys.length!==1 || x.keys[0]!==y.keys[0]) return different;
  if (x.event && x.event===y.event) return {kind:"repeat", reason:"型号、版本和发布类型一致，建议对照两篇新增信息"};
  return {kind:"progress",reason:"型号相关，事件性质有差异，保留进展"};
}

export function compareReports(a: EditorialItem, b: EditorialItem) {
  return compare(a,b,identity(a),identity(b));
}

/** Rank a bounded batch. Links always point to a retained representative; no chained merges. */
export function evaluateQueue(items: EditorialItem[]): Suggestion[] {
  const ranked = items.map(item=>({item, f:identity(item), suggestion:reviewArticle(item), time:Date.parse(item.timeline)}))
    .sort((a,b)=>Number(a.suggestion.action==="verify")-Number(b.suggestion.action==="verify")
      || Number(b.item.firstParty)-Number(a.item.firstParty) || Number(b.item.selected)-Number(a.item.selected)
      || a.time-b.time || a.item.id.localeCompare(b.item.id));
  const index = new Map<string, typeof ranked>();
  const output = new Map<string,Suggestion>();
  for (const row of ranked) {
    const {item,f,suggestion,time}=row;
    output.set(item.id,suggestion);
    if (item.independent || f.roundup || !Number.isFinite(time) || suggestion.action==="verify") continue;
    const keys = [...f.keys, ...(item.factId ? ["fact:"+item.factId] : []), ...(item.exactUrl ? ["url:"+item.exactUrl] : [])];
    const candidates = new Set(keys.flatMap(k=>index.get(k) ?? []));
    for (const other of candidates) {
      if (Math.abs(time-other.time)>14*86400000) continue;
      const relation=compare(item,other.item,f,other.f);
      if (relation.kind==="different") continue;
      if (relation.kind==="repeat" || !suggestion.related) {
        suggestion.related={id:other.item.id,title:other.item.title,kind:relation.kind};
        suggestion.reasons=[relation.reason, ...suggestion.reasons.slice(0,1)];
      }
      if (relation.kind==="repeat") { suggestion.action="combine"; break; }
    }
    // Never transfer a seat to a report we would not display.
    if (suggestion.action==="read" || (suggestion.action==="normal" && item.selected)) for(const key of keys) {
      const entries=index.get(key)??[];
      entries.push(row);
      index.set(key, entries);
    }
  }
  return items.map(x=>output.get(x.id)!);
}
