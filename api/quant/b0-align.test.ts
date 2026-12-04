import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIGS } from "@contracts/quant";
import {
  LIVE_AGENT_WEIGHTS,
  TOTAL_MCAP_MAX_YUAN,
  TOTAL_MCAP_MIN_YUAN,
  applySectorPack,
  auctionGameBlock,
  auctionVolumeRatio5d,
  bestTrackScore,
  checkSophia,
  defenseTierForRegime,
  elasticityRiskFail,
  fundamentalBlock,
  injectDefense,
  passingTracks,
  phase1Cutoff,
  scoreT0,
  selectElasticity,
  sweetZoneBonus,
  synthesize,
  techScore,
  trackVolumeRatio,
  type SophiaMatrixInput,
} from "./b0-align";
import { remapStoredAuction } from "./fuyao";
import { selectOfficialBook } from "./quantile";
import { hardBlock } from "./strategy";
import type { StoreAuction } from "./store";

function auction(over: Partial<StoreAuction> = {}): StoreAuction {
  return {
    code: "600000.SH", name: "测试", gap: 0.02, price: 10, volume: 1_000_000, amount: 10_000_000,
    volRatio: 2, turnover: 0.01, floatMcap: 5e9, preClose: 9.8, capturedAt: 1, late: false,
    ...over,
  };
}

function sophia(over: Partial<SophiaMatrixInput> = {}): SophiaMatrixInput {
  return {
    openPct: 2, openPrice: 10, ma5: 10, high20: 12, high250: 20,
    prevReturnPct: 1, prevLimitUp: false, dayVolumeRatio: 2, auctionVolatilityPct: 1,
    code: "600000.SH", name: "测试", cum5Pct: 2, prevAmplitudePct: 3, streak: 0, titles: [],
    ...over,
  };
}

describe("volume-ratio definitions stay separate", () => {
  it("keeps (A)/(C) distinct from (B)", () => {
    expect(trackVolumeRatio(2.4)).toBe(2.4);
    expect(trackVolumeRatio(0)).toBeNull();
    expect(auctionVolumeRatio5d(100, 80)).toBeCloseTo(1.25);
    expect(auctionVolumeRatio5d(100, null)).toBeNull();
    expect(auctionGameBlock({ openPct: 2, dayVolumeRatio: 8, auctionVolRatio5d: 0.4 })).toBe("AUCTION_VOL_RATIO_LOW");
    expect(auctionGameBlock({ openPct: 2, dayVolumeRatio: 0.2, auctionVolRatio5d: 2 })).toBeNull();
    expect(auctionGameBlock({ openPct: 2, dayVolumeRatio: 0.2, auctionVolRatio5d: null })).toBeNull();
  });
});

describe("four tracks, sweet zone and the 50-name cutoff", () => {
  it("any one track passes, and the sweet zone is first-match", () => {
    expect(passingTracks(3, 1.5)).toEqual(["A"]);
    expect(passingTracks(1, 2.5)).toEqual(["B", "D"]);
    expect(passingTracks(0.2, 8)).toEqual(["C", "D"]);
    expect(passingTracks(1, 2)).toEqual(["D"]);
    expect(passingTracks(3, 1.2)).toEqual([]);
    expect(bestTrackScore(3, null)).toBeNull();
    expect(sweetZoneBonus(3.5)).toBe(12);
    expect(sweetZoneBonus(3.51)).toBe(6);
    expect(bestTrackScore(3, 2)).toEqual({ track: "A", score: 35.4 });
    expect(bestTrackScore(0.2, 8)).toEqual({ track: "C", score: 14.2 });
    expect(bestTrackScore(0.5, 8)?.track).toBe("B");
  });

  it("keeps at most 50 and breaks score ties by code descending", () => {
    const rows = Array.from({ length: 60 }, (_, i) => ({ code: String(600000 + i).padStart(6, "0") + ".SH", trackScore: i < 55 ? 10 : 20 }));
    const kept = phase1Cutoff(rows);
    expect(kept).toHaveLength(50);
    expect(kept[0]?.trackScore).toBe(20);
    expect(kept.at(-1)?.trackScore).toBe(10);
    const tied = phase1Cutoff([{ code: "600001.SH", trackScore: 1 }, { code: "600003.SH", trackScore: 1 }, { code: "600002.SH", trackScore: 1 }], 2);
    expect(tied.map((row) => row.code)).toEqual(["600003.SH", "600002.SH"]);
  });
});

describe("live hard filters", () => {
  it("interprets the market-cap control as 1亿 to 1000亿 yuan and ignores circulating cap", () => {
    expect(TOTAL_MCAP_MIN_YUAN).toBe(1e8);
    expect(TOTAL_MCAP_MAX_YUAN).toBe(1e11);
    expect(fundamentalBlock({ pe: 20, totalMcapYuan: 1e8 })).toBeNull();
    expect(fundamentalBlock({ pe: 20, totalMcapYuan: 1e11 })).toBeNull();
    expect(fundamentalBlock({ pe: 20, totalMcapYuan: 1e8 - 1 })).toBe("TOTAL_MCAP_OUTSIDE");
    expect(fundamentalBlock({ pe: 20, totalMcapYuan: 1e11 + 1 })).toBe("TOTAL_MCAP_OUTSIDE");
    expect(fundamentalBlock({ pe: 0, totalMcapYuan: 1e10 })).toBe("PE_LOSS");
    expect(fundamentalBlock({ pe: 100, totalMcapYuan: 1e10 })).toBeNull();
    expect(fundamentalBlock({ pe: 100.01, totalMcapYuan: 1e10 })).toBe("PE_CAP");
    expect(fundamentalBlock({})).toBeNull();
  });

  it("excludes a wide auction print, a thin VWAP premium and both lure zones", () => {
    expect(auctionGameBlock({ openPct: 2, high: 10.6, low: 10, preClose: 10 })).toBe("AUCTION_RANGE_HIGH");
    expect(auctionGameBlock({ openPct: 2, high: 10.5, low: 10, preClose: 10 })).toBeNull();
    expect(auctionGameBlock({ openPct: 2, vwap: 10.02, preClose: 10 })).toBe("VWAP_PREMIUM_LOW");
    expect(auctionGameBlock({ openPct: 2, vwap: 10.04, preClose: 10 })).toBeNull();
    expect(auctionGameBlock({ openPct: 2 })).toBeNull();
    expect(auctionGameBlock({ openPct: 3, dayVolumeRatio: 6, turnover: 0.005 })).toBe("LURE_TRAP:诱多区");
    expect(auctionGameBlock({ openPct: 3, dayVolumeRatio: 12, turnover: 0.004 })).toBe("LURE_TRAP:高量比陷阱");
    expect(auctionGameBlock({ openPct: 2.9, dayVolumeRatio: 6, turnover: 0.005 })).toBeNull();
  });

  it("turns the price band off for B0 and keeps the open band", () => {
    expect(hardBlock("600000.SH", "测试", auction({ price: 1.2, preClose: 1.18, gap: 1.2 / 1.18 - 1 }), DEFAULT_CONFIGS.b0)).toBeNull();
    expect(hardBlock("600000.SH", "测试", auction({ price: 1.2, preClose: 1.18, gap: 1.2 / 1.18 - 1 }), DEFAULT_CONFIGS.q1)).toBe("PRICE_OUTSIDE");
    expect(hardBlock("600000.SH", "测试", auction({ gap: 0.096 }), DEFAULT_CONFIGS.b0)).toBe("OPEN_TOO_HIGH");
    expect(hardBlock("600000.SH", "测试", auction({ gap: 0.095 }), DEFAULT_CONFIGS.b0)).toBeNull();
    expect(hardBlock("600000.SH", "测试", auction({ gap: -0.051 }), DEFAULT_CONFIGS.b0)).toBe("OPEN_TOO_LOW");
    expect(hardBlock("900901.SH", "测试B", auction({ code: "900901.SH" }), DEFAULT_CONFIGS.b0)).toBe("BSE_EXCLUDED");
  });

  it("drops the 2026-12-01 ETFs and any symbol with no name in the security list", () => {
    const funds = ["589720.SH", "561980.SH", "562590.SH", "560780.SH", "562690.SH"];
    for (const code of funds) {
      const row = auction({ code, name: null, price: 1.05, preClose: 1.02, gap: 1.05 / 1.02 - 1, amount: 2e7, volRatio: 3, turnover: 0.02 });
      expect(hardBlock(code, code, row, DEFAULT_CONFIGS.b0, null)).toBe("NOT_COMMON_STOCK");
      expect(hardBlock(code, "某ETF", row, DEFAULT_CONFIGS.q1, { name: "某ETF" })).toBe("NOT_COMMON_STOCK");
    }
    const other = [
      ["159915.SZ", "创业板ETF"],
      ["161005.SZ", "富国天惠"],
      ["180101.SZ", "博时蛇口产园REIT"],
      ["113050.SH", "南银转债"],
      ["123456.SZ", "转债"],
      ["000001.SH", "上证指数"],
    ] as const;
    for (const [code, name] of other) {
      expect(hardBlock(code, name, auction({ code }), DEFAULT_CONFIGS.b0, { name })).toBe("NOT_COMMON_STOCK");
    }
    expect(hardBlock("600000.SH", "浦发银行", auction(), DEFAULT_CONFIGS.b0, null)).toBe("NOT_IN_UNIVERSE");
    expect(hardBlock("600000.SH", "浦发银行", auction(), DEFAULT_CONFIGS.b0, { name: "  " })).toBe("NOT_IN_UNIVERSE");
    expect(hardBlock("600000.SH", "浦发银行", auction(), DEFAULT_CONFIGS.b0, { name: "600000.SH" })).toBe("NOT_IN_UNIVERSE");
    expect(hardBlock("688001.SH", "华兴源创", auction({ code: "688001.SH" }), DEFAULT_CONFIGS.b0, { name: "华兴源创" })).toBeNull();
    expect(hardBlock("830001.BJ", "北交", auction({ code: "830001.BJ" }), DEFAULT_CONFIGS.b0, { name: "北交" })).toBe("BSE_EXCLUDED");
  });

  it("recovers auction high, low and vwap from raw JSON when the columns are empty", () => {
    const remapped = remapStoredAuction({
      code: "600000.SH", name: "浦发银行", gap: 0.01, price: 10, volume: 1000, amount: 10000, volRatio: null,
      turnover: 0.01, floatMcap: 1, preClose: 9.9, capturedAt: 1, late: false, auctionHigh: null, auctionLow: null, auctionVwap: null,
      rawJson: JSON.stringify({ ts_code: "600000.SH", high: 10.4, low: 9.8, vwap: 10.1, volume_ratio: 1 }),
    });
    expect(remapped.auctionHigh).toBe(10.4);
    expect(remapped.auctionLow).toBe(9.8);
    expect(remapped.auctionVwap).toBe(10);
  });
});

describe("Sophia matrix and the three 9.5% layers", () => {
  it("starts at 100 and applies the published deductions", () => {
    expect(checkSophia(sophia()).score).toBe(100);
    const far = checkSophia(sophia({ openPrice: 12, ma5: 10, high20: 30, high250: 40 }));
    expect(far.items).toEqual(["①"]);
    expect(far.score).toBeCloseTo(85 * 0.98, 5);
    const through = checkSophia(sophia({ openPrice: 12.24, ma5: 12, high20: 12 }));
    expect(through.items).toEqual(["②", "④"]);
    expect(through.score).toBeCloseTo(82 * 0.85, 5);
    expect(checkSophia(sophia({ openPrice: 12, ma5: 12, high20: 12 })).items).not.toContain("④");
  });

  it("does not count a 1-board trap, and 3 items eliminate the name", () => {
    const one = checkSophia(sophia({ prevReturnPct: 8, openPct: 5, dayVolumeRatio: 5, prevLimitUp: true, streak: 1 }));
    expect(one.items).toEqual([]);
    expect(one.score).toBe(100);
    const three = checkSophia(sophia({ prevReturnPct: 8, openPct: 5, dayVolumeRatio: 5, prevLimitUp: true, streak: 3 }));
    expect(three.items).toEqual(["③"]);
    expect(three.score).toBeCloseTo(70 * 0.98, 5);
    const gone = checkSophia(sophia({ openPrice: 12, ma5: 10, code: "688001.SH", cum5Pct: 20 }));
    expect(gone.veto).toBe(true);
    expect(gone.score).toBe(0);
    const catalyst = checkSophia(sophia({ titles: ["股东减持计划"] }));
    expect(catalyst.items).toEqual([]);
    expect(catalyst.score).toBe(80);
  });

  it("keeps chase ×0.75 inside Sophia and the ≥9.5 ×0.3 on the final score only", () => {
    const chased = checkSophia(sophia({ openPct: 10, auctionVolatilityPct: 4 }));
    expect(chased.score).toBeCloseTo(90 * 0.75, 5);
    const agents = { ethan: 80, lucas: 60, edwin: 70, sophia: chased.score, mia: 50 };
    const final = synthesize({ agents, weights: LIVE_AGENT_WEIGHTS, veto: false, openPct: 10, code: "600000.SH" });
    const base = 80 * 0.2 + 60 * 0.1 + 70 * 0.25 + chased.score * 0.35 + 50 * 0.1;
    expect(final.finalScore).toBeCloseTo(base * 0.3, 2);
    expect(final.finalScore).not.toBeCloseTo(base * 0.3 * 0.75, 1);
    expect(synthesize({ agents: { ethan: 80, lucas: 60, edwin: 70, sophia: 100, mia: 50 }, veto: false, openPct: 9.5, code: "600000.SH" }).extremeApplied).toBe(true);
    expect(synthesize({ agents: { ethan: 80, lucas: 60, edwin: 70, sophia: 100, mia: 50 }, veto: false, openPct: 9.49, code: "600000.SH" }).extremeApplied).toBe(false);
    expect(checkSophia(sophia({ openPct: 9.5 })).score).toBe(100);
    const star = synthesize({ agents: { ethan: 80, lucas: 60, edwin: 70, sophia: 100, mia: 50 }, veto: false, openPct: 10, code: "688001.SH" });
    expect(star.extremeApplied).toBe(false);
    expect(star.finalScore).toBe(79.5);
    expect(synthesize({ agents: { ethan: 80, lucas: 60, edwin: 70, sophia: 100, mia: 50 }, veto: false, openPct: 19.5, code: "688001.SH" }).finalScore).toBeCloseTo(79.5 * 0.3, 2);
    expect(synthesize({ agents: { ethan: 80, lucas: 60, edwin: 70, sophia: 100, mia: 50 }, veto: true, openPct: 2 }).finalScore).toBe(Number.NEGATIVE_INFINITY);
  });
});

describe("tech score, T0 volatility and Lucas snapshot", () => {
  it("caps the tech score from the quality band", () => {
    expect(techScore({ sixDim: 100, quality: 90, t0: 1.2 })).toBe(89.5);
    expect(techScore({ sixDim: 100, quality: 50, t0: 1.2 })).toBe(60);
    expect(techScore({ sixDim: 100, quality: 70, t0: 1.2 })).toBe(75);
  });

  it("penalises high auction volatility and leaves a quiet print at 1", () => {
    expect(scoreT0({ openPct: 2, auctionVolatilityPct: 1 }).confirm).toBe(1);
    expect(scoreT0({ openPct: 2, auctionVolatilityPct: 4 }).confirm).toBe(1);
    expect(scoreT0({ openPct: 2, auctionVolatilityPct: 5 }).confirm).toBe(0.8);
    expect(scoreT0({ openPct: 2, auctionVolatilityPct: 7 }).confirm).toBe(0.6);
    expect(scoreT0({ openPct: 2 }).confirm).toBe(1);
  });

  it("applies the 0830 multipliers on the Lucas score in the published order", () => {
    expect(applySectorPack(40, "bullish", "600000.SH", "测试").score).toBeCloseTo(40 * 1.3 * 1.5 * 1.08, 2);
    expect(applySectorPack(40, "bullish", "688001.SH", "测试").score).toBeCloseTo(40 * 1.3 * 1.5 * 1.08 * 1.03, 2);
    expect(applySectorPack(40, "warning", "600000.SH", "测试").score).toBeCloseTo(10 * 0.92, 2);
    expect(applySectorPack(10, "warning", "600000.SH", "测试").score).toBe(0);
  });
});

describe("official book, defense injection and the elasticity channel", () => {
  it("turns the industry cap off and still diversifies Q1", () => {
    const rows = Array.from({ length: 8 }, (_, i) => ({ code: `60000${i}.SH`, industry: "银行", score: 100 - i }));
    expect(selectOfficialBook(rows, 8, false)).toHaveLength(8);
    expect(selectOfficialBook(rows, 8, true).length).toBeLessThan(8);
  });

  it("sorts a defense name by the same score and does not put a lower score first", () => {
    const composite = Array.from({ length: 8 }, (_, i) => ({ code: `A${i}`, score: 80 - i }));
    const defense = [{ code: "D1", score: 79 }, { code: "D2", score: 77.5 }];
    const book = injectDefense(composite, defense, 8);
    expect(book.book.map((row) => row.code)).toEqual(["A0", "A1", "D1", "A2", "D2", "A3", "A4", "A5"]);
    expect(book.book[0]?.code).toBe("A0");
    expect(book.injected).toEqual(["D1", "D2"]);
    expect(book.book).toHaveLength(8);
  });

  it("lets a defense name be first only when its score beats the best normal name, and caps at 2", () => {
    const composite = Array.from({ length: 8 }, (_, i) => ({ code: `A${i}`, score: 80 - i }));
    const one = injectDefense(composite, [{ code: "D1", score: 96 }, { code: "D2", score: 50 }], 8);
    expect(one.book[0]?.code).toBe("D1");
    expect(one.injected).toEqual(["D1"]);
    const defense = Array.from({ length: 5 }, (_, i) => ({ code: `D${i}`, score: 95 - i }));
    const book = injectDefense(composite, defense, 8);
    expect(book.injected).toEqual(["D0", "D1"]);
    expect(book.book.filter((row) => row.code.startsWith("D"))).toHaveLength(2);
    expect(book.book).toHaveLength(8);
  });

  it("drops an elasticity name when bias or the 3-day return is missing, and sorts by volume ratio", () => {
    const base = { openPct: 3, prevReturnPct: 8, bias5Pct: 1, cum3Pct: 5, streak: 0 };
    expect(elasticityRiskFail({ code: "600001.SH", ...base, dayVolumeRatio: 4, bias5Pct: null })).toBe("ELASTICITY_BIAS");
    expect(elasticityRiskFail({ code: "600001.SH", ...base, dayVolumeRatio: 4, cum3Pct: null })).toBe("ELASTICITY_CUM3");
    expect(elasticityRiskFail({ code: "600001.SH", ...base, dayVolumeRatio: 4, bias5Pct: 10 })).toBeNull();
    expect(elasticityRiskFail({ code: "600001.SH", ...base, dayVolumeRatio: 4, streak: 2 })).toBe("ELASTICITY_STREAK");
    const picked = selectElasticity([
      { code: "600001.SH", ...base, dayVolumeRatio: 4 },
      { code: "600003.SH", ...base, dayVolumeRatio: 6 },
      { code: "600002.SH", ...base, dayVolumeRatio: 6 },
      { code: "600004.SH", ...base, dayVolumeRatio: 3, bias5Pct: null },
    ]);
    expect(picked.map((row) => row.code)).toEqual(["600003.SH", "600002.SH", "600001.SH"]);
  });

  it("maps only the two confirmed weak labels onto a defense tier", () => {
    expect(defenseTierForRegime({ regime: "大跌", label: "竞价极端偏弱" })?.id).toBe("极端偏弱");
    expect(defenseTierForRegime({ regime: "下跌", label: "竞价偏弱" })?.id).toBe("偏弱");
    expect(defenseTierForRegime({ regime: "震荡偏弱", label: "竞价偏弱" })?.id).toBe("偏弱");
    expect(defenseTierForRegime({ regime: "超卖反弹", label: "竞价偏弱（无确认）" })).toBeNull();
  });
});
