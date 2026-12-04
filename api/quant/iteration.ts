import type { StrategyId } from "@contracts/quant";
import { Q1_PRIORS, icWeights, rankIC, zscore } from "./factors";
import { performanceMetrics } from "./metrics";
import { diversifyTargets, filterByScoreQuantile } from "./quantile";

/** Real fill fields retained for TradeTick export — never invent sell ref from buy auction. */
export interface ResearchFill {
  buyPx: number;
  sellPx: number;
  notional: number;
  buyRefAmount: number;
  /** Only exit-day bar.amount; null → sellRefSource=missing. */
  sellRefAmount: number | null;
  sellRefSource: "bar" | "missing";
  exitDate: string;
}

export interface ResearchRow {
  code: string;
  industry: string;
  factors: Record<string, number | null>;
  fwdNet: number | null;
  /**
   * Present only when the name was tradeable that day with real buy auction amount + exit close.
   * Blocked / locked / missing price → no fill (do not invent a tick).
   */
  fill?: ResearchFill;
}

export interface ResearchDay {
  date: string;
  rows: ResearchRow[];
}

export const Q1_PARAM_GRID = [
  { topK: 4 as const, minScoreQuantile: 0.7 },
  { topK: 4 as const, minScoreQuantile: 0.8 },
  { topK: 4 as const, minScoreQuantile: 0.9 },
  { topK: 8 as const, minScoreQuantile: 0.7 },
  { topK: 8 as const, minScoreQuantile: 0.8 },
  { topK: 8 as const, minScoreQuantile: 0.9 },
  { topK: 12 as const, minScoreQuantile: 0.7 },
  { topK: 12 as const, minScoreQuantile: 0.8 },
  { topK: 12 as const, minScoreQuantile: 0.9 },
];

export function selectResearchUniverse(codesByDay: string[][], picked: string[], limit: number): { codes: string[]; addedFromPicks: string[] } {
  const frequent = capResearchCodes(codesByDay, limit);
  const seen = new Set(frequent);
  const addedFromPicks = [...new Set(picked)].filter((code) => code && !seen.has(code)).sort();
  return { codes: [...frequent, ...addedFromPicks], addedFromPicks };
}

export function capResearchCodes(codesByDay: string[][], limit: number): string[] {
  const counts = new Map<string, number>();
  for (const codes of codesByDay) {
    for (const code of codes) counts.set(code, (counts.get(code) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([code]) => code);
}

/**
 * Contiguous train → embargo gap → test; window advances by testDays.
 * Reused by Q1 self-iteration and by strict-validation preregistered splits —
 * do not fork a second walk-forward geometry under a new name.
 */
export function walkForwardFolds(dates: string[], trainDays: number, testDays: number, embargoDays: number): { train: string[]; test: string[] }[] {
  const folds: { train: string[]; test: string[] }[] = [];
  let start = 0;
  while (start + trainDays + embargoDays + testDays <= dates.length) {
    folds.push({
      train: dates.slice(start, start + trainDays),
      test: dates.slice(start + trainDays + embargoDays, start + trainDays + embargoDays + testDays),
    });
    start += testDays;
  }
  return folds;
}

/** Drop the last `purgeDays` of a train window whose labels would overlap the next region (T→T+1 hold ⇒ purge≥1). */
export function applyPurgeToTrain(train: string[], purgeDays: number): { kept: string[]; purged: string[] } {
  const n = Math.max(0, Math.min(purgeDays, train.length));
  if (n === 0) return { kept: [...train], purged: [] };
  return { kept: train.slice(0, train.length - n), purged: train.slice(train.length - n) };
}

export interface PreregisteredSplitConfig {
  /** Stable name frozen before seeing results (e.g. wf_v1). */
  schemeName: string;
  trainDays: number;
  /** Taken from the end of the raw train window, after purge strip. */
  validationDays: number;
  testDays: number;
  /** Label-overlap purge inside the train window (before validation). */
  purgeDays: number;
  /** Unused dates between train window and test (passed to walkForwardFolds). */
  embargoDays: number;
  /** Reserved final holdout; opened only once after candidate freeze. */
  finalHoldoutDays: number;
}

export interface PreregisteredFold {
  foldIndex: number;
  train: string[];
  validation: string[];
  test: string[];
  purged: string[];
  embargo: string[];
}

export interface PreregisteredTimeSplits {
  folds: PreregisteredFold[];
  finalHoldout: string[];
  /** Opaque string for experiment ledger split_scheme. */
  split_scheme: string;
  /** Opaque string for experiment ledger purge_embargo. */
  purge_embargo: string;
  /** Dates fed into walk-forward (excludes final holdout). */
  workingDates: string[];
}

/**
 * Build preregistered train / validation / test folds + final holdout.
 * Geometry reuses walkForwardFolds; purge/validation are carved from each fold's train window.
 */
export function buildPreregisteredTimeSplits(dates: string[], cfg: PreregisteredSplitConfig): PreregisteredTimeSplits {
  const ordered = [...new Set(dates)].sort();
  const hold = Math.max(0, Math.min(cfg.finalHoldoutDays, ordered.length));
  const finalHoldout = hold > 0 ? ordered.slice(ordered.length - hold) : [];
  const workingDates = hold > 0 ? ordered.slice(0, ordered.length - hold) : ordered;
  const rawTrainSpan = cfg.trainDays + cfg.purgeDays + cfg.validationDays;
  const raw = walkForwardFolds(workingDates, rawTrainSpan, cfg.testDays, cfg.embargoDays);
  const folds: PreregisteredFold[] = raw.map((fold, foldIndex) => {
    const trainBlock = fold.train;
    const trainEnd = cfg.trainDays;
    const purgeEnd = trainEnd + cfg.purgeDays;
    const trainRaw = trainBlock.slice(0, trainEnd);
    const purged = trainBlock.slice(trainEnd, purgeEnd);
    const validation = trainBlock.slice(purgeEnd, purgeEnd + cfg.validationDays);
    const trainStartIdx = workingDates.indexOf(trainBlock[0]!);
    const testStartIdx = workingDates.indexOf(fold.test[0]!);
    const embargo = trainStartIdx >= 0 && testStartIdx > trainStartIdx
      ? workingDates.slice(trainStartIdx + trainBlock.length, testStartIdx)
      : [];
    return {
      foldIndex,
      train: trainRaw,
      validation,
      test: fold.test,
      purged,
      embargo,
    };
  });
  const split_scheme = [
    cfg.schemeName,
    `train${cfg.trainDays}`,
    `val${cfg.validationDays}`,
    `test${cfg.testDays}`,
    `holdout${cfg.finalHoldoutDays}`,
  ].join("|");
  const purge_embargo = `purge${cfg.purgeDays}|embargo${cfg.embargoDays}`;
  return { folds, finalHoldout, split_scheme, purge_embargo, workingDates };
}

function scoresFor(day: ResearchDay, weights: Record<string, number>): Map<string, number> {
  const ids = Object.keys(weights);
  const z = Object.fromEntries(ids.map((id) => [id, zscore(new Map(day.rows.map((row) => [row.code, row.factors[id] ?? null])))]));
  return new Map(day.rows.map((row) => [row.code, ids.reduce((sum, id) => sum + (z[id]?.get(row.code) ?? 0) * (weights[id] ?? 0), 0)]));
}

export function bookReturn(day: ResearchDay, scores: Map<string, number>, topK: number, quantile: number): { net: number | null; trades: number } {
  const ranked = day.rows
    .map((row) => ({ ...row, score: scores.get(row.code) ?? Number.NEGATIVE_INFINITY }))
    .filter((row) => Number.isFinite(row.score))
    .sort((a, b) => b.score - a.score);
  const picked = diversifyTargets(filterByScoreQuantile(ranked, quantile).kept, topK);
  const valued = picked.filter((row) => row.fwdNet != null && Number.isFinite(row.fwdNet));
  if (!valued.length) return { net: null, trades: 0 };
  return { net: valued.reduce((sum, row) => sum + row.fwdNet!, 0) / valued.length, trades: valued.length };
}

/**
 * Rebuild a daily net series from research panel days for a fixed weight/param set.
 * Used by iteration shadow admission — does not invent P&L; null when a day has no valued fills.
 */
export function researchDailyNetSeries(
  days: ResearchDay[],
  weights: Record<string, number>,
  topK: number,
  minScoreQuantile: number,
): { date: string; net: number | null; trades: number }[] {
  return days.map((day) => {
    const book = bookReturn(day, scoresFor(day, weights), topK, minScoreQuantile);
    return { date: day.date, net: book.net, trades: book.trades };
  });
}

function seriesMetrics(points: { date: string; net: number; trades: number }[]) {
  let nav = 1;
  const curve = points.map((point) => {
    nav *= 1 + point.net;
    return { date: point.date, nav };
  });
  const metrics = performanceMetrics(curve, points.map((point) => point.net));
  return { ...metrics, trades: points.reduce((sum, point) => sum + point.trades, 0), avgNet: metrics.avgNet };
}

function trainIcs(days: ResearchDay[]): Record<string, number[]> {
  const out: Record<string, number[]> = {};
  for (const id of Object.keys(Q1_PRIORS)) out[id] = [];
  for (const day of days) {
    const forward = new Map(day.rows.filter((row) => row.fwdNet != null).map((row) => [row.code, row.fwdNet!]));
    for (const id of Object.keys(Q1_PRIORS)) {
      const factor = new Map(day.rows.filter((row) => row.factors[id] != null).map((row) => [row.code, row.factors[id]!]));
      const ic = rankIC(factor, forward);
      if (ic != null) out[id]!.push(ic);
    }
  }
  return out;
}

export interface WalkForwardResult {
  folds: number;
  weights: Record<string, number>;
  coldStart: boolean;
  dropped: string[];
  params: { topK: number; minScoreQuantile: number };
  rankIc: Record<string, number | null>;
  proposed: ReturnType<typeof seriesMetrics>;
  reference: ReturnType<typeof seriesMetrics>;
  reasons: string[];
}

export function runWalkForward(days: ResearchDay[], reference: { topK: number; minScoreQuantile: number; weights?: Record<string, number> }, opts?: {
  trainDays?: number;
  testDays?: number;
  embargoDays?: number;
}): WalkForwardResult | { status: "insufficient"; reasons: string[] } {
  const trainDays = opts?.trainDays ?? 20;
  const testDays = opts?.testDays ?? 10;
  const embargoDays = opts?.embargoDays ?? 2;
  const ordered = [...days].sort((a, b) => a.date.localeCompare(b.date));
  const folds = walkForwardFolds(ordered.map((day) => day.date), trainDays, testDays, embargoDays);
  if (!folds.length) return { status: "insufficient", reasons: [`可研究交易日 ${ordered.length}，不足以形成训练 ${trainDays} / 隔离 ${embargoDays} / 测试 ${testDays} 的滚动窗口`] };
  const byDate = new Map(ordered.map((day) => [day.date, day]));
  const proposedPoints: { date: string; net: number; trades: number }[] = [];
  const referencePoints: { date: string; net: number; trades: number }[] = [];
  let weights = reference.weights ?? Q1_PRIORS;
  let coldStart = true;
  let dropped: string[] = [];
  let params = { topK: reference.topK, minScoreQuantile: reference.minScoreQuantile };
  const reasons: string[] = [];
  for (const fold of folds) {
    const train = fold.train.map((date) => byDate.get(date)).filter((day): day is ResearchDay => !!day);
    const test = fold.test.map((date) => byDate.get(date)).filter((day): day is ResearchDay => !!day);
    const fitted = icWeights(trainIcs(train), Q1_PRIORS);
    weights = fitted.weights;
    coldStart = fitted.coldStart;
    dropped = fitted.dropped;
    let best: { topK: number; minScoreQuantile: number; avg: number } | null = null;
    for (const candidate of Q1_PARAM_GRID) {
      const points: { date: string; net: number; trades: number }[] = [];
      for (const day of train) {
        const book = bookReturn(day, scoresFor(day, weights), candidate.topK, candidate.minScoreQuantile);
        if (book.net != null) points.push({ date: day.date, net: book.net, trades: book.trades });
      }
      if (points.length < 5) continue;
      const avg = points.reduce((sum, point) => sum + point.net, 0) / points.length;
      if (!best || avg > best.avg) best = { ...candidate, avg };
    }
    if (!best) {
      reasons.push(`${fold.test[0]} 起的训练窗没有足够的可结算样本，该折未参与选参`);
      params = { topK: reference.topK, minScoreQuantile: reference.minScoreQuantile };
    } else params = { topK: best.topK, minScoreQuantile: best.minScoreQuantile };
    for (const day of test) {
      const proposed = bookReturn(day, scoresFor(day, weights), params.topK, params.minScoreQuantile);
      const current = bookReturn(day, scoresFor(day, reference.weights ?? Q1_PRIORS), reference.topK, reference.minScoreQuantile);
      if (proposed.net != null) proposedPoints.push({ date: day.date, net: proposed.net, trades: proposed.trades });
      if (current.net != null) referencePoints.push({ date: day.date, net: current.net, trades: current.trades });
    }
  }
  const ics = trainIcs(ordered);
  const rankIc = Object.fromEntries(Object.keys(Q1_PRIORS).map((id) => {
    const sample = ics[id] ?? [];
    return [id, sample.length ? sample.reduce((sum, value) => sum + value, 0) / sample.length : null];
  }));
  return { folds: folds.length, weights, coldStart, dropped, params, rankIc, proposed: seriesMetrics(proposedPoints), reference: seriesMetrics(referencePoints), reasons };
}

export function assessPromotion(input: {
  proposed: { avgNet: number | null; maxDD: number | null; trades: number };
  baseline: { avgNet: number | null; maxDD: number | null; trades: number };
  minTrades: number;
  maxDrawdownLimit: number;
  activeStrategy: StrategyId;
}): { ok: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (input.proposed.trades < input.minTrades || input.baseline.trades < input.minTrades) {
    reasons.push(`样本外成交 ${input.proposed.trades} / 对照 ${input.baseline.trades}，低于最少 ${input.minTrades} 笔`);
  }
  if (input.proposed.avgNet == null || input.baseline.avgNet == null) reasons.push("样本外平均净收益为空，不能比较");
  else if (!(input.proposed.avgNet > input.baseline.avgNet)) reasons.push("样本外平均净收益没有超过当前版本");
  if (input.proposed.maxDD == null) reasons.push("样本外最大回撤为空");
  else if (input.proposed.maxDD < input.maxDrawdownLimit) reasons.push("样本外最大回撤超过允许下限");
  else if (input.baseline.maxDD != null && input.proposed.maxDD < input.baseline.maxDD) reasons.push("样本外回撤深于当前版本");
  return { ok: reasons.length === 0, reasons };
}
