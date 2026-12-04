/**
 * Server-side builder for §10.3 compare hints (writes into experiment-ledger log_ref).
 * Shared display types live in src/lib/champion-challenger.ts.
 */

import {
  SHADOW_COMPARE_MIN_COVERAGE_DAYS,
  approxFillsFromTicks,
  shadowCoverageFromRange,
  tradeConcentrationFromDaily,
  type ShadowCompareEvidence,
  type ShadowCompareHints,
} from "@/lib/champion-challenger";
import type { TradeTick } from "./independent-recalc";
import type { FoldMetrics, StrictValidationResult } from "./strict-validation";

export {
  SHADOW_COMPARE_MIN_COVERAGE_DAYS,
  approxFillsFromTicks,
  buildChampionChallengerCompare,
  parseCompareHintsFromLogRef,
  shadowCoverageFromRange,
  tradeConcentrationFromDaily,
  type ChampionChallengerCompare,
  type ShadowCompareHints,
} from "@/lib/champion-challenger";

function foldSnapshot(fold: FoldMetrics | null | undefined): ShadowCompareHints["worstInterval"] {
  if (!fold) return null;
  return {
    testFrom: fold.testFrom,
    testTo: fold.testTo,
    totalReturn: fold.totalReturn,
    avgNet: fold.avgNet,
    trades: fold.trades,
    days: fold.days,
  };
}

/** Build compare hints from a strict-validation pack + optional ticks / coverage. */
export function buildShadowCompareHints(opts: {
  validation: StrictValidationResult;
  ticks?: TradeTick[] | null;
  dailyTrades?: Array<{ date: string; trades: number }> | null;
  shadowFrom?: string | null;
  shadowTo?: string | null;
  admissionOk?: boolean;
  extraNotes?: string[];
  requiredCoverageDays?: number;
}): ShadowCompareHints {
  const conc = tradeConcentrationFromDaily(opts.dailyTrades);
  const approx = approxFillsFromTicks(opts.ticks);
  const cover = shadowCoverageFromRange(
    opts.shadowFrom,
    opts.shadowTo,
    opts.requiredCoverageDays ?? SHADOW_COMPARE_MIN_COVERAGE_DAYS,
  );
  const notes: string[] = [...(opts.extraNotes ?? [])];
  notes.push(conc.note);
  notes.push(approx.note);
  notes.push(cover.note);
  if (opts.validation.dsr.evidence === "insufficient") notes.push(opts.validation.dsr.note);
  if (opts.validation.confidenceInterval.evidence === "insufficient") {
    notes.push(opts.validation.confidenceInterval.note);
  }
  if (opts.validation.excessVsBaseline.evidence === "insufficient") {
    notes.push(opts.validation.excessVsBaseline.note);
  }
  if (!opts.validation.ok) notes.push(...opts.validation.reasons);

  const missingCore =
    conc.maxDayShare == null
    || approx.rate == null
    || cover.shadowCoverageDays == null
    || opts.validation.dsr.evidence === "insufficient"
    || !opts.validation.worstFold;

  const evidence: ShadowCompareEvidence = missingCore || !cover.coverageMet ? "insufficient" : "ok";
  if (missingCore) notes.push("对照包存在证据缺口：证据不足时不得晋升");

  const readyForHumanCompare = Boolean(
    opts.admissionOk
    && cover.coverageMet
    && evidence === "ok"
    && opts.validation.ok,
  );

  return {
    worstInterval: foldSnapshot(opts.validation.worstFold),
    mergedAvgNet: opts.validation.merged.avgNet,
    mergedTotalReturn: opts.validation.merged.totalReturn,
    mergedTrades: opts.validation.merged.trades,
    tradeConcentrationMaxDayShare: conc.maxDayShare,
    tradeConcentrationNote: conc.note,
    approxFillCount: approx.count,
    approxFillRate: approx.rate,
    approxFillNote: approx.note,
    shadowFrom: cover.shadowFrom,
    shadowTo: cover.shadowTo,
    shadowCoverageDays: cover.shadowCoverageDays,
    requiredCoverageDays: cover.requiredCoverageDays,
    coverageMet: cover.coverageMet,
    dsr: {
      dsr: opts.validation.dsr.dsr,
      evidence: opts.validation.dsr.evidence,
      note: opts.validation.dsr.note,
      trialAttemptsCounted: opts.validation.dsr.trialAttemptsCounted,
    },
    evidence,
    evidenceNotes: notes,
    readyForHumanCompare,
    signalsImmutable: true,
    autoPromoteClosed: true,
    doesNotTouchOfficial: true,
  };
}
