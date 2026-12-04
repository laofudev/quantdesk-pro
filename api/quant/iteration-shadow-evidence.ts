/**
 * Build real strict-validation + falsification evidence for runIteration shadow admission.
 *
 * Uses research.days + walked params/weights (no stub that always fails).
 * Missing ticks / baseline / neighborhood → evidence insufficient → shadow blocked.
 * Does not invent P&L. Online/offline Q1 features still share q1RawFactors.
 */

import type { CostParams } from "./cost";
import { trialAttemptsForUpcomingAppend } from "./dsr";
import type { ExperimentLedger } from "./experiment-ledger";
import { Q1_PRIORS, type FactorBar } from "./factors";
import {
  researchDailyNetSeries,
  type ResearchDay,
  type WalkForwardResult,
} from "./iteration";
import {
  canEnterShadow,
  falsifyCostDouble,
  falsifyDeterministicReplay,
  falsifyFeatureParity,
  falsifyLookahead,
  falsifyPitContract,
  preregisteredParamNeighborhood,
  requestCandidateShadowTracking,
  runStrictValidation,
  type FalsificationCaseResult,
  type FalsificationSuiteResult,
  type ImmutableExperimentInput,
  type StrictValidationResult,
} from "./strict-validation";
import { falsifyDataMissing, falsifyLabelShuffle, falsifySignalDelay } from "./falsify-research";
import { pitIndustryAsOf, pitStOrNameAsOf } from "./pit-contract";
import { formatResearchPitAuditLines, type ResearchPitAudit } from "./research-pit-audit";
import type { ShadowCompareHints } from "@/lib/champion-challenger";
import { buildShadowCompareHints } from "./shadow-compare";
import { shAt } from "./time";
import type { DataStore } from "./store";
import type { TradeTick } from "./independent-recalc";

/** Split geometry sized for the ~48-day research window used by buildResearch. */
export const ITERATION_SHADOW_SPLIT = {
  schemeName: "iteration_wf_v1",
  trainDays: 12,
  validationDays: 3,
  testDays: 5,
  purgeDays: 1,
  embargoDays: 1,
  finalHoldoutDays: 5,
} as const;

export function buildIterationExperimentInput(opts: {
  days: ResearchDay[];
  walked: WalkForwardResult;
  cost: CostParams;
  reference: { topK: number; minScoreQuantile: number; weights?: Record<string, number> };
  hypothesis: string;
  author: string;
  data_snapshot_id: string;
  /** Optional tick ledger for cost stress / replay; omit → evidence insufficient, no invention. */
  ticks?: TradeTick[];
  /**
   * Ledger trialAttemptsCounted for the upcoming append (includes failures).
   * Missing → DSR evidence=insufficient.
   */
  trialAttemptsCounted?: number | null;
}): ImmutableExperimentInput {
  const weights = opts.walked.weights;
  const proposed = researchDailyNetSeries(opts.days, weights, opts.walked.params.topK, opts.walked.params.minScoreQuantile);
  const refWeights = opts.reference.weights ?? Q1_PRIORS;
  const baseline = researchDailyNetSeries(opts.days, refWeights, opts.reference.topK, opts.reference.minScoreQuantile);
  const specs = preregisteredParamNeighborhood({
    topK: opts.walked.params.topK,
    minScoreQuantile: opts.walked.params.minScoreQuantile,
  });
  const neighbors = specs.neighbors.map((n) => ({
    ...n,
    dailyNet: researchDailyNetSeries(opts.days, weights, n.topK, n.minScoreQuantile),
  }));
  return {
    strategy_family: "q1",
    hypothesis: opts.hypothesis,
    author: opts.author,
    data_snapshot_id: opts.data_snapshot_id,
    cost_version: "effectiveConfig.q1.cost",
    cost: opts.cost,
    random_seed: 0,
    eligibleDates: opts.days.map((d) => d.date),
    skippedNoFinalDates: [],
    dailyNet: proposed,
    ticks: opts.ticks,
    split: { ...ITERATION_SHADOW_SPLIT },
    baselineDailyNet: baseline,
    baselineLabel: "reference",
    paramNeighborhood: { base: specs.base, neighbors },
    trialAttemptsCounted: opts.trialAttemptsCounted ?? null,
  };
}

/**
 * Run falsification for iteration. Without ticks, replay/cost_double are explicit insufficient failures
 * (do not invent ticks). Feature parity uses shared q1RawFactors via online/offline entries.
 * Report §8: signal_delay / label_shuffle / data_missing when research days are provided.
 */
export function runIterationFalsification(opts: {
  store: DataStore;
  decisionDate: string;
  decisionAsOf: number;
  ticks?: TradeTick[];
  cost: CostParams;
  featureSample: { auction: { gap?: number | null; turnover?: number | null; amount?: number | null; price?: number | null }; bars: FactorBar[] };
  researchDays?: ResearchDay[];
  researchWeights?: Record<string, number>;
  researchTopK?: number;
  researchQuantile?: number;
}): FalsificationSuiteResult {
  const cases: FalsificationCaseResult[] = [
    falsifyLookahead(opts.store, opts.decisionDate, opts.decisionAsOf),
    falsifyPitContract(opts.decisionAsOf),
    falsifyFeatureParity(opts.featureSample),
  ];
  if (!opts.ticks?.length) {
    cases.push({
      id: "replay",
      ok: false,
      detail: "证据不足：自迭代研究面板无逐笔 ticks，无法做确定性重放（不编造成交）",
    });
    cases.push({
      id: "cost_double",
      ok: false,
      detail: "证据不足：无逐笔 ticks，无法做成本 2× 复现（不编造）",
    });
  } else {
    cases.push(falsifyDeterministicReplay(opts.ticks, opts.cost));
    cases.push(falsifyCostDouble(opts.ticks, opts.cost));
  }
  if (
    opts.researchDays?.length
    && opts.researchWeights
    && opts.researchTopK != null
    && opts.researchQuantile != null
  ) {
    cases.push(
      falsifySignalDelay(opts.researchDays, opts.researchWeights, opts.researchTopK, opts.researchQuantile),
      falsifyLabelShuffle(opts.researchDays, opts.researchWeights, opts.researchTopK, opts.researchQuantile),
      falsifyDataMissing(opts.researchDays, opts.researchWeights),
    );
  } else {
    cases.push({
      id: "signal_delay",
      ok: false,
      detail: "证据不足：未附带研究日序列，无法做信号延迟反证",
    });
    cases.push({
      id: "label_shuffle",
      ok: false,
      detail: "证据不足：未附带研究日序列，无法做打乱标签反证",
    });
    cases.push({
      id: "data_missing",
      ok: false,
      detail: "证据不足：未附带研究日序列，无法做数据缺失反证",
    });
  }
  const failures = cases.filter((c) => !c.ok).map((c) => `${c.id}: ${c.detail}`);
  return { ok: failures.length === 0, cases, failures };
}

export type IterationShadowAdmissionResult = {
  ok: boolean;
  reason: string;
  validation: StrictValidationResult;
  falsification: FalsificationSuiteResult;
  ledgerRecordId: string | null;
  /** Human-readable why shadow is blocked or allowed. */
  evidenceNotes: string[];
  /** §10.3 Champion／Challenger compare hints (also persisted on ledger log_ref). */
  compareHints: ShadowCompareHints;
};

/**
 * Full shadow-admission evaluation for a Q1 iteration candidate.
 * Never throws for insufficient evidence; caller should still catch unexpected errors.
 */
export function evaluateIterationShadowAdmission(opts: {
  days: ResearchDay[];
  walked: WalkForwardResult;
  cost: CostParams;
  store: DataStore;
  reference: { topK: number; minScoreQuantile: number; weights?: Record<string, number> };
  ledger: ExperimentLedger;
  hypothesis: string;
  author: string;
  data_snapshot_id: string;
  ticks?: TradeTick[];
  /** When set, insufficient / lookahead-blocked PIT audit independently rejects shadow. */
  pitAudit?: ResearchPitAudit | null;
  featureSample?: { auction: { gap?: number | null; turnover?: number | null; amount?: number | null; price?: number | null }; bars: FactorBar[] };
}): IterationShadowAdmissionResult {
  const evidenceNotes: string[] = [
    "在线/离线 Q1 特征仍共享 q1RawFactors（onlineQ1Features / offlineQ1Features），不是两套独立算法对账。",
  ];
  if (!opts.ticks?.length) {
    evidenceNotes.push("缺逐笔 ticks：成本压力 1.5×/2× 与重放反证标证据不足，禁止进入 shadow。");
  } else {
    const missingSell = opts.ticks.filter((t) => t.sellRefSource === "missing" || t.sellRefAmount == null).length;
    evidenceNotes.push(`已附带研究面板还原 ticks=${opts.ticks.length}` + (missingSell ? `（其中 ${missingSell} 笔 sellRef=missing）` : ""));
  }
  // PIT gaps on research path — recorded as insufficient, never backfilled with latest warehouse state.
  if (opts.pitAudit) {
    evidenceNotes.push(...formatResearchPitAuditLines(opts.pitAudit));
  } else {
    const decisionDateForPit = opts.days.at(-1)?.date ?? "2099-01-01";
    evidenceNotes.push(pitIndustryAsOf("research", decisionDateForPit).reason);
    const stGap = pitStOrNameAsOf({ code: "research", decisionDate: decisionDateForPit });
    if ("kind" in stGap) evidenceNotes.push(stGap.reason);
  }
  const trialAttemptsCounted = trialAttemptsForUpcomingAppend(opts.ledger.stats().trialAttemptsCounted);
  const input = buildIterationExperimentInput({
    days: opts.days,
    walked: opts.walked,
    cost: opts.cost,
    reference: opts.reference,
    hypothesis: opts.hypothesis,
    author: opts.author,
    data_snapshot_id: opts.data_snapshot_id,
    ticks: opts.ticks,
    trialAttemptsCounted,
  });
  const validation = runStrictValidation(input);
  if (validation.confidenceInterval.evidence === "insufficient") {
    evidenceNotes.push(validation.confidenceInterval.note);
  }
  if (validation.excessVsBaseline.evidence === "insufficient") {
    evidenceNotes.push(validation.excessVsBaseline.note);
  }
  if (validation.paramNeighborhood.evidence === "insufficient") {
    evidenceNotes.push(validation.paramNeighborhood.note);
  }
  if (validation.dsr.evidence === "insufficient") {
    evidenceNotes.push(validation.dsr.note);
  } else {
    evidenceNotes.push(validation.dsr.note);
  }
  evidenceNotes.push(...validation.reasons);

  const decisionDate = opts.days.at(-1)?.date ?? "2099-01-01";
  const featureSample = opts.featureSample ?? {
    auction: { gap: 0.01, turnover: 0.01, amount: 1e7, price: 10 },
    bars: [{ close: 10, high: 10.2, low: 9.8, amount: 1e7 }],
  };
  const falsification = runIterationFalsification({
    store: opts.store,
    decisionDate,
    decisionAsOf: shAt(decisionDate, "09:26:00"),
    ticks: opts.ticks,
    cost: opts.cost,
    featureSample,
    researchDays: opts.days,
    researchWeights: opts.walked.weights,
    researchTopK: opts.walked.params.topK,
    researchQuantile: opts.walked.params.minScoreQuantile,
  });
  evidenceNotes.push(...falsification.failures);

  const shadowFrom = opts.days[0]?.date ?? null;
  const shadowTo = opts.days.at(-1)?.date ?? null;
  const dailyTrades = researchDailyNetSeries(
    opts.days,
    opts.walked.weights,
    opts.walked.params.topK,
    opts.walked.params.minScoreQuantile,
  ).map((p) => ({ date: p.date, trades: p.trades }));

  const gatePreview = canEnterShadow({ validation, falsification, pitAudit: opts.pitAudit });

  const compareHints = buildShadowCompareHints({
    validation,
    ticks: opts.ticks,
    dailyTrades,
    shadowFrom,
    shadowTo,
    admissionOk: gatePreview.ok,
    extraNotes: evidenceNotes,
  });
  evidenceNotes.push(
    compareHints.readyForHumanCompare
      ? "Champion／Challenger 对照包已达预定覆盖，可供人工批准（不自动晋升）"
      : `Champion／Challenger 对照未就绪：evidence=${compareHints.evidence}；coverageMet=${compareHints.coverageMet}`,
  );

  const admission = requestCandidateShadowTracking({
    validation,
    falsification,
    pitAudit: opts.pitAudit,
    ledger: opts.ledger,
    hypothesis: opts.hypothesis,
    author: opts.author,
    strategy_family: "q1",
    data_snapshot_id: opts.data_snapshot_id,
    cost_version: "effectiveConfig.q1.cost",
    compareHints,
    shadow_from: shadowFrom,
    shadow_to: shadowTo,
  });

  return {
    ok: admission.ok,
    reason: admission.reason,
    validation,
    falsification,
    ledgerRecordId: admission.ledgerRecord?.experiment_id ?? null,
    evidenceNotes,
    compareHints,
  };
}
