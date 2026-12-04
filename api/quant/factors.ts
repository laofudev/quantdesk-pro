export interface FactorBar {
  close: number;
  high: number;
  low: number;
  amount?: number | null;
}

export function mean(values: number[]): number | null {
  const finite = values.filter((value) => Number.isFinite(value));
  return finite.length ? finite.reduce((sum, value) => sum + value, 0) / finite.length : null;
}

export function closeMa(bars: FactorBar[], n: number): number | null {
  if (bars.length < n) return null;
  return mean(bars.slice(-n).map((bar) => bar.close));
}

export function zscore(values: Map<string, number | null>): Map<string, number> {
  const valid = [...values.values()].filter((value): value is number => value !== null && Number.isFinite(value));
  const avg = mean(valid) ?? 0;
  const sd = Math.sqrt(mean(valid.map((value) => (value - avg) ** 2)) ?? 1) || 1;
  return new Map([...values].map(([key, value]) => [key, value === null ? 0 : (value - avg) / sd]));
}

export const Q1_PRIORS: Record<string, number> = {
  gap: 0.2, turnover: 0.2, amtToPrev: 0.15, maSpread: 0.15, ret20: 0.1, amp20: 0.1, distHigh: 0.1,
};

export type Q1AuctionFeatures = {
  gap?: number | null;
  turnover?: number | null;
  amount?: number | null;
  price?: number | null;
};

export type Q1RawFactorMap = {
  gap: number | null;
  turnover: number | null;
  amtToPrev: number | null;
  maSpread: number | null;
  ret20: number | null;
  amp20: number | null;
  distHigh: number | null;
};

/**
 * Shared Q1 raw-factor formula. Online decide and offline research both call this
 * (via onlineQ1Features / offlineQ1Features). There are not two divergent implementations today —
 * parity tests must not pretend otherwise.
 */
export const Q1_FEATURE_PIPELINE = {
  sharedCore: "q1RawFactors",
  onlineEntry: "onlineQ1Features",
  offlineEntry: "offlineQ1Features",
  note: "实盘 decide 与研究 buildResearch 共用同一公式实现；入口命名分开便于对账，不是两套算法。",
} as const;

export function q1RawFactors(auction: Q1AuctionFeatures, bars: FactorBar[]): Q1RawFactorMap {
  const prevAmount = bars.at(-1)?.amount;
  const ma5 = closeMa(bars, 5);
  const ma20 = closeMa(bars, 20);
  const ma60 = closeMa(bars, 60);
  const ret20 = bars.length > 20 ? bars.at(-1)!.close / bars.at(-21)!.close - 1 : null;
  const amp20 = mean(bars.slice(-20).map((bar) => (bar.high - bar.low) / bar.close));
  const high20 = Math.max(...bars.slice(-20).map((bar) => bar.high), 0);
  return {
    gap: auction.gap ?? null,
    turnover: auction.turnover ?? null,
    amtToPrev: auction.amount && prevAmount ? auction.amount / prevAmount : null,
    maSpread: ma5 && ma20 && ma60 ? ma5 / ma20 - 1 + ma20 / ma60 - 1 : null,
    ret20,
    amp20: amp20 === null ? null : -amp20,
    distHigh: auction.price && high20 ? -(auction.price / high20 - 1) : null,
  };
}

/** Online / serving path entry (strategy.decide Q1). Delegates to shared q1RawFactors. */
export function onlineQ1Features(auction: Q1AuctionFeatures, bars: FactorBar[]): Q1RawFactorMap {
  return q1RawFactors(auction, bars);
}

/** Offline / research path entry (jobs.buildResearch). Delegates to shared q1RawFactors. */
export function offlineQ1Features(auction: Q1AuctionFeatures, bars: FactorBar[]): Q1RawFactorMap {
  return q1RawFactors(auction, bars);
}

export function rankIC(factor: Map<string, number>, forward: Map<string, number>): number | null {
  const rows: { x: number; y: number }[] = [];
  for (const [code, value] of factor) {
    const ret = forward.get(code);
    if (ret == null || !Number.isFinite(value) || !Number.isFinite(ret)) continue;
    rows.push({ x: value, y: ret });
  }
  if (rows.length < 30) return null;
  const rank = (values: number[]) => {
    const order = values.map((value, index) => ({ value, index })).sort((a, b) => a.value - b.value);
    const out = new Array<number>(values.length);
    let i = 0;
    while (i < order.length) {
      let j = i;
      while (j + 1 < order.length && order[j + 1]!.value === order[i]!.value) j += 1;
      const average = (i + j) / 2 + 1;
      for (let k = i; k <= j; k++) out[order[k]!.index] = average;
      i = j + 1;
    }
    return out;
  };
  const xs = rank(rows.map((row) => row.x));
  const ys = rank(rows.map((row) => row.y));
  const mx = mean(xs)!;
  const my = mean(ys)!;
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < xs.length; i++) {
    const a = xs[i]! - mx;
    const b = ys[i]! - my;
    num += a * b;
    dx += a * a;
    dy += b * b;
  }
  if (!(dx > 0) || !(dy > 0)) return null;
  return num / Math.sqrt(dx * dy);
}

export function icWeights(daily: Record<string, number[]>, priors: Record<string, number>, tMin = 1): {
  weights: Record<string, number>;
  dropped: string[];
  coldStart: boolean;
} {
  const dropped: string[] = [];
  const raw: Record<string, number> = {};
  for (const id of Object.keys(priors)) {
    const sample = (daily[id] ?? []).filter((value) => Number.isFinite(value));
    if (sample.length < 30) {
      dropped.push(id);
      raw[id] = 0;
      continue;
    }
    const avg = mean(sample)!;
    const variance = sample.reduce((sum, value) => sum + (value - avg) ** 2, 0) / (sample.length - 1);
    const sd = Math.sqrt(variance);
    const t = sd > 0 ? avg / (sd / Math.sqrt(sample.length)) : avg === 0 ? 0 : avg > 0 ? Infinity : -Infinity;
    if (Math.abs(t) < tMin) {
      dropped.push(id);
      raw[id] = 0;
    } else raw[id] = Math.max(-0.3, Math.min(0.3, avg / (sd || 1)));
  }
  const scale = Object.values(raw).reduce((sum, value) => sum + Math.abs(value), 0);
  if (!(scale > 0)) return { weights: { ...priors }, dropped, coldStart: true };
  const weights: Record<string, number> = {};
  for (const [id, value] of Object.entries(raw)) weights[id] = value / scale;
  return { weights, dropped, coldStart: false };
}

export interface FinanceInput {
  yoyProfit?: number | null;
  yoyRevenue?: number | null;
  roe?: number | null;
  netMargin?: number | null;
  debtRatio?: number | null;
}

/**
 * Live import pack: style 40/35/25 (size / valuation / volatility), then 50/50 with the five-indicator mean.
 * The page did not publish size, valuation, or volatility bucket edges. The cutoffs below are the previous
 * B0 fallback (2e10 / 5e9 / 5e10, PE 30, amplitude 4% and 7%), not new boundaries invented for the platform.
 * 60-day momentum is no longer folded into Edwin; the live card has no momentum term in the three dimensions.
 * Indicator inputs are fractions (0.2 = 20%), matching the finance table. Bucket edges follow the 2026-12-01 table,
 * with the better band owning the shared boundary (>=).
 */
function bandScore(valuePct: number, bands: { min: number; score: number }[], fallback: number): number {
  for (const band of bands) if (valuePct >= band.min) return band.score;
  return fallback;
}

export function fundamentalFiveScore(finance: FinanceInput | null): number | null {
  if (!finance) return null;
  const scores: number[] = [];
  if (finance.yoyProfit != null) scores.push(bandScore(finance.yoyProfit * 100, [{ min: 50, score: 95 }, { min: 20, score: 80 }, { min: 0, score: 60 }, { min: -20, score: 40 }], 20));
  if (finance.yoyRevenue != null) scores.push(bandScore(finance.yoyRevenue * 100, [{ min: 30, score: 90 }, { min: 10, score: 75 }, { min: 0, score: 55 }, { min: -10, score: 35 }], 15));
  if (finance.roe != null) scores.push(bandScore(finance.roe * 100, [{ min: 20, score: 95 }, { min: 10, score: 80 }, { min: 5, score: 65 }, { min: 0, score: 45 }], 25));
  if (finance.netMargin != null) scores.push(bandScore(finance.netMargin * 100, [{ min: 20, score: 95 }, { min: 10, score: 80 }, { min: 5, score: 65 }, { min: 0, score: 45 }], 25));
  if (finance.debtRatio != null) scores.push(bandScore(finance.debtRatio * 100, [{ min: 70, score: 30 }, { min: 50, score: 50 }, { min: 30, score: 70 }], 90));
  if (!scores.length) return null;
  return scores.reduce((sum, value) => sum + value, 0) / scores.length;
}

export function edwinScore(input: {
  regime: string;
  /** Circulating market cap in yuan. Used only as the size fallback, never as total market cap. */
  floatMcap: number | null;
  amp20: number | null;
  ret60: number | null;
  finance: FinanceInput | null;
  pe?: number | null;
}): number {
  const clamp = (value: number) => Math.max(0, Math.min(100, value));
  const bear = input.regime === "大跌" || input.regime === "下跌";
  const bull = input.regime === "大涨" || input.regime === "超卖反弹";
  let size: number | null = null;
  if (input.floatMcap != null) {
    const mcap = input.floatMcap;
    if (bear) size = mcap >= 2e10 ? 75 : mcap < 5e9 ? 40 : 55;
    else if (bull) size = mcap < 5e9 ? 70 : 50;
    else size = mcap >= 5e9 && mcap < 5e10 ? 70 : 50;
  }
  let valuation: number | null = null;
  if (input.pe != null && Number.isFinite(input.pe)) {
    if (input.pe > 0 && input.pe < 30) valuation = 70;
    else if (input.pe > 0 && input.pe <= 100) valuation = 55;
    else if (input.pe <= 0) valuation = 30;
    else valuation = 40;
  }
  let volatility: number | null = null;
  if (input.amp20 != null && Number.isFinite(input.amp20)) {
    volatility = input.amp20 < 0.04 ? 80 : input.amp20 < 0.07 ? 60 : 40;
  }
  const style = size == null && valuation == null && volatility == null
    ? null
    : (size ?? 50) * 0.4 + (valuation ?? 50) * 0.35 + (volatility ?? 50) * 0.25;
  const fundamental = fundamentalFiveScore(input.finance);
  if (style == null && fundamental == null) return 50;
  return clamp(0.5 * (style ?? 50) + 0.5 * (fundamental ?? 50));
}

export interface FinanceReport {
  report: string;
  annDate: string;
}

export function visibleFinance<T extends FinanceReport>(rows: T[], asOfDate: string): T | null {
  const visible = rows.filter((row) => row.annDate < asOfDate);
  visible.sort((a, b) => b.report.localeCompare(a.report) || b.annDate.localeCompare(a.annDate));
  return visible[0] ?? null;
}
