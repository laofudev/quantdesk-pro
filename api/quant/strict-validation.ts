/**
 * Stage-2 strict validation (report §10.2 / §8):
 * - Preregistered time splits (reuses walkForwardFolds via buildPreregisteredTimeSplits)
 * - Fold-level + merged metrics, worst interval, cost stress (1× / 1.5× / 2×)
 * - Dates without final are never silently booked as 0 return
 * - Falsification suite must pass before shadow admission
 * - Results append to experiment ledger (failures included); never touches official
 */

import { createHash } from "node:crypto";
import type { CostParams } from "./cost";
import {
  ExperimentLedger,
  type ExperimentAppendInput,
  type ExperimentRecord,
} from "./experiment-ledger";
import {
  hashTickLedger,
  independentRecalcFromTicks,
  type TradeTick,
} from "./independent-recalc";
import {
  buildPreregisteredTimeSplits,
  type PreregisteredFold,
  type PreregisteredSplitConfig,
  type PreregisteredTimeSplits,
} from "./iteration";
import { performanceMetrics, type NavPoint } from "./metrics";
import {
  offlineQ1Features,
  onlineQ1Features,
  Q1_FEATURE_PIPELINE,
  type FactorBar,
  type Q1AuctionFeatures,
} from "./factors";
import {
  computeDeflatedSharpe,
  trialAttemptsForUpcomingAppend,
  type DsrResult,
} from "./dsr";
import type { ShadowCompareHints } from "@/lib/champion-challenger";
import {
  falsifyDataMissing,
  falsifyLabelShuffle,
  falsifySignalDelay,
} from "./falsify-research";
import type { ResearchDay } from "./iteration";
import { exercisePitContractRules } from "./pit-contract";
import { researchPitBlocksShadow, type ResearchPitAudit } from "./research-pit-audit";
import { LookaheadError, pitGuard, type DataStore } from "./store";

export const COST_STRESS_MULTIPLIERS = [1, 1.5, 2] as const;
export type CostStressMultiplier = (typeof COST_STRESS_MULTIPLIERS)[number];

export type EvidenceStatus = "ok" | "insufficient";

export type DailyNetPoint = { date: string; net: number | null; trades: number };

/** Immutable inputs frozen before validation runs. */
export interface ImmutableExperimentInput {
  strategy_family: string;
  hypothesis: string;
  author: string;
  data_snapshot_id: string;
  cost_version: string;
  cost: CostParams;
  code_commit?: string | null;
  factor_version?: string | null;
  random_seed: number;
  /** Eligible dates that had final snapshots. */
  eligibleDates: string[];
  /** Explicitly skipped — must not appear in dailyNet as fabricated 0. */
  skippedNoFinalDates: string[];
  /**
   * Per eligible date: net return when there were accounted trades; null when
   * the day had final but no filled/noBuy book (carry / empty) — not a silent 0 claim.
   */
  dailyNet: DailyNetPoint[];
  /** Optional ticks for cost-stress recalc (preferred when present). */
  ticks?: TradeTick[];
  split: PreregisteredSplitConfig;
  /** B0 / official / reference baseline series for excess (missing → 证据不足). */
  baselineDailyNet?: DailyNetPoint[];
  baselineLabel?: "b0" | "official" | "reference";
  /**
   * Precomputed neighbor runs for parameter neighborhood.
   * Specs without dailyNet → 证据不足；不在此编造收益。
   */
  paramNeighborhood?: {
    base: { topK: number; minScoreQuantile: number };
    neighbors: {
      label: string;
      topK: number;
      minScoreQuantile: number;
      dailyNet?: DailyNetPoint[];
    }[];
  };
  parent_id?: string | null;
  /**
   * Trial attempts for DSR (must include failed trials).
   * Prefer ExperimentLedger.stats().trialAttemptsCounted (+1 if about to append).
   * Missing → DSR evidence=insufficient, dsr=null — never invent a success-only counter.
   */
  trialAttemptsCounted?: number | null;
}

export interface FoldMetrics {
  foldIndex: number;
  testFrom: string;
  testTo: string;
  days: number;
  trades: number;
  totalReturn: number | null;
  maxDD: number | null;
  avgNet: number | null;
  /** null nets on eligible days are omitted — never coerced to 0. */
  omittedNullDays: number;
}

export interface CostStressResult {
  multiplier: CostStressMultiplier;
  totalReturn: number | null;
  maxDD: number | null;
  avgNet: number | null;
  reproducibleHash: string;
}

export interface ConfidenceInterval {
  metric: "avgNet";
  n: number;
  mean: number | null;
  se: number | null;
  low: number | null;
  high: number | null;
  level: number;
  evidence: EvidenceStatus;
  note: string;
}

export interface ExcessVsBaseline {
  baselineLabel: string;
  mergedExcessTotalReturn: number | null;
  mergedExcessAvgNet: number | null;
  worstFoldExcessTotalReturn: number | null;
  evidence: EvidenceStatus;
  note: string;
}

export interface ParamNeighborhoodResult {
  base: { topK: number; minScoreQuantile: number } | null;
  neighbors: {
    label: string;
    topK: number;
    minScoreQuantile: number;
    totalReturn: number | null;
    avgNet: number | null;
    evidence: EvidenceStatus;
  }[];
  /** True when a neighbor swings hard vs base (fragile single-point optimum). */
  sharpPeakSuspected: boolean;
  evidence: EvidenceStatus;
  note: string;
}

export interface StrictValidationResult {
  ok: boolean;
  reasons: string[];
  splits: PreregisteredTimeSplits;
  folds: FoldMetrics[];
  merged: FoldMetrics;
  worstFold: FoldMetrics | null;
  costStress: CostStressResult[];
  confidenceInterval: ConfidenceInterval;
  excessVsBaseline: ExcessVsBaseline;
  paramNeighborhood: ParamNeighborhoodResult;
  /** Deflated Sharpe (report §3.3 / §5). insufficient → dsr=null. */
  dsr: DsrResult;
  shadowAllowed: boolean;
  input_content_hint: string;
}

function scaleCost(cost: CostParams, multiplier: number): CostParams {
  return {
    ...cost,
    commission: cost.commission * multiplier,
    minFee: cost.minFee * multiplier,
    stampSell: cost.stampSell * multiplier,
    transfer: cost.transfer * multiplier,
    slippageTiers: cost.slippageTiers.map((t) => ({ ...t, rate: t.rate * multiplier })),
  };
}

function metricsFromDailyNets(
  points: DailyNetPoint[],
  foldIndex: number,
): FoldMetrics {
  const used = points.filter((p) => p.net != null && Number.isFinite(p.net));
  const omittedNullDays = points.filter((p) => p.net == null).length;
  let nav = 1;
  const curve: NavPoint[] = used.map((p) => {
    nav *= 1 + p.net!;
    return { date: p.date, nav };
  });
  const rets = used.map((p) => p.net!);
  const perf = performanceMetrics(curve, rets);
  return {
    foldIndex,
    testFrom: points[0]?.date ?? "",
    testTo: points.at(-1)?.date ?? "",
    days: used.length,
    trades: used.reduce((sum, p) => sum + p.trades, 0),
    totalReturn: perf.totalReturn,
    maxDD: perf.maxDD,
    avgNet: perf.avgNet,
    omittedNullDays,
  };
}

const CI_MIN_N = 10;

/** Approximate 95% CI on mean daily net; small n → 证据不足 (no fabricated interval). */
export function meanConfidenceInterval(values: number[], level = 0.95): ConfidenceInterval {
  const finite = values.filter((v) => Number.isFinite(v));
  const n = finite.length;
  if (n < CI_MIN_N) {
    return {
      metric: "avgNet", n, mean: n ? finite.reduce((a, b) => a + b, 0) / n : null,
      se: null, low: null, high: null, level, evidence: "insufficient",
      note: `样本外日均净收益置信区间需要至少 ${CI_MIN_N} 个有收益交易日，当前 n=${n}，证据不足`,
    };
  }
  const mean = finite.reduce((a, b) => a + b, 0) / n;
  const variance = finite.reduce((sum, v) => sum + (v - mean) ** 2, 0) / (n - 1);
  const se = Math.sqrt(variance / n);
  // Normal approx z≈1.96 for 95%; not a promise of coverage with short finance samples.
  const z = level >= 0.99 ? 2.576 : 1.96;
  return {
    metric: "avgNet", n, mean, se,
    low: mean - z * se, high: mean + z * se, level, evidence: "ok",
    note: `${(level * 100).toFixed(0)}% 正态近似区间（n=${n}）；金融小样本下仅作诊断`,
  };
}

export function excessVsBaseline(
  proposed: DailyNetPoint[],
  baseline: DailyNetPoint[] | undefined,
  baselineLabel: string,
  folds: FoldMetrics[],
): ExcessVsBaseline {
  if (!baseline?.length) {
    return {
      baselineLabel, mergedExcessTotalReturn: null, mergedExcessAvgNet: null,
      worstFoldExcessTotalReturn: null, evidence: "insufficient",
      note: "未提供 B0/official 基准逐日净收益，相对超额证据不足（不编造）",
    };
  }
  const baseByDate = new Map(baseline.filter((p) => p.net != null).map((p) => [p.date, p.net!]));
  const paired: number[] = [];
  let propNav = 1;
  let baseNav = 1;
  let pairedDays = 0;
  for (const p of proposed) {
    if (p.net == null || !Number.isFinite(p.net)) continue;
    const b = baseByDate.get(p.date);
    if (b == null || !Number.isFinite(b)) continue;
    paired.push(p.net - b);
    propNav *= 1 + p.net;
    baseNav *= 1 + b;
    pairedDays += 1;
  }
  if (pairedDays < 5) {
    return {
      baselineLabel, mergedExcessTotalReturn: null, mergedExcessAvgNet: null,
      worstFoldExcessTotalReturn: null, evidence: "insufficient",
      note: `与基准可对齐的交易日仅 ${pairedDays}，相对超额证据不足`,
    };
  }
  const mergedExcessTotalReturn = propNav / baseNav - 1;
  const mergedExcessAvgNet = paired.reduce((a, b) => a + b, 0) / paired.length;
  let worstFoldExcessTotalReturn: number | null = null;
  for (const fold of folds) {
    if (fold.totalReturn == null) continue;
    const foldDates = new Set(
      proposed.filter((p) => p.date >= fold.testFrom && p.date <= fold.testTo).map((p) => p.date),
    );
    let pNav = 1;
    let bNav = 1;
    let n = 0;
    for (const date of foldDates) {
      const pr = proposed.find((x) => x.date === date)?.net;
      const br = baseByDate.get(date);
      if (pr == null || br == null) continue;
      pNav *= 1 + pr;
      bNav *= 1 + br;
      n += 1;
    }
    if (n < 2) continue;
    const excess = pNav / bNav - 1;
    if (worstFoldExcessTotalReturn == null || excess < worstFoldExcessTotalReturn) {
      worstFoldExcessTotalReturn = excess;
    }
  }
  return {
    baselineLabel,
    mergedExcessTotalReturn,
    mergedExcessAvgNet,
    worstFoldExcessTotalReturn,
    evidence: "ok",
    note: `相对 ${baselineLabel}：合并超额总收益与日均超额；最差 fold 超额已列出`,
  };
}

/** Preregistered neighbor specs around a Q1-like param point (does not invent P&L). */
export function preregisteredParamNeighborhood(base: { topK: number; minScoreQuantile: number }) {
  const topKs = [...new Set([base.topK, Math.max(4, base.topK - 4), Math.min(12, base.topK + 4)])]
    .filter((k) => k === 4 || k === 8 || k === 12);
  const quants = [...new Set([
    base.minScoreQuantile,
    Math.max(0.5, Math.round((base.minScoreQuantile - 0.1) * 10) / 10),
    Math.min(0.95, Math.round((base.minScoreQuantile + 0.1) * 10) / 10),
  ])];
  const neighbors: { label: string; topK: number; minScoreQuantile: number }[] = [];
  for (const topK of topKs) {
    for (const minScoreQuantile of quants) {
      if (topK === base.topK && minScoreQuantile === base.minScoreQuantile) continue;
      neighbors.push({
        label: `topK=${topK}|q=${minScoreQuantile}`,
        topK,
        minScoreQuantile,
      });
    }
  }
  return { base, neighbors };
}

export function evaluateParamNeighborhood(
  spec: ImmutableExperimentInput["paramNeighborhood"],
): ParamNeighborhoodResult {
  if (!spec) {
    return {
      base: null, neighbors: [], sharpPeakSuspected: false, evidence: "insufficient",
      note: "未提供参数邻域预注册结果，证据不足（不编造邻域收益）",
    };
  }
  const neighbors = spec.neighbors.map((n) => {
    if (!n.dailyNet?.length) {
      return {
        label: n.label, topK: n.topK, minScoreQuantile: n.minScoreQuantile,
        totalReturn: null, avgNet: null, evidence: "insufficient" as const,
      };
    }
    const m = metricsFromDailyNets(n.dailyNet, -1);
    return {
      label: n.label, topK: n.topK, minScoreQuantile: n.minScoreQuantile,
      totalReturn: m.totalReturn, avgNet: m.avgNet, evidence: "ok" as const,
    };
  });
  const withData = neighbors.filter((n) => n.evidence === "ok" && n.totalReturn != null);
  if (!withData.length) {
    return {
      base: spec.base, neighbors, sharpPeakSuspected: false, evidence: "insufficient",
      note: "邻域规格已登记但缺少各扰动点的逐日净收益，证据不足",
    };
  }
  const returns = withData.map((n) => n.totalReturn!);
  const span = Math.max(...returns) - Math.min(...returns);
  const sharpPeakSuspected = span > 0.15;
  return {
    base: spec.base,
    neighbors,
    sharpPeakSuspected,
    evidence: "ok",
    note: sharpPeakSuspected
      ? `邻域总收益跨度 ${(span * 100).toFixed(1)}% ，疑似尖锐单点最优`
      : `已评估 ${withData.length} 个邻域点；跨度 ${(span * 100).toFixed(1)}%`,
  };
}

function assertNoSilentZeroForSkipped(
  input: ImmutableExperimentInput,
): string[] {
  const reasons: string[] = [];
  const skipped = new Set(input.skippedNoFinalDates);
  for (const row of input.dailyNet) {
    if (skipped.has(row.date)) {
      reasons.push(`无 final 日期 ${row.date} 出现在 dailyNet 中；禁止把缺 final 记成收益样本`);
    }
  }
  for (const date of input.eligibleDates) {
    if (skipped.has(date)) {
      reasons.push(`日期 ${date} 同时出现在 eligibleDates 与 skippedNoFinalDates`);
    }
  }
  return reasons;
}

/**
 * Run strict validation on immutable experiment inputs.
 * Does not write official / config_history / activeStrategy.
 */
export function runStrictValidation(input: ImmutableExperimentInput): StrictValidationResult {
  const reasons = assertNoSilentZeroForSkipped(input);
  const splits = buildPreregisteredTimeSplits(input.eligibleDates, input.split);
  if (!splits.folds.length) {
    reasons.push("预注册切分未能形成任何 fold（样本不足）");
  }
  const byDate = new Map(input.dailyNet.map((d) => [d.date, d]));
  const folds: FoldMetrics[] = [];
  for (const fold of splits.folds) {
    const points = fold.test.map((date) => {
      const row = byDate.get(date);
      if (!row) {
        // Eligible calendar day missing from dailyNet → treat as null (not 0).
        return { date, net: null, trades: 0 };
      }
      return row;
    });
    folds.push(metricsFromDailyNets(points, fold.foldIndex));
  }
  const mergedPoints = splits.folds.flatMap((fold) => fold.test.map((date) => byDate.get(date) ?? { date, net: null, trades: 0 }));
  const merged = metricsFromDailyNets(mergedPoints, -1);
  let worstFold: FoldMetrics | null = null;
  for (const fold of folds) {
    if (fold.totalReturn == null) continue;
    if (!worstFold || worstFold.totalReturn == null || fold.totalReturn < worstFold.totalReturn) {
      worstFold = fold;
    }
  }

  const costStress: CostStressResult[] = [];
  if (input.ticks?.length) {
    for (const multiplier of COST_STRESS_MULTIPLIERS) {
      const scaled = scaleCost(input.cost, multiplier);
      const a = independentRecalcFromTicks(input.ticks, scaled, {
        calendarDates: input.eligibleDates,
        emptyDayPolicy: "carry_flat",
      });
      const b = independentRecalcFromTicks(input.ticks, scaled, {
        calendarDates: input.eligibleDates,
        emptyDayPolicy: "carry_flat",
      });
      const hashA = hashTickLedger(input.ticks) + ":" + JSON.stringify({
        total: a.metrics.totalReturn, maxDD: a.metrics.maxDD, avg: a.metrics.avgNet, m: multiplier,
      });
      const hashB = hashTickLedger(input.ticks) + ":" + JSON.stringify({
        total: b.metrics.totalReturn, maxDD: b.metrics.maxDD, avg: b.metrics.avgNet, m: multiplier,
      });
      if (hashA !== hashB) reasons.push(`成本 ${multiplier}× 重算两次结果不一致`);
      costStress.push({
        multiplier,
        totalReturn: a.metrics.totalReturn,
        maxDD: a.metrics.maxDD,
        avgNet: a.metrics.avgNet,
        reproducibleHash: createHash("sha256").update(hashA).digest("hex").slice(0, 16),
      });
    }
  } else {
    // Without ticks, still record baseline series stress as "not available" marker hashes.
    for (const multiplier of COST_STRESS_MULTIPLIERS) {
      costStress.push({
        multiplier,
        totalReturn: multiplier === 1 ? merged.totalReturn : null,
        maxDD: multiplier === 1 ? merged.maxDD : null,
        avgNet: multiplier === 1 ? merged.avgNet : null,
        reproducibleHash: createHash("sha256").update(`no-ticks|${multiplier}|${merged.totalReturn}`).digest("hex").slice(0, 16),
      });
    }
    if (COST_STRESS_MULTIPLIERS.some((m) => m !== 1)) {
      reasons.push("缺少逐笔 ticks，无法做 1.5×/2× 成本压力重算（仅记录 1× 合并结果）");
    }
  }

  const oosNets = mergedPoints
    .filter((p) => p.net != null && Number.isFinite(p.net))
    .map((p) => p.net!);
  const confidenceInterval = meanConfidenceInterval(oosNets);
  const excessVsBaselineResult = excessVsBaseline(
    mergedPoints,
    input.baselineDailyNet,
    input.baselineLabel ?? "b0",
    folds,
  );
  const paramNeighborhood = evaluateParamNeighborhood(input.paramNeighborhood);
  // CI / excess "insufficient" is reported on the result; do not invent numbers.
  // Hard-fail only when the caller claimed baseline / neighborhood but data cannot support it.
  if (input.paramNeighborhood && paramNeighborhood.evidence === "insufficient") {
    reasons.push(paramNeighborhood.note);
  }
  if (input.baselineDailyNet && excessVsBaselineResult.evidence === "insufficient") {
    reasons.push(excessVsBaselineResult.note);
  }

  const dsr = computeDeflatedSharpe({
    returns: oosNets,
    trialAttemptsCounted: input.trialAttemptsCounted,
  });
  if (dsr.evidence === "insufficient") {
    // Soft note only — DSR insufficient is evidence status, not a fabricated hard-fail gate.
    // Callers still persist the result (dsr=null) on the evidence pack / ledger.
  }

  const input_content_hint = createHash("sha256").update(JSON.stringify({
    strategy_family: input.strategy_family,
    data_snapshot_id: input.data_snapshot_id,
    cost_version: input.cost_version,
    split: input.split,
    seed: input.random_seed,
    eligible: input.eligibleDates,
    skipped: input.skippedNoFinalDates,
  })).digest("hex").slice(0, 16);

  const ok = reasons.length === 0 && folds.length > 0;
  return {
    ok,
    reasons,
    splits,
    folds,
    merged,
    worstFold,
    costStress,
    confidenceInterval,
    excessVsBaseline: excessVsBaselineResult,
    paramNeighborhood,
    dsr,
    shadowAllowed: ok,
    input_content_hint,
  };
}

/** Shadow admission: falsification + strict validation + optional research PIT audit. Never writes official. */
export function canEnterShadow(opts: {
  validation: StrictValidationResult;
  falsification: FalsificationSuiteResult;
  /** Research-path PIT audit — insufficient / lookahead blocked → reject candidate shadow. */
  pitAudit?: ResearchPitAudit | null;
}): { ok: true } | { ok: false; reason: string } {
  if (opts.pitAudit) {
    const pitGate = researchPitBlocksShadow(opts.pitAudit);
    if (pitGate.blocked) return { ok: false, reason: pitGate.reason };
  }
  if (!opts.falsification.ok) {
    return { ok: false, reason: `反证测试未通过：${opts.falsification.failures.join("；")}` };
  }
  if (!opts.validation.ok || !opts.validation.shadowAllowed) {
    return { ok: false, reason: `严格验证未通过：${opts.validation.reasons.join("；") || "shadowAllowed=false"}` };
  }
  return { ok: true };
}

/**
 * Request to put a research candidate into shadow tracking.
 * Wired from runIteration / candidate shadow paths — not from diagnostic B0 影子重跑.
 * Failures append to the experiment ledger; never touches official / config_history.
 */
export function requestCandidateShadowTracking(opts: {
  validation: StrictValidationResult;
  falsification: FalsificationSuiteResult;
  pitAudit?: ResearchPitAudit | null;
  ledger?: ExperimentLedger;
  hypothesis: string;
  author: string;
  strategy_family: string;
  data_snapshot_id?: string | null;
  cost_version?: string | null;
  parent_id?: string | null;
  /** Optional §10.3 compare hints (worst interval / concentration / approx / coverage). */
  compareHints?: ShadowCompareHints | null;
  shadow_from?: string | null;
  shadow_to?: string | null;
}): { ok: true; reason: string; ledgerRecord: ExperimentRecord | null } | { ok: false; reason: string; ledgerRecord: ExperimentRecord | null } {
  const gate = canEnterShadow({
    validation: opts.validation,
    falsification: opts.falsification,
    pitAudit: opts.pitAudit,
  });
  const ledger = opts.ledger;
  let ledgerRecord: ExperimentRecord | null = null;
  if (ledger) {
    const pitBlocked = opts.pitAudit ? researchPitBlocksShadow(opts.pitAudit) : { blocked: false as const };
    ledgerRecord = ledger.append({
      parent_id: opts.parent_id ?? null,
      hypothesis: opts.hypothesis,
      author: opts.author,
      strategy_family: opts.strategy_family,
      data_snapshot_id: opts.data_snapshot_id ?? null,
      cost_version: opts.cost_version ?? null,
      split_scheme: opts.validation.splits.split_scheme,
      purge_embargo: opts.validation.splits.purge_embargo,
      status: gate.ok ? "shadow" : "failed",
      error_type: gate.ok
        ? null
        : (pitBlocked.blocked ? "pit_contract_quality_failed" : "shadow_admission_blocked"),
      reject_reason: gate.ok ? null : ("reason" in gate ? gate.reason : null),
      shadow_from: opts.shadow_from ?? opts.compareHints?.shadowFrom ?? null,
      shadow_to: opts.shadow_to ?? opts.compareHints?.shadowTo ?? null,
      log_ref: JSON.stringify({
        shadowAdmission: gate,
        pitAudit: opts.pitAudit
          ? {
            evidence: opts.pitAudit.evidence,
            unverifiableScopes: opts.pitAudit.unverifiableScopes,
            stats: opts.pitAudit.stats,
            changesOfficialDecide: false,
            changesResearchLabels: false,
          }
          : null,
        worstFold: opts.validation.worstFold,
        confidenceInterval: opts.validation.confidenceInterval,
        excessVsBaseline: opts.validation.excessVsBaseline,
        paramNeighborhood: opts.validation.paramNeighborhood,
        dsr: opts.validation.dsr,
        compareHints: opts.compareHints ?? null,
        falsification: opts.falsification.cases,
        does_not_touch_official: true,
        auto_promote_closed: true,
      }),
      started_at: new Date().toISOString(),
      ended_at: new Date().toISOString(),
    });
    ledger.assertResearchOnly();
  }
  if (!gate.ok) {
    return { ok: false, reason: gate.reason, ledgerRecord };
  }
  return {
    ok: true,
    reason: "PIT／反证／严格验证通过，允许候选进入 shadow 跟踪（不计 official，不自动晋升）",
    ledgerRecord,
  };
}

/** Placeholder used by iteration when no strict-validation package was attached. */
export function evidenceInsufficientFalsification(detail: string): FalsificationSuiteResult {
  return {
    ok: false,
    cases: [{ id: "replay", ok: false, detail }],
    failures: [detail],
  };
}

/** Final holdout may be opened only once per frozen candidate input hash. */
export class FinalHoldoutGuard {
  private openedForHash: string | null = null;

  peek(): string | null {
    return this.openedForHash;
  }

  open(candidateInputHash: string): { ok: true } | { ok: false; reason: string } {
    if (this.openedForHash == null) {
      this.openedForHash = candidateInputHash;
      return { ok: true };
    }
    if (this.openedForHash === candidateInputHash) {
      return { ok: false, reason: "最终留出区间已对该候选打开过；不得重复打开同一留出。" };
    }
    return {
      ok: false,
      reason: "最终留出已对另一候选打开。若修改候选，须产生新版本并重新积累验证，不得继续把该区间称为未见数据。",
    };
  }
}

export interface FalsificationCaseResult {
  id:
    | "lookahead"
    | "replay"
    | "cost_double"
    | "feature_parity"
    | "pit_contract"
    | "signal_delay"
    | "label_shuffle"
    | "data_missing";
  ok: boolean;
  detail: string;
}

export interface FalsificationSuiteResult {
  ok: boolean;
  cases: FalsificationCaseResult[];
  failures: string[];
}

/** Deliberate future read through pitGuard must throw LookaheadError. */
export function falsifyLookahead(store: DataStore, decisionDate: string, decisionAsOf: number): FalsificationCaseResult {
  const guarded = pitGuard(store, decisionAsOf, decisionDate);
  try {
    // Intentionally request bars ending after the decision date.
    void guarded.bars("600000.SH", { endExclusive: "2099-01-01", n: 5 });
    return { id: "lookahead", ok: false, detail: "请求决策日后数据未抛出 LookaheadError" };
  } catch (error) {
    if (error instanceof LookaheadError) {
      return { id: "lookahead", ok: true, detail: error.message };
    }
    return { id: "lookahead", ok: false, detail: `抛出了非 LookaheadError：${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * PIT data-contract falsification: future available_time must block;
 * missing available_time must be insufficient/unverifiable (no silent repair).
 * Does not invent ticks or rewrite official 09:26.
 */
export function falsifyPitContract(decisionAsOf: number): FalsificationCaseResult {
  const exercise = exercisePitContractRules(decisionAsOf);
  return {
    id: "pit_contract",
    ok: exercise.ok,
    detail: exercise.ok
      ? `PIT 契约自检通过：${exercise.details.join("；")}`
      : `PIT 契约自检失败：${exercise.failures.join("；")}`,
  };
}

/** Same ticks + cost → identical signals/trades/summary hash twice. */
export function falsifyDeterministicReplay(ticks: TradeTick[], cost: CostParams, calendarDates?: string[]): FalsificationCaseResult {
  const a = independentRecalcFromTicks(ticks, cost, { calendarDates, emptyDayPolicy: calendarDates?.length ? "carry_flat" : "omit" });
  const b = independentRecalcFromTicks(ticks, cost, { calendarDates, emptyDayPolicy: calendarDates?.length ? "carry_flat" : "omit" });
  const pack = (r: typeof a) => JSON.stringify({
    trades: r.trades.map((t) => ({ d: t.date, c: t.code, n: t.netRet, g: t.grossRet })),
    daily: r.daily,
    metrics: r.metrics,
  });
  const same = pack(a) === pack(b) && hashTickLedger(ticks) === hashTickLedger(ticks);
  return {
    id: "replay",
    ok: same,
    detail: same ? `重放一致 hash=${hashTickLedger(ticks)}` : "两次重放信号/逐笔/汇总不一致",
  };
}

/** Cost ×2 result is reproducible across two runs. */
export function falsifyCostDouble(ticks: TradeTick[], cost: CostParams, calendarDates?: string[]): FalsificationCaseResult {
  const doubled = scaleCost(cost, 2);
  const a = independentRecalcFromTicks(ticks, doubled, { calendarDates, emptyDayPolicy: calendarDates?.length ? "carry_flat" : "omit" });
  const b = independentRecalcFromTicks(ticks, doubled, { calendarDates, emptyDayPolicy: calendarDates?.length ? "carry_flat" : "omit" });
  const same = JSON.stringify(a.metrics) === JSON.stringify(b.metrics)
    && JSON.stringify(a.trades.map((t) => t.netRet)) === JSON.stringify(b.trades.map((t) => t.netRet));
  return {
    id: "cost_double",
    ok: same,
    detail: same
      ? `成本 2× 可复现 totalReturn=${a.metrics.totalReturn}`
      : "成本 2× 两次结果不一致",
  };
}

const FEATURE_PARITY_EPS = 1e-12;

/**
 * Offline vs online feature path must match within agreed precision.
 * Today both entry points share q1RawFactors — this is documented, not disguised as two algorithms.
 */
export function falsifyFeatureParity(
  sample: { auction: Q1AuctionFeatures; bars: FactorBar[] },
  eps = FEATURE_PARITY_EPS,
): FalsificationCaseResult {
  const offline = offlineQ1Features(sample.auction, sample.bars);
  const online = onlineQ1Features(sample.auction, sample.bars);
  const keys = Object.keys(offline) as (keyof typeof offline)[];
  for (const key of keys) {
    const a = offline[key];
    const b = online[key];
    if (a == null && b == null) continue;
    if (a == null || b == null || Math.abs(a - b) > eps) {
      return { id: "feature_parity", ok: false, detail: `因子 ${key} 离线/在线不一致：${a} vs ${b}` };
    }
  }
  return {
    id: "feature_parity",
    ok: true,
    detail: `入口 ${Q1_FEATURE_PIPELINE.offlineEntry} vs ${Q1_FEATURE_PIPELINE.onlineEntry} 在精度 ${eps} 内一致；共享核心=${Q1_FEATURE_PIPELINE.sharedCore}（${Q1_FEATURE_PIPELINE.note}）`,
  };
}

export function runFalsificationSuite(opts: {
  store: DataStore;
  decisionDate: string;
  decisionAsOf: number;
  ticks: TradeTick[];
  cost: CostParams;
  calendarDates?: string[];
  featureSample: { auction: Q1AuctionFeatures; bars: FactorBar[] };
  /** Research panel for §8 signal_delay / label_shuffle / data_missing. */
  researchDays?: ResearchDay[];
  researchWeights?: Record<string, number>;
  researchTopK?: number;
  researchQuantile?: number;
}): FalsificationSuiteResult {
  const cases: FalsificationCaseResult[] = [
    falsifyLookahead(opts.store, opts.decisionDate, opts.decisionAsOf),
    falsifyPitContract(opts.decisionAsOf),
    falsifyDeterministicReplay(opts.ticks, opts.cost, opts.calendarDates),
    falsifyCostDouble(opts.ticks, opts.cost, opts.calendarDates),
    falsifyFeatureParity(opts.featureSample),
  ];
  // Research-candidate path attaches the panel; diagnostic/legacy callers omit → skip (not invent).
  if (opts.researchDays?.length && opts.researchWeights && opts.researchTopK != null && opts.researchQuantile != null) {
    cases.push(
      falsifySignalDelay(opts.researchDays, opts.researchWeights, opts.researchTopK, opts.researchQuantile),
      falsifyLabelShuffle(opts.researchDays, opts.researchWeights, opts.researchTopK, opts.researchQuantile),
      falsifyDataMissing(opts.researchDays, opts.researchWeights),
    );
  }
  const failures = cases.filter((c) => !c.ok).map((c) => `${c.id}: ${c.detail}`);
  return { ok: failures.length === 0, cases, failures };
}

/**
 * Resolve DSR for an evidence pack using ledger trialAttemptsCounted (includes failures).
 * Recomputes when input omitted trials so the persisted result always carries a DSR field.
 */
export function resolveValidationDsr(
  validation: StrictValidationResult,
  opts: {
    returns: Array<number | null | undefined>;
    trialAttemptsCounted: number | null;
  },
): DsrResult {
  if (
    validation.dsr.evidence === "ok"
    && validation.dsr.trialAttemptsCounted != null
    && opts.trialAttemptsCounted != null
    && validation.dsr.trialAttemptsCounted === opts.trialAttemptsCounted
  ) {
    return validation.dsr;
  }
  return computeDeflatedSharpe({
    returns: opts.returns,
    trialAttemptsCounted: opts.trialAttemptsCounted,
  });
}

/** Append validation (or failure) to the experiment ledger — append-only, research-only. */
export function appendValidationToLedger(
  ledger: ExperimentLedger,
  input: ImmutableExperimentInput,
  validation: StrictValidationResult,
  extra?: { falsification?: FalsificationSuiteResult; log_ref?: string | null },
): ExperimentRecord {
  const status = validation.ok && (extra?.falsification?.ok ?? true) ? "succeeded" : "failed";
  // Prefer caller-supplied count; else ledger total + this append (includes prior failures).
  const trialAttemptsCounted = input.trialAttemptsCounted != null && Number.isFinite(input.trialAttemptsCounted)
    ? Math.floor(input.trialAttemptsCounted)
    : trialAttemptsForUpcomingAppend(ledger.stats().trialAttemptsCounted);
  // Same OOS window as runStrictValidation (fold test dates only — not full dailyNet).
  const oosDateSet = new Set(validation.splits.folds.flatMap((fold) => fold.test));
  const oosReturns = input.dailyNet
    .filter((p) => oosDateSet.has(p.date))
    .map((p) => p.net);
  const dsr = resolveValidationDsr(validation, {
    returns: oosReturns,
    trialAttemptsCounted,
  });
  // Keep the evidence pack object in sync for callers that reuse `validation` after append.
  validation.dsr = dsr;

  const payload: ExperimentAppendInput = {
    parent_id: input.parent_id ?? null,
    hypothesis: input.hypothesis,
    author: input.author,
    strategy_family: input.strategy_family,
    code_commit: input.code_commit ?? null,
    data_snapshot_id: input.data_snapshot_id,
    factor_version: input.factor_version ?? null,
    cost_version: input.cost_version,
    random_seed: input.random_seed,
    split_scheme: validation.splits.split_scheme,
    purge_embargo: validation.splits.purge_embargo,
    predetermined_thresholds: JSON.stringify({
      cost_stress: [...COST_STRESS_MULTIPLIERS],
      final_holdout_days: input.split.finalHoldoutDays,
    }),
    baseline_version: null,
    search_space: null,
    status,
    error_type: status === "failed" ? "strict_validation_or_falsification" : null,
    trades_ref: input.ticks?.length ? `ticks:${hashTickLedger(input.ticks)}` : null,
    daily_nav_ref: `eligible:${input.eligibleDates.length}|skipped_no_final:${input.skippedNoFinalDates.length}`,
    log_ref: extra?.log_ref ?? JSON.stringify({
      ok: validation.ok,
      reasons: validation.reasons,
      worstFold: validation.worstFold,
      merged: validation.merged,
      costStress: validation.costStress,
      confidenceInterval: validation.confidenceInterval,
      excessVsBaseline: validation.excessVsBaseline,
      paramNeighborhood: validation.paramNeighborhood,
      dsr,
      trialAttemptsCounted,
      falsification: extra?.falsification?.cases ?? null,
      shadowAllowed: false, // never auto-admit via ledger append alone
    }),
    started_at: new Date().toISOString(),
    ended_at: new Date().toISOString(),
  };
  const record = ledger.append(payload);
  ledger.assertResearchOnly();
  return record;
}

export function summarizeFold(fold: PreregisteredFold): string {
  return `fold${fold.foldIndex}: train ${fold.train[0]}→${fold.train.at(-1)} / val ${fold.validation[0] ?? "—"}→${fold.validation.at(-1) ?? "—"} / test ${fold.test[0]}→${fold.test.at(-1)}`;
}
