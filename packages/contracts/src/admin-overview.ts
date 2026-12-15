// Administrator-only, read-only metrics. Missing observations remain null, including zero denominators.
import type { Timestamp } from "./admin.ts";

export type OverviewDays = 1 | 7 | 30;
export function overviewDays(value: unknown): OverviewDays {
  return value === "7" ? 7 : value === "30" ? 30 : 1;
}

export interface SourcePerformance {
  id: string;
  name: string;
  enabled: boolean;
  mode: string;
  health: string;
  intervalMinutes: number;
  lastOkAt: Timestamp | null;
  lastFetchAt: Timestamp | null;
  nextFetchAt: Timestamp | null;
  runs: number;
  failed: number;
  emptyReads: number;
  unchangedReads: number;
  previousRuns: number;
  previousFailed: number;
  detailFailures: number;
  discoveries: number;
  added: number;
  bodyFailures: number;
  bodyExample: string | null;
  scored: number;
  listed: number;
  selected: number;
  selectedScored: number;
  selectionRate: number | null;
}

export interface OverviewCost {
  service: string;
  model: string | null;
  purpose: string;
  step: string;
  evaluation: boolean;
  sourceId: string | null;
  currency: string | null;
  attempts: number;
  retries: number;
  actual: number | null;
  estimated: number | null;
  unknown: number;
  /** Unknown attempts with usable token counts but no applicable price. */
  missingPrice: number;
}

export interface OverviewBudget {
  service: string;
  minute: number;
  hour: number;
  day: number;
  perMinute: number;
  perHour: number;
  perDay: number;
  resetAt: Timestamp | null;
}

export interface OverviewStorage {
  sampledAt: string;
  database: { bytes: number; tables: { name: string; bytes: number }[] } | null;
  data: {
    bytes: number;
    backupBytes: number;
    caches: { kind: "imgcache" | "ogcache"; files: number; bytes: number; expired: number; reclaimable: number }[];
  } | null;
  disks: { id: string; totalBytes: number; freeBytes: number; daysLeft: number | null }[];
}

export interface OverviewStep {
  key: "collect" | "ingest" | "score" | "group" | "publish" | "daily" | "budget" | "disk" | "backup" | "mail";
  title: string;
  state: "off" | "idle" | "quiet" | "failed" | "stale" | "budget" | "ok" | "waiting" | "unknown" | "low";
  lastSuccessAt: string | null;
  nextAt: string | null;
  since: string | null;
  hint: string;
  affected: number | null;
  href: string;
}

export interface AdminOverview {
  enabled: true;
  timezone: string;
  days: OverviewDays;
  from: string;
  through: string;
  sampledAt: string;
  steps: OverviewStep[];
  dailyHistory: { start: string; due: string; expected: number; published: number; missing: string[]; dueMissing: boolean } | null;
  worker: { at: Timestamp | null; alive: boolean; release: string | null; current: boolean } | null;
  queue: {
    pending: number; oldestId: string | null; oldestAt: Timestamp | null;
    budgetWaiting: number; retryAt: Timestamp | null; failed: number; failedId: string | null;
  } | null;
  queuedJobs: { count: number; oldestAt: Timestamp | null } | null;
  issues: { count: number; oldestAt: Timestamp | null } | null;
  backup: { localAt: string | null; uploadedAt: string | null; verifiedBytes: number | null } | null;
  mail: {
    enabled: boolean; configured: boolean; lastSentAt: string | null; lastAttemptAt: string | null;
    pending: number; failed: number; unknown: number; mutedUntil: string | null;
  } | null;
  sources: SourcePerformance[] | null;
  costs: OverviewCost[] | null;
  budgets: OverviewBudget[] | null;
  storage: OverviewStorage | null;
}
