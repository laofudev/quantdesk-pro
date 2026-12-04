import { describe, expect, it } from "vitest";
import {
  B0_LOGIC_VERSION,
  DEFAULT_WEIGHTS,
  REGIME_WEIGHTS,
  catalystScore,
  checkConfirms,
  classifySectorHeat,
  grabRankByAmount,
  hasNegativeCatalyst,
  judgeRegime,
  scoreCapital,
  scoreEthanParts,
  scoreLucas,
  scoreMia,
  scoreMomentum,
  scorePosition,
  scoreQuality,
  scoreTrend,
  titleFromStructuredAnnouncement,
  trimmedMean,
} from "./b0";
import { edwinScore } from "./factors";

describe("B0 logic version", () => {
  it("is 1.4.0", () => expect(B0_LOGIC_VERSION).toBe("1.4.0"));
});

describe("regime (1.0 judgeRegime)", () => {
  it("trimmedMean drops 2% tails", () => {
    const values = Array.from({ length: 100 }, (_, i) => i);
    expect(trimmedMean(values, 0.02)).toBe(49.5);
    expect(trimmedMean([], 0.02)).toBe(0);
  });

  it("TM≤-0.25% and ≥3 confirms → 大跌 / 竞价极端偏弱", () => {
    const r = judgeRegime({
      openPcts: Array(100).fill(-1.2),
      sectorAdvRatio: 0.2, limitDownCount: 30, stockAdvRatio: 0.2, overnightIdxAvg: -1,
    });
    expect(r.label).toBe("竞价极端偏弱");
    expect(r.regime).toBe("大跌");
    expect(r.confirms).toHaveLength(4);
    expect(r.weights).toEqual(REGIME_WEIGHTS["大跌"]);
  });

  it("1–2 down confirms → 下跌 / 竞价偏弱", () => {
    const r = judgeRegime({
      openPcts: Array(100).fill(-0.4),
      sectorAdvRatio: 0.14, limitDownCount: 0, limitUpCount: 0, stockAdvRatio: 0.19, overnightIdxAvg: 0,
    });
    expect(r.confirms).toHaveLength(2);
    expect(r.label).toBe("竞价偏弱");
    expect(r.regime).toBe("下跌");
    expect(r.weights).toEqual(REGIME_WEIGHTS["下跌"]);
  });

  it("weak open with no confirms stays 超卖反弹; an up day with zero confirms is 震荡均衡", () => {
    expect(judgeRegime({ openPcts: Array(100).fill(-0.4), limitDownCount: 0, stockAdvRatio: 0.8, sectorAdvRatio: 0.8 }).regime).toBe("超卖反弹");
    expect(judgeRegime({ openPcts: Array(100).fill(0.3), limitDownCount: 0 }).regime).toBe("震荡均衡");
    expect(judgeRegime({ openPcts: Array(100).fill(1.0), limitDownCount: 0 }).regime).toBe("震荡均衡");
    expect(judgeRegime({ openPcts: Array(100).fill(0), limitDownCount: 0 }).regime).toBe("震荡均衡");
  });

  it("9 regimes plus default weights sum to 1", () => {
    expect(Object.keys(REGIME_WEIGHTS)).toHaveLength(9);
    for (const [k, w] of Object.entries(REGIME_WEIGHTS)) {
      const sum = w.ethan + w.lucas + w.edwin + w.sophia + w.mia;
      expect(sum, k).toBeCloseTo(1, 9);
    }
    const d = DEFAULT_WEIGHTS;
    expect(d.ethan + d.lucas + d.edwin + d.sophia + d.mia).toBeCloseTo(1, 9);
  });

  it("checkConfirms skips overnight when omitted, and one limit-down confirm is 下跌", () => {
    const confirms = checkConfirms({ openPcts: [], limitDownCount: 20, stockAdvRatio: 0.5, sectorAdvRatio: 0.5 });
    expect(confirms).toEqual(["跌停>10只"]);
    expect(judgeRegime({ openPcts: Array(100).fill(-0.4), limitDownCount: 20, limitUpCount: 0, sectorAdvRatio: 0.5, stockAdvRatio: 0.5 }).regime).toBe("下跌");
    expect(judgeRegime({ openPcts: Array(100).fill(-0.4), limitDownCount: 20, limitUpCount: 0, sectorAdvRatio: 0.14, stockAdvRatio: 0.5 }).regime).toBe("下跌");
  });
});

describe("Ethan quality / capital / position", () => {
  it("quality uses PE/PB/ROE and is 50 when all missing", () => {
    expect(scoreQuality({})).toBe(50);
    expect(scoreQuality({ pe: 20 })).toBe(70);
    expect(scoreQuality({ pe: -1, pb: 3 })).toBe(70);
    expect(scoreQuality({ pe: 20, roe: 0.09 })).toBe(85);
    expect(scoreQuality({ pe: 80, pb: 8, roe: 0.05 })).toBe(55);
  });

  it("capital blends volume expansion, full-market grab rank, and 连板", () => {
    expect(scoreCapital({})).toBe(50);
    // ve>=1.6 → 85 w0.4; grab front 5% → 90 w0.35; streak 3 → 80 w0.25
    const s = scoreCapital({ volumeExpansion: 1.7, grabRankPct: 0.02, streak: 3 });
    expect(s).toBeCloseTo((85 * 0.4 + 90 * 0.35 + 80 * 0.25), 2);
  });

  it("trend / position / momentum match 1.0 buckets", () => {
    expect(scoreTrend(12, 11, 10)).toBe(85);
    expect(scoreTrend(12, 11, 13)).toBe(70);
    expect(scoreTrend(null, 11, 10)).toBe(50);
    expect(scorePosition(10.2, 10, 10)).toBe(85);
    expect(scorePosition(10.4, 10, 10)).toBe(70);
    expect(scorePosition(10.9, 10, 10)).toBe(35);
    expect(scoreMomentum(0.1)).toBe(80);
    expect(scoreMomentum(-0.1)).toBe(35);
    expect(scoreMomentum(null)).toBe(50);
  });

  it("ethan weighted sum plus bonus is clamped", () => {
    const score = scoreEthanParts({
      trend: 85, capital: 50, quality: 70, position: 85, momentum: 80, safety: 80,
      tech_bonus: 5, bonus_hits: ["均线多头 +5"],
    });
    expect(score).toBeGreaterThan(70);
    expect(score).toBeLessThanOrEqual(100);
  });
});

describe("grab rank is full-market", () => {
  it("ranks by auction amount, 0 = largest", () => {
    const ranks = grabRankByAmount([
      { code: "A", amount: 100 },
      { code: "B", amount: 50 },
      { code: "C", amount: 10 },
      { code: "D", amount: null },
    ]);
    expect(ranks.get("A")).toBe(0);
    expect(ranks.get("C")).toBe(1);
    expect(ranks.has("D")).toBe(false);
  });
});

function clamp(v: number) { return Math.max(0, Math.min(100, Math.round(v * 100) / 100)); }

describe("Lucas", () => {
  it("adds peer, sector strength, rank, hot multiplier, weak penalty, and catalysts", () => {
    const base = scoreLucas({
      peersSelected: 5, sectorPct: 6, rankInSector: 1, hotSector: false, weakSector: false, openPct: 1, bias5Pct: 1,
    });
    expect(base.score).toBe(50 + 12 + 6 + 3 + 1);
    const hot = scoreLucas({
      peersSelected: 2, sectorPct: 0, rankInSector: 9, hotSector: true, weakSector: false, openPct: 1, bias5Pct: 1,
    });
    // (50+8+1)*1.3 + 1
    expect(hot.score).toBeCloseTo(clamp((50 + 8 + 1) * 1.3 + 1), 2);
    const weak = scoreLucas({
      peersSelected: 1, sectorPct: 0, rankInSector: 9, hotSector: false, weakSector: true, openPct: 5, bias5Pct: 0,
      titles: ["股东拟减持"],
    });
    expect(weak.hits.some((h) => h.includes("弱势板块"))).toBe(true);
    expect(hasNegativeCatalyst(["股东拟减持"])).toBe("减持");
    expect(catalystScore(["关于回购股份的公告"]).score).toBe(5);
    expect(catalystScore([])).toEqual({ score: 1, hit: "无公告（中性 +1）" });
  });

  it("marks top/bottom 20% of sectors as hot/weak", () => {
    const map = new Map(
      Array.from({ length: 10 }, (_, i) => [`I${i}`, { meanGapPct: 10 - i, count: 5 }] as const),
    );
    const { hot, weak } = classifySectorHeat(map);
    expect(hot.has("I0")).toBe(true);
    expect(weak.has("I9")).toBe(true);
    expect(hot.size).toBe(2);
  });
});

describe("T0 and Mia", () => {
  it("Mia maps excess open vs TM", () => {
    expect(scoreMia(3, 1).score).toBe(70);
  });
});

describe("Edwin style without finance", () => {
  it("uses the published 40/35/25 style mix and the old numeric cutoffs as the missing bucket boundaries", () => {
    const mid = edwinScore({ regime: "震荡均衡", floatMcap: 1e10, amp20: 0.05, ret60: 0, finance: null, pe: 15 });
    const style = 70 * 0.4 + 70 * 0.35 + 60 * 0.25;
    expect(mid).toBeCloseTo(0.5 * style + 0.5 * 50, 5);
    expect(edwinScore({ regime: "均衡", floatMcap: 1, amp20: 0, ret60: 0, finance: null })).toBeCloseTo(53.75, 5);
  });
});

describe("structured announcement titles", () => {
  it("maps Tushare structured rows onto 1.0 keywords", () => {
    expect(titleFromStructuredAnnouncement("repurchase", {})).toBe("回购");
    expect(titleFromStructuredAnnouncement("holdertrade", { inDe: "IN" })).toBe("增持");
    expect(titleFromStructuredAnnouncement("holdertrade", { inDe: "DE" })).toBe("减持");
    expect(titleFromStructuredAnnouncement("forecast", { type: "预增" })).toBe("预增");
    expect(titleFromStructuredAnnouncement("forecast", { type: "首亏" })).toBe("预亏");
  });
});

import { fromDailyBasicRow, fromLimitListRow } from "./b0-prefetch";

describe("Tushare row mappers", () => {
  it("parses daily_basic PE/PB", () => {
    const row = fromDailyBasicRow({ ts_code: "000001.SZ", trade_date: "20261127", pe: "8.5", pe_ttm: "7.2", pb: "0.9" });
    expect(row).toEqual({ code: "000001.SZ", date: "2026-11-27", pe: 8.5, peTtm: 7.2, pb: 0.9, totalMv: null, turnoverRate: null });
    expect(fromDailyBasicRow({ ts_code: "000001.SZ", trade_date: "20261127", turnover_rate: 0.5 })?.turnoverRate).toBeCloseTo(0.005);
    expect(fromDailyBasicRow({ ts_code: "000001.SZ", trade_date: "20261127", total_mv: 123456.78 })?.totalMv).toBeCloseTo(1_234_567_800, 2);
  });

  it("parses limit_list_d U/D/Z and rejects junk", () => {
    expect(fromLimitListRow({ ts_code: "000001.SZ", trade_date: "20261127", limit: "U", limit_times: 3 })).toEqual({
      code: "000001.SZ", date: "2026-11-27", kind: "U", limitTimes: 3,
    });
    expect(fromLimitListRow({ ts_code: "000001.SZ", trade_date: "20261127", limit: "D", limit_times: 1 })?.kind).toBe("D");
    expect(fromLimitListRow({ ts_code: "000001.SZ", trade_date: "20261127", limit: "X" })).toBeNull();
  });
});
