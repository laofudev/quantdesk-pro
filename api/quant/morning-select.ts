/**
 * Morning one-click select helpers (pure).
 * Capture stays on the scheduler; the homepage CTA only computes from a stored official-window snapshot.
 */

import {
  isOfficialPlaceholder,
  LEDGER_PLACEHOLDER_KIND,
  OFFICIAL_PLACEHOLDER_STATUSES,
  pickHomeSelectRun,
} from "@contracts/quant";

export {
  isOfficialPlaceholder,
  LEDGER_PLACEHOLDER_KIND,
  OFFICIAL_PLACEHOLDER_STATUSES,
  pickHomeSelectRun,
};

export interface SnapshotReadinessInput {
  /** Official-window final tape exists and is eligible. */
  eligible: boolean;
  got: number;
  expected: number;
  /** Optional: tape looks contaminated / not usable as 09:25 auction. */
  contaminated?: boolean;
  reason?: string;
}

export interface SnapshotReadiness {
  ready: boolean;
  coverage: number;
  got: number;
  expected: number;
  reason: string;
}

/** Whether the homepage「开始筛选」button may run against a stored 09:25 snapshot. */
export function snapshotReadyForSelect(input: SnapshotReadinessInput): SnapshotReadiness {
  const expected = Math.max(0, input.expected);
  const got = Math.max(0, input.got);
  const coverage = expected > 0 ? got / expected : (got > 0 ? 1 : 0);
  if (!input.eligible || got <= 0) {
    return {
      ready: false,
      coverage,
      got,
      expected,
      reason: input.reason ?? "今日官方窗口 09:25 竞价快照尚未入库，后台采集完成前不能开始筛选",
    };
  }
  if (input.contaminated) {
    return {
      ready: false,
      coverage,
      got,
      expected,
      reason: input.reason ?? "已存快照疑似被开盘后行情污染，不能当作 09:25 竞价使用",
    };
  }
  return {
    ready: true,
    coverage,
    got,
    expected,
    reason: input.reason ?? `官方窗口快照已就绪（${got}/${expected || got}）`,
  };
}

export type ExistingOfficialHint = {
  runId: string;
  official: boolean;
  asOf: number;
  status?: string | null;
  kind?: string | null;
} | null | undefined;

/**
 * Auto official write plan. Non-official (shadow / manual) rows must never block the auto ledger.
 * Placeholder official rows (held / skipped / no_tape) must never block a later real pipeline:
 * always demote and rewrite, even when the tape is duplicate or previousGot is null.
 */
export function planAutoOfficialWrite(input: {
  /** Only pass an *official* existing row (or null). Shadow/manual are ignored by the caller. */
  existingOfficial: ExistingOfficialHint;
  duplicate: boolean;
  previousGot: number | null;
  got: number;
  hms: string;
  late: boolean;
  shouldRegenerate: (args: { previousGot: number | null; got: number; hms: string; late: boolean }) => boolean;
}): { action: "write" | "skip" | "regen"; demoteRunId?: string } {
  if (!input.existingOfficial) return { action: "write" };
  // Defensive: if a non-official slipped in, still write.
  if (!input.existingOfficial.official) return { action: "write" };
  // Hold/skip/no_tape placeholders occupy uq_official only as a temporary day marker.
  // A later in-window auto pipeline must always replace them.
  if (isOfficialPlaceholder(input.existingOfficial)) {
    return { action: "regen", demoteRunId: input.existingOfficial.runId };
  }
  if (input.duplicate) return { action: "skip" };
  if (!input.shouldRegenerate({
    previousGot: input.previousGot,
    got: input.got,
    hms: input.hms,
    late: input.late,
  })) {
    return { action: "skip" };
  }
  return { action: "regen", demoteRunId: input.existingOfficial.runId };
}

/** After the official window, a missing real pipeline still needs a day record. */
export function shouldWriteTerminalOfficialLedger(input: {
  late: boolean;
  trigger: "auto" | "manual";
  stage: "live" | "final";
  hasRealOfficial: boolean;
}): boolean {
  return input.trigger === "auto"
    && input.stage === "final"
    && input.late
    && !input.hasRealOfficial;
}

/**
 * When runPipeline hits uq_official duplicate: placeholders must yield so real picks are kept;
 * a finished official row keeps the key (caller returns that runId).
 */
export function resolveOfficialKeyCollision(existing: {
  runId: string;
  status?: string | null;
  kind?: string | null;
} | null | undefined): "demote_and_retry" | "keep_existing" | "none" {
  if (!existing) return "none";
  if (isOfficialPlaceholder(existing)) return "demote_and_retry";
  return "keep_existing";
}

/** Empty-pick / held / skipped official ledger metadata so「没交易」≠「系统没跑」. */
export function officialLedgerMeta(input: {
  pickCount: number;
  coverage: number | null;
  got: number | null;
  expected: number | null;
  strategyVersion: string;
  funnelTail?: string | null;
  degradeDetail?: string | null;
  /** Explicit run outcome when the pipeline did not produce picks (held / skipped / ran-empty). */
  runStatus?: "done" | "held" | "skipped" | "no_tape";
}): {
  emptyPicks: boolean;
  pickCount: number;
  coverage: number | null;
  got: number | null;
  expected: number | null;
  strategyVersion: string;
  reason: string | null;
  runStatus: "done" | "held" | "skipped" | "no_tape";
} {
  const empty = input.pickCount <= 0;
  const runStatus = input.runStatus ?? "done";
  const heldReason = runStatus === "held"
    ? (input.degradeDetail ?? "正式决策 hold：当日未落地选股，但已记入前向账本")
    : runStatus === "skipped"
      ? (input.degradeDetail ?? "官方窗口内跳过选股，已记入前向账本")
      : runStatus === "no_tape"
        ? (input.degradeDetail ?? "无可用竞价行，已记入前向账本")
        : (input.degradeDetail ?? (input.funnelTail ? `漏斗后无候选（末步 ${input.funnelTail}）` : "系统已运行，当日无入选"));
  return {
    emptyPicks: empty,
    pickCount: input.pickCount,
    coverage: input.coverage,
    got: input.got,
    expected: input.expected,
    strategyVersion: input.strategyVersion,
    reason: empty ? heldReason : null,
    runStatus,
  };
}

/**
 * Same quote-contamination rule as shadowRun: enough rows have quote time after 09:25:59.
 * Used by readiness so「开始筛选」does not light up when a click would return empty contaminated picks.
 */
export function isQuoteTimeContaminated(input: {
  rowCount: number;
  lateQuoteCount: number;
  /** Tushare repair tapes are never treated as quote-contaminated for select. */
  src?: string | null;
}): boolean {
  if (input.src === "tushare") return false;
  if (input.rowCount <= 0) return false;
  return input.lateQuoteCount / input.rowCount >= 0.3 && input.lateQuoteCount >= 20;
}

/** Proposal statuses that may enter the human approval action (family-agnostic). */
export const HUMAN_APPROVABLE_STATUSES = ["promotion_pending", "pending"] as const;
export type HumanApprovableStatus = (typeof HUMAN_APPROVABLE_STATUSES)[number];

export function isHumanApprovableStatus(status: string | null | undefined): boolean {
  return status != null && (HUMAN_APPROVABLE_STATUSES as readonly string[]).includes(status);
}
