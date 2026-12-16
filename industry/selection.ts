// 2026-10-19 用186条人工标注校准为32分；2026-11-18 用线上400条按十月标准复核后降为24分。见 docs/quality/calibration.md。
// 精选的门槛。评分标准本身写在 prompts/selection-score.md；这里只决定“多少分算入选”。
// 每篇资料由评分模型独立打两次分（0–100），两次之和 ≥ 2 × 门槛才成为精选候选；
// 确认新闻身份与新增价值后，由发布规则决定展示（见 docs/selection.md），卡片上显示两次的平均分。
// 分级给出基础门槛，内容理解完成后按稿件类型和信源提高下限。改了门槛或评分提示词，
// 用 scripts/eval-selection.ts 在你自己标注的样本上重跑一遍，再决定上线（见 docs/selection.md）。

export const SELECTION = {
  /**
   * 信源分级 → 入选门槛（平均分）。分级在后台“信源”里给每个源设置：
   *   T1 官方一手（官网、官方博客、机构）· T1_5 官方账号、准官方创作者 · T2 媒体与个人
   * 分级 EXCLUDE_MP 以及这里没有列出的分级，不参与精选评分（只进“全部动态”）。
   */
  thresholds: { T1: 24, T1_5: 24, T2: 24 } as Record<string, number>,
  /**
   * 信源类别 → 门槛下限。分级只说明来源是不是官方、一手；有些官方信源的日常内容主要写给开发者或业内，
   * 读者要看的只是其中的大事，就在后台“信源”里给它一个类别，门槛抬到不低于这里的数。
   * 只抬不降：分级门槛本来就更高的（媒体）不受影响。没有类别的信源只按分级。本站暂不设类别。
   */
  classes: {} as Record<string, { label: string; threshold: number }>,
  /**
   * 没入选、但平均分高于这个数的资料，也用精选的写法（内容理解：标题、摘要、推荐理由）来写，
   * 其余用更便宜的“标题摘要翻译”。
   */
  understandFloor: 20, // 须低于门槛：20–23 分的“差一点入选”仍用精选写法
  /**
   * 浏览“全部动态”（网页列表、接口和 RSS 的全部模式）只出平均分不低于这个数的资料，没评上分的照常出；搜索仍覆盖全部。
   * 0 = 全部列出。本站精选基础门槛为 24 分，上游 AI 站的默认 40 会把一部分精选也藏掉；
   * 要设，先用标注样本看低分条目是不是噪声（docs/selection.md）。
   */
  browseFloor: 0,
} as const;

// 只收紧临界分密集的稿型。信源使用固定 ID，改显示名不影响判断。
const stricterCommentarySources = new Set(["rss-variety-film", "rss-cartoonbrew", "rss-yt-higgsfield"]);

export function itemSelectionThreshold(base: number, itemType?: string | null, sourceId?: string): number {
  switch (itemType) {
    case "industry_event":
    case "opinion_analysis": {
      const floor = itemType === "industry_event" ? 46 : 42;
      const extra = sourceId && stricterCommentarySources.has(sourceId) ? 4 : 0;
      return Math.max(base, floor + extra);
    }
    case "gear_release":
    case "software_release":
      return Math.max(base, 40);
    default:
      return base;
  }
}
