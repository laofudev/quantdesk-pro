import { describe, expect, it } from "vitest";
import {
  applyLiquidityPenalty,
  defenseScore,
  meanOfPositive,
  percentileMapScore,
  resolveAuctionVwap,
  selectElasticityByVolume,
  auctionVolumeRatio5d,
  t0VwapMultiplier,
  vwapOpenGapStats,
  vwapPremiumPct,
} from "./b0-align";
import { DEFAULT_WEIGHTS, REGIME_WEIGHTS, weightsForRegime } from "./b0";
import { TUSHARE_VOLUME_RATIO_TO_AUCTION } from "./tushare";

describe("VWAP premium stays on the published formula and rejects a bad unit", () => {
  it("keeps (vwap - preClose) / preClose and the 0.3% line", () => {
    expect(vwapPremiumPct(10.02, 10)).toBeCloseTo(0.2, 6);
    expect(vwapPremiumPct(10.04, 10)).toBeGreaterThanOrEqual(0.3);
  });

  it("falls back to the auction price when the computed VWAP is more than 1% away", () => {
    const bad = resolveAuctionVwap(100_000, 1_000, 10);
    expect(bad).toEqual({ vwap: 10, unitFallback: true });
    const ok = resolveAuctionVwap(10_050, 1_000, 10);
    expect(ok.unitFallback).toBe(false);
    expect(ok.vwap).toBeCloseTo(10.05, 6);
    expect(resolveAuctionVwap(10_000, 10, 10)).toEqual({ vwap: 10, unitFallback: false });
  });

  it("reports max and p99 of the premium gap", () => {
    const stats = vwapOpenGapStats([0.01, -0.2, 0.05, 1.2]);
    expect(stats?.maxAbs).toBeCloseTo(1.2);
    expect(stats?.sample).toBe(4);
    expect(stats?.p99Abs).toBeGreaterThan(0);
  });

  it("uses the published T0 VWAP tiers", () => {
    expect(t0VwapMultiplier(2)).toBe(1.4);
    expect(t0VwapMultiplier(0.8)).toBe(1.2);
    expect(t0VwapMultiplier(0.3)).toBe(1.05);
    expect(t0VwapMultiplier(-0.5)).toBe(0.95);
    expect(t0VwapMultiplier(-0.51)).toBe(0.75);
    expect(t0VwapMultiplier(null)).toBe(1);
  });
});

describe("regime weights and the liquidity penalty", () => {
  it("locks all nine internal rows and does not use the display label", () => {
    expect(weightsForRegime("大涨").weights).toEqual({ ethan: 0.2, lucas: 0.15, edwin: 0.2, sophia: 0.3, mia: 0.15 });
    expect(weightsForRegime("上涨").weights).toEqual({ ethan: 0.22, lucas: 0.18, edwin: 0.2, sophia: 0.25, mia: 0.15 });
    expect(weightsForRegime("震荡偏强").weights).toEqual({ ethan: 0.25, lucas: 0.1, edwin: 0.2, sophia: 0.3, mia: 0.15 });
    expect(weightsForRegime("震荡均衡").weights).toEqual({ ethan: 0.25, lucas: 0.1, edwin: 0.2, sophia: 0.3, mia: 0.15 });
    expect(weightsForRegime("震荡偏弱").weights).toEqual({ ethan: 0.2, lucas: 0.15, edwin: 0.2, sophia: 0.3, mia: 0.15 });
    expect(weightsForRegime("下跌").weights).toEqual({ ethan: 0.2, lucas: 0.1, edwin: 0.25, sophia: 0.35, mia: 0.1 });
    expect(weightsForRegime("大跌").weights).toEqual({ ethan: 0.15, lucas: 0.1, edwin: 0.25, sophia: 0.4, mia: 0.1 });
    expect(weightsForRegime("超卖反弹").weights).toEqual({ ethan: 0.3, lucas: 0.15, edwin: 0.2, sophia: 0.2, mia: 0.15 });
    expect(weightsForRegime("均衡").weights).toEqual({ ethan: 0.2, lucas: 0.2, edwin: 0.2, sophia: 0.2, mia: 0.2 });
    for (const key of Object.keys(REGIME_WEIGHTS)) expect(weightsForRegime(key).known).toBe(true);
  });

  it("keeps the three strong-side rows different when looked up by internal name", () => {
    const vectors = ["大涨", "上涨", "震荡偏强"].map((key) => weightsForRegime(key).weights);
    expect(vectors[0]).not.toEqual(vectors[1]);
    expect(vectors[1]).not.toEqual(vectors[2]);
    expect(vectors[0]).not.toEqual(vectors[2]);
  });

  it("keeps 下跌 and 大跌 on different rows, and 超卖反弹 on its own", () => {
    expect(weightsForRegime("下跌").weights).not.toEqual(weightsForRegime("大跌").weights);
    expect(weightsForRegime("超卖反弹").weights).toEqual({ ethan: 0.3, lucas: 0.15, edwin: 0.2, sophia: 0.2, mia: 0.15 });
  });

  it("falls back to 震荡均衡 for an unknown key and does not use DEFAULT_WEIGHTS", () => {
    const missing = weightsForRegime("不存在");
    expect(missing.known).toBe(false);
    expect(missing.weights).toEqual(REGIME_WEIGHTS["震荡均衡"]);
    expect(missing.weights).not.toEqual(DEFAULT_WEIGHTS);
  });

  it("halves a thin T-1 amount and multiplies a thin turnover, and ignores a missing value", () => {
    expect(applyLiquidityPenalty(80, 19_000_000, 0.01)).toEqual({ score: 40, amountHit: true, turnoverHit: false });
    expect(applyLiquidityPenalty(80, 30_000_000, 0.001)).toEqual({ score: 56, amountHit: false, turnoverHit: true });
    expect(applyLiquidityPenalty(80, 19_000_000, 0.001).score).toBeCloseTo(80 * 0.5 * 0.7, 2);
    expect(applyLiquidityPenalty(80, null, null)).toEqual({ score: 80, amountHit: false, turnoverHit: false });
  });
});

describe("defense score scale", () => {
  it("uses the five published weights and no extra volume-ratio term", () => {
    const score = defenseScore({ beta: null, betaMax: 1.3, rs5dPct: 0, drawdownPct: null, amountExpansion: null, openPct: 0 });
    expect(score).toBeCloseTo(50 * 0.35 + 100 * 0.3 + 50 * 0.15 + 50 * 0.15 + 100 * 0.05, 2);
  });

  it("maps a 96 defense score onto the normal pool without beating its best name", () => {
    const pool = [81, 82, 83, 70];
    const mapped = percentileMapScore(96, pool);
    expect(mapped).toBeLessThanOrEqual(Math.max(...pool));
    expect(mapped).toBeGreaterThan(70);
  });
});

describe("高弹性 is the top volume ratios outside the hard filter", () => {
  it("keeps four buyable names and ignores a higher ratio that was not passed in", () => {
    const picked = selectElasticityByVolume([
      { code: "600001.SH", volRatio: 2 },
      { code: "600002.SH", volRatio: 9 },
      { code: "600003.SH", volRatio: null },
      { code: "600004.SH", volRatio: 4 },
      { code: "600005.SH", volRatio: 7 },
      { code: "600006.SH", volRatio: 3 },
    ]);
    expect(picked.map((row) => row.code)).toEqual(["600002.SH", "600005.SH", "600004.SH", "600006.SH"]);
  });
});

describe("auction volume ratio", () => {
  it("is today divided by the mean of days that have a print, and ×2.4 stays the day-ratio convention", () => {
    expect(auctionVolumeRatio5d(100, 50)).toBe(2);
    expect(TUSHARE_VOLUME_RATIO_TO_AUCTION).toBe(2.4);
    expect(meanOfPositive([100, 50], 3)).toBeNull();
    expect(meanOfPositive([100, 50, 150], 3)).toBe(100);
  });
});
