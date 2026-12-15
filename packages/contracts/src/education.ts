export const EDUCATION_KINDS = {
  course: "课程", talk: "讲座与大师班", school: "院校教学", student: "学生作品复盘",
} as const;
export const EDUCATION_DIRECTIONS = {
  screenwriting: "编剧", directing: "导演", editing: "剪辑", lighting: "摄影与用光",
  color: "色彩与调色", "ai-filmmaking": "AI 影视创作", sound: "录音", vfx: "视效与合成",
} as const;
export const EDUCATION_DAYS = ["7", "30", "90", "365"] as const;
export const GUIDE_STEPS = ["先修知识", "方法练习", "进阶案例"] as const;

export type EducationDirection = keyof typeof EDUCATION_DIRECTIONS;
export type EducationKind = keyof typeof EDUCATION_KINDS;
export interface EducationFilters {
  kind: EducationKind | "";
  direction: EducationDirection | "";
  source: string;
  days: typeof EDUCATION_DAYS[number] | "";
  q: string;
}

export interface EducationResource {
  kind: "item" | "story";
  id: string;
  title: string;
  summary: string | null;
  source: string;
  url: string;
  at: string;
}
export interface EducationItem extends EducationResource {
  format: EducationKind | null;
  speaker: string | null;
  level: string | null;
}
export interface EducationIndex {
  guides: GuideSummary[];
  sources: string[];
  filters: EducationFilters;
  items: EducationItem[];
  page: number;
  pageCount: number;
  total: number;
}

export interface GuideSummary {
  slug: string;
  title: string;
  intro: string;
  count: number;
  updatedAt: string | null;
}
export interface GuideView extends GuideSummary {
  steps: [string, string, string];
  direction: EducationDirection | "";
  refs: (EducationResource & { note: string })[];
  latest: EducationResource[];
}

export interface GuideDraft {
  title: string;
  intro: string;
  steps: [string, string, string];
  direction: EducationDirection | "";
  refs: { kind: EducationResource["kind"]; id: string; note: string }[];
}
export interface GuideEditor {
  slug: string;
  revision: number;
  current: number | null;
  hasDraft: boolean;
  content: GuideDraft;
  versions: { version: number; title: string; publishedAt: string | null }[];
  preview: GuideView;
}
export interface EducationAdmin {
  enabled: boolean;
  guides: { slug: string; title: string; current: number | null; hasDraft: boolean }[];
  editor: GuideEditor | null;
}
