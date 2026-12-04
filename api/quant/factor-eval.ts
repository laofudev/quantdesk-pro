/**
 * Minimal factor evaluation (report Stage 2).
 *
 * On the same research day panel (factors + fwdNet):
 *   RankIC, ICIR, quintile cost-after returns, coverage, approx turnover,
 *   vs equal-weight cross-section baseline.
 *
 * This is factor evaluation — not new factor mining, not an AI research agent.
 * Online/offline Q1 features still share q1RawFactors.
 * Insufficient labels/samples → evidence=insufficient; never invent IC or returns.
 */

import { mean, Q1_FEATURE_PIPELINE, Q1_PRIORS, rankIC } from "./factors";
import type { ResearchDay } from "./iteration";
import type { ExperimentLedger } from "./experiment-ledger";

export type FactorEvalEvidence = "ok" | "insufficient";

export const FACTOR_EVAL_DEFAULTS = {
  /** rankIC() already requires ≥30 cross-section pairs per day. */
  minIcDays: 10,
  /** Quintile needs enough labeled names per day. */
  minLayerNames: 25,
  nQuantiles: 5,
  note: "因子评估最小版：同一研究日序列上算 RankIC / ICIR / 五档成本后收益 / 覆盖率 / 换手近似，并与等权截面基准比较。不是新因子挖掘，不接入 AI 研究代理。",
  featurePipeline: Q1_FEATURE_PIPELINE,
} as const;

/** Map FACTOR_REGISTRY dotted ids → Q1 short keys used in research.days. */
export const REGISTRY_TO_Q1: Record<string, string> = {
  "auction.gap": "gap",
  "auction.turnover": "turnover",
  "auction.amtToPrev": "amtToPrev",
  "pv.maSpread": "maSpread",
  "pv.ret20": "ret20",
  "pv.amp20": "amp20",
  "risk.distHigh20": "distHigh",
};

export interface FactorMetricRow {
  factorId: string;
  /** Daily RankIC samples that passed the ≥30-pair gate. */
  icDays: number;
  rankIcMean: number | null;
  icIR: number | null;
  tStat: number | null;
  /** Mean cross-sectional coverage of non-null factor values. */
  coverage: number | null;
  /** Mean day-to-day turnover of top quintile membership (0–1). */
  turnoverApprox: number | null;
  /** Quintile mean fwdNet (already cost-adjusted in research labels), Q1=low … Qn=high. */
  layerAvgNet: (number | null)[];
  /** Top − bottom quintile (Qn − Q1). */
  longShortAvgNet: number | null;
  /** Equal-weight labeled fwdNet mean (same days). */
  baselineAvgNet: number | null;
  /** Top quintile − baseline. */
  excessVsBaseline: number | null;
  evidence: FactorEvalEvidence;
  note: string;
}

export interface FactorEvalResult {
  ok: boolean;
  evidence: FactorEvalEvidence;
  reasons: string[];
  days: number;
  labeledDays: number;
  factorIds: string[];
  factors: FactorMetricRow[];
  /** Same panel mean RankIC as walked.rankIc (for cross-check; not a second formula). */
  rankIcMeanById: Record<string, number | null>;
  note: string;
  featureParityNote: string;
}

function sampleStd(values: number[]): number | null {
  if (values.length < 2) return null;
  const avg = mean(values);
  if (avg == null) return null;
  const variance = values.reduce((sum, v) => sum + (v - avg) ** 2, 0) / (values.length - 1);
  return Math.sqrt(variance);
}

function dailyRankIcs(days: ResearchDay[], factorIds: string[]): Record<string, number[]> {
  const out: Record<string, number[]> = {};
  for (const id of factorIds) out[id] = [];
  for (const day of days) {
    const forward = new Map(
      day.rows.filter((row) => row.fwdNet != null && Number.isFinite(row.fwdNet)).map((row) => [row.code, row.fwdNet!]),
    );
    for (const id of factorIds) {
      const factor = new Map(
        day.rows.filter((row) => row.factors[id] != null && Number.isFinite(row.factors[id]!)).map((row) => [row.code, row.factors[id]!]),
      );
      const ic = rankIC(factor, forward);
      if (ic != null) out[id]!.push(ic);
    }
  }
  return out;
}

function dayCoverage(day: ResearchDay, factorId: string): number | null {
  if (!day.rows.length) return null;
  const hit = day.rows.filter((row) => row.factors[factorId] != null && Number.isFinite(row.factors[factorId]!)).length;
  return hit / day.rows.length;
}

function labeledRows(day: ResearchDay, factorId: string) {
  return day.rows.filter(
    (row) =>
      row.fwdNet != null && Number.isFinite(row.fwdNet)
      && row.factors[factorId] != null && Number.isFinite(row.factors[factorId]!),
  );
}

/** Split labeled rows into nQuantiles by factor ascending; return per-bucket mean fwdNet. */
function dayQuantileMeans(
  day: ResearchDay,
  factorId: string,
  nQuantiles: number,
  minNames: number,
): { layers: (number | null)[]; topCodes: string[]; baseline: number | null } | null {
  const rows = labeledRows(day, factorId).sort((a, b) => (a.factors[factorId]! - b.factors[factorId]!));
  if (rows.length < minNames) return null;
  const baseline = mean(rows.map((r) => r.fwdNet!));
  const layers: (number | null)[] = [];
  const topCodes: string[] = [];
  for (let q = 0; q < nQuantiles; q++) {
    const start = Math.floor((q * rows.length) / nQuantiles);
    const end = Math.floor(((q + 1) * rows.length) / nQuantiles);
    const bucket = rows.slice(start, end);
    layers.push(bucket.length ? mean(bucket.map((r) => r.fwdNet!)) : null);
    if (q === nQuantiles - 1) topCodes.push(...bucket.map((r) => r.code));
  }
  return { layers, topCodes, baseline };
}

function turnoverBetween(prev: Set<string>, next: Set<string>): number | null {
  if (!prev.size && !next.size) return null;
  const union = new Set([...prev, ...next]);
  if (!union.size) return null;
  let inter = 0;
  for (const code of prev) if (next.has(code)) inter += 1;
  // Classic one-way turnover proxy: 1 − overlap/max(size)
  const denom = Math.max(prev.size, next.size, 1);
  return 1 - inter / denom;
}

/**
 * Evaluate Q1 (or provided) factors on research.days.
 * Same RankIC primitive as walked.rankIc / trainIcs — do not fork a second IC formula.
 */
export function evaluateFactorsOnResearchDays(
  days: ResearchDay[],
  opts?: {
    factorIds?: string[];
    minIcDays?: number;
    minLayerNames?: number;
    nQuantiles?: number;
  },
): FactorEvalResult {
  const factorIds = opts?.factorIds ?? Object.keys(Q1_PRIORS);
  const minIcDays = opts?.minIcDays ?? FACTOR_EVAL_DEFAULTS.minIcDays;
  const minLayerNames = opts?.minLayerNames ?? FACTOR_EVAL_DEFAULTS.minLayerNames;
  const nQuantiles = opts?.nQuantiles ?? FACTOR_EVAL_DEFAULTS.nQuantiles;
  const ordered = [...days].sort((a, b) => a.date.localeCompare(b.date));
  const reasons: string[] = [];
  const featureParityNote = `在线/离线特征共享 ${Q1_FEATURE_PIPELINE.sharedCore}；本评估不是新因子挖掘。`;

  if (!ordered.length) {
    return {
      ok: false,
      evidence: "insufficient",
      reasons: ["无研究日序列，无法做因子评估"],
      days: 0,
      labeledDays: 0,
      factorIds,
      factors: [],
      rankIcMeanById: Object.fromEntries(factorIds.map((id) => [id, null])),
      note: FACTOR_EVAL_DEFAULTS.note,
      featureParityNote,
    };
  }

  const labeledDays = ordered.filter((day) => day.rows.some((r) => r.fwdNet != null)).length;
  if (labeledDays === 0) {
    reasons.push("研究日无 fwdNet 标签；禁止编造 IC 或分层收益");
  }

  const ics = dailyRankIcs(ordered, factorIds);
  const rankIcMeanById: Record<string, number | null> = {};
  const factors: FactorMetricRow[] = [];

  for (const id of factorIds) {
    const sample = ics[id] ?? [];
    const rankIcMean = sample.length ? mean(sample) : null;
    rankIcMeanById[id] = rankIcMean;

    const coverages = ordered.map((day) => dayCoverage(day, id)).filter((v): v is number => v != null);
    const coverage = coverages.length ? mean(coverages) : null;

    const layerSeries: number[][] = Array.from({ length: nQuantiles }, () => []);
    const longShort: number[] = [];
    const baselines: number[] = [];
    const topExcess: number[] = [];
    const turnovers: number[] = [];
    let prevTop: Set<string> | null = null;
    let layerDays = 0;

    for (const day of ordered) {
      const q = dayQuantileMeans(day, id, nQuantiles, minLayerNames);
      if (!q) continue;
      layerDays += 1;
      for (let i = 0; i < nQuantiles; i++) {
        const v = q.layers[i];
        if (v != null) layerSeries[i]!.push(v);
      }
      const bottom = q.layers[0];
      const top = q.layers[nQuantiles - 1];
      if (bottom != null && top != null) longShort.push(top - bottom);
      if (q.baseline != null) {
        baselines.push(q.baseline);
        if (top != null) topExcess.push(top - q.baseline);
      }
      const topSet = new Set(q.topCodes);
      if (prevTop) {
        const t = turnoverBetween(prevTop, topSet);
        if (t != null) turnovers.push(t);
      }
      prevTop = topSet;
    }

    const layerAvgNet = layerSeries.map((s) => (s.length ? mean(s) : null));
    const sd = sampleStd(sample);
    let icIR: number | null = null;
    let tStat: number | null = null;
    let evidence: FactorEvalEvidence = "ok";
    const notes: string[] = [];

    if (sample.length === 0) {
      evidence = "insufficient";
      notes.push("无有效日度 RankIC（截面配对不足 30 或无标签）");
    } else if (sample.length < minIcDays) {
      evidence = "insufficient";
      notes.push(`有效 IC 日数 ${sample.length} < ${minIcDays}，ICIR 不足信`);
    } else if (sd != null && sd > 0 && rankIcMean != null) {
      icIR = rankIcMean / sd;
      tStat = rankIcMean / (sd / Math.sqrt(sample.length));
    } else if (rankIcMean != null && (sd == null || sd === 0)) {
      notes.push("IC 方差为 0 或不足，ICIR 不可算");
      evidence = sample.length < minIcDays ? "insufficient" : "ok";
    }

    if (layerDays === 0) {
      evidence = "insufficient";
      notes.push(`无足够分层样本（每日需 ≥${minLayerNames} 只有标签+因子）`);
    }

    factors.push({
      factorId: id,
      icDays: sample.length,
      rankIcMean,
      icIR,
      tStat,
      coverage,
      turnoverApprox: turnovers.length ? mean(turnovers) : null,
      layerAvgNet,
      longShortAvgNet: longShort.length ? mean(longShort) : null,
      baselineAvgNet: baselines.length ? mean(baselines) : null,
      excessVsBaseline: topExcess.length ? mean(topExcess) : null,
      evidence,
      note: notes.join("；") || "ok",
    });
  }

  const anyOk = factors.some((f) => f.evidence === "ok");
  if (!anyOk && !reasons.length) {
    reasons.push("全部因子证据不足，阻断把因子数量当成智能程度");
  }

  return {
    ok: anyOk,
    evidence: anyOk ? "ok" : "insufficient",
    reasons,
    days: ordered.length,
    labeledDays,
    factorIds,
    factors,
    rankIcMeanById,
    note: FACTOR_EVAL_DEFAULTS.note,
    featureParityNote,
  };
}

/** Append factor-eval result to experiment ledger (including insufficient/failed). */
export function appendFactorEvalToLedger(
  ledger: ExperimentLedger,
  evalResult: FactorEvalResult,
  opts: {
    hypothesis?: string;
    author: string;
    data_snapshot_id: string;
  },
): { experiment_id: string } {
  const status = evalResult.ok ? "succeeded" : "failed";
  const record = ledger.append({
    hypothesis: opts.hypothesis ?? "Q1 因子评估最小版（RankIC/ICIR/分层/覆盖/换手）",
    author: opts.author,
    strategy_family: "q1",
    data_snapshot_id: opts.data_snapshot_id,
    factor_version: Q1_FEATURE_PIPELINE.sharedCore,
    cost_version: "research.fwdNet",
    random_seed: 0,
    split_scheme: "factor_eval_panel|same_research_days",
    purge_embargo: "n/a",
    predetermined_thresholds: JSON.stringify({
      minIcDays: FACTOR_EVAL_DEFAULTS.minIcDays,
      minLayerNames: FACTOR_EVAL_DEFAULTS.minLayerNames,
      nQuantiles: FACTOR_EVAL_DEFAULTS.nQuantiles,
    }),
    status,
    error_type: evalResult.ok ? null : "factor_eval_insufficient",
    reject_reason: evalResult.ok ? null : evalResult.reasons.join("；") || "evidence insufficient",
    log_ref: JSON.stringify({
      kind: "factor_eval",
      evidence: evalResult.evidence,
      days: evalResult.days,
      labeledDays: evalResult.labeledDays,
      factors: evalResult.factors,
      rankIcMeanById: evalResult.rankIcMeanById,
      note: evalResult.note,
      featureParityNote: evalResult.featureParityNote,
    }),
    started_at: new Date().toISOString(),
    ended_at: new Date().toISOString(),
  });
  return { experiment_id: record.experiment_id };
}
