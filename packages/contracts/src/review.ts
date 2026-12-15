export const REVIEW_ACTION = {
  read: "优先阅读", brief: "仅作简讯", verify: "暂缓核实", combine: "归入主稿", normal: "保留原判",
} as const;
export const REVIEW_REASON = {
  method: "有可复用的方法", evidence:"有原文和新增事实", marketing: "促销或宣传为主", limited: "信息增量有限",
  unclear: "证据不足", relevance: "影视关联待核", duplicate: "同一事件重复报道", angle:"有独立的报道角度", unchanged:"原判合适",
} as const;
export type ReviewAction = keyof typeof REVIEW_ACTION;
export type ReviewReason = keyof typeof REVIEW_REASON;
export const REASONS: Record<ReviewAction, ReviewReason[]> = {
  read: ["method","evidence","angle"], brief: ["marketing","limited"], verify: ["unclear","relevance"],
  combine: ["duplicate"], normal: ["unchanged","angle"],
};
export interface ReviewRow {
  id: string; title: string; summary: string | null; category: string | null; source: string; url: string | null;
  timeline: string; selected: boolean; score: number | null; originalAvailable: boolean;
  firstParty: boolean; independent: boolean; composite: boolean; factId: string | null; primaryId: string | null;
  action: ReviewAction; reasons: string[]; related?: {id:string; title:string; kind:string};
  decision: ReviewAction | null; reason: ReviewReason | null; version: string;
}
export type ReviewQueue = { rows: ReviewRow[]; generatedAt: string; ruleVersion: string; limit: number };
export interface AlertHistory {
  status: { enabled: boolean; configured: boolean; lastSentAt: string | null; lastAttemptAt: string | null;
    pending: number; failed: number; historicalFailed: number; unknown: number; mutedUntil: string | null };
  rows: {id:string;issue:string;level:string;kind:string;status:string;attempts:number;firstAt:string;lastAt:string;attemptedAt:string|null;sentAt:string|null;recoveredAt:string|null}[];
}
