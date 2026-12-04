import { describe, expect, it } from "vitest";
import { REGIME_WEIGHTS, judgeRegime, weightsForRegime } from "./b0";
import { alphaxFinal20261202, bestTrackScore, b0TapeFilters, sectorPackForDate, type PriorLiquidity } from "./b0-align";
import { volumeRatioTable, type VolumeRatioMeasureRow } from "./volume-ratio-measure";

const TRACK: Record<string, "A" | "B"> = { T1: "A", T2: "B" };

/** Alpha-X 2026-12-02 agent-scoring tape. `amount` is the auction print in yuan. */
const TAPE = [
  { code: "300416.SZ", name: "苏试试验", open: 6.15, vr: 2.8444, track: "T1", p1: 30.71, amount: 23947451.61, ethan: 86.3, t0: 0.6554, lucas: 31, edwin: 39.0, sophia: 0, mia: 90, final: 25.61 },
  { code: "000034.SZ", name: "神州数码", open: 6.98, vr: 6.81382, track: "T1", p1: 37.14, amount: 93582195.0, ethan: 71.2, t0: 0.6686, lucas: 29, edwin: 28.0, sophia: 1, mia: 90, final: 23.69 },
  { code: "002897.SZ", name: "意华股份", open: 3.34, vr: 6.87981, track: "T1", p1: 41.94, amount: 49940800.0, ethan: 72.2, t0: 0.6873, lucas: 21, edwin: 38.5, sophia: 1, mia: 90, final: 21.77 },
  { code: "002281.SZ", name: "光迅科技", open: 1.99, vr: 2.84427, track: "T2", p1: 16.98, amount: 115143448.0, ethan: 62.6, t0: 0.6141, lucas: 44, edwin: 40.5, sophia: 2, mia: 90, final: 19.98 },
  { code: "600839.SH", name: "四川长虹", open: 2.17, vr: 1.97528, track: "T1", p1: 33.71, amount: 61978667.0, ethan: 62.2, t0: 0.5991, lucas: 37, edwin: 35.5, sophia: 0, mia: 90, final: 19.57 },
  { code: "000889.SZ", name: "中嘉博创", open: 6.34, vr: 10.7668, track: "T1", p1: 40.6, amount: 92882920.0, ethan: 52.0, t0: 0.6493, lucas: 55, edwin: 24.0, sophia: 2, mia: 90, final: 18.1 },
  { code: "600392.SH", name: "盛和资源", open: 1.29, vr: 8.24232, track: "T2", p1: 12.18, amount: 65601818.0, ethan: 44.1, t0: 0.6466, lucas: 23, edwin: 45.0, sophia: 0, mia: 10, final: 15.82 },
  { code: "000062.SZ", name: "深圳华强", open: 1.86, vr: 6.34889, track: "T2", p1: 21.82, amount: 55789380.0, ethan: 55.6, t0: 0.6852, lucas: 15, edwin: 45.0, sophia: 2, mia: 90, final: 15.69 },
  { code: "002585.SZ", name: "双星新材", open: 3.34, vr: 9.40277, track: "T1", p1: 44.96, amount: 38934784.0, ethan: 44.7, t0: 0.668, lucas: 26, edwin: 35.0, sophia: 1, mia: 90, final: 15.46 },
  { code: "605376.SH", name: "博迁新材", open: 2.12, vr: 2.72182, track: "T1", p1: 34.51, amount: 31272176.0, ethan: 44.3, t0: 0.6341, lucas: 24, edwin: 35.5, sophia: 0, mia: 10, final: 15.19 },
  { code: "603067.SH", name: "振华股份", open: 1.95, vr: 5.49846, track: "T2", p1: 20.67, amount: 42580317.0, ethan: 49.8, t0: 0.6659, lucas: 36, edwin: 34.0, sophia: 2, mia: 90, final: 14.81 },
  { code: "603186.SH", name: "华正新材", open: 4.82, vr: 3.42284, track: "T1", p1: 34.75, amount: 86574936.0, ethan: 51.4, t0: 0.6561, lucas: 17, edwin: 31.0, sophia: 2, mia: 90, final: 13.96 },
  { code: "600980.SH", name: "北矿科技", open: 7.23, vr: 23.3989, track: "T1", p1: 57.54, amount: 30291370.0, ethan: 44.3, t0: 0.6711, lucas: 19, edwin: 34.0, sophia: 2, mia: 90, final: 12.99 },
  { code: "301575.SZ", name: "艾芬达", open: 3.19, vr: 1.59371, track: "T1", p1: 35.29, amount: 16065238.0, ethan: 79.0, t0: 0.7139, lucas: 33, edwin: 36.5, sophia: 0, mia: 90, final: 12.31 },
  { code: "000409.SZ", name: "云鼎科技", open: 1.7, vr: 6.4208, track: "T2", p1: 21.84, amount: 9076743.0, ethan: 72.5, t0: 0.6659, lucas: 26, edwin: 34.0, sophia: 0, mia: 90, final: 12.29 },
  { code: "002298.SZ", name: "中电鑫龙", open: 3.8, vr: 2.37242, track: "T1", p1: 31.45, amount: 13125740.0, ethan: 78.0, t0: 0.642, lucas: 33, edwin: 33.5, sophia: 0, mia: 90, final: 11.67 },
  { code: "605338.SH", name: "巴比食品", open: 5.79, vr: 8.78701, track: "T1", p1: 37.12, amount: 14236172.0, ethan: 70.1, t0: 0.6833, lucas: 27, edwin: 29.5, sophia: 0, mia: 10, final: 10.74 },
  { code: "603051.SH", name: "鹿山新材", open: 5.56, vr: 4.71763, track: "T1", p1: 31.78, amount: 18916986.0, ethan: 65.9, t0: 0.619, lucas: 40, edwin: 31.0, sophia: 0, mia: 90, final: 10.28 },
  { code: "000848.SZ", name: "承德露露", open: 5.67, vr: 6.90831, track: "T1", p1: 34.63, amount: 16591777.83, ethan: 61.7, t0: 0.6502, lucas: 34, edwin: 39.5, sophia: 0, mia: 10, final: 10.07 },
  { code: "300943.SZ", name: "春晖智控", open: 4.21, vr: 2.16139, track: "T1", p1: 32.01, amount: 11307250.0, ethan: 76.0, t0: 0.6236, lucas: 33, edwin: 34.5, sophia: 2, mia: 90, final: 9.66 },
] as const;

const prior: PriorLiquidity = { turnover: 0.02, amount: 80_000_000, pe: 18, peTtm: 16, totalMcap: 2e10, basicsPresent: true };

function tape(auctionAmount: number | null) {
  return b0TapeFilters({
    openPct: 2, price: 10, preClose: 9.8, volRatio: 2, auctionVolRatio5d: 1.4, vwap: 10.05,
    auctionAmount, prior, netMargin: null, minTurnover: 0.005, minAmount: 5_000_000, minVolRatio: 1,
  });
}

describe("B0 1.3.3 first passing track", () => {
  it("takes B when B and D both pass, and A when A is first", () => {
    expect(bestTrackScore(0.75, 20.3279)).toEqual({ score: 28.83, track: "B" });
    expect(bestTrackScore(1.86, 6.34889)).toEqual({ score: 21.82, track: "B" });
    expect(bestTrackScore(5.79, 8.78701)).toEqual({ score: 37.12, track: "A" });
    expect(bestTrackScore(7.23, 23.3989)).toEqual({ score: 57.54, track: "A" });
  });

  it("matches the 20-name tape on score and track", () => {
    const misses: string[] = [];
    for (const row of TAPE) {
      const got = bestTrackScore(row.open, row.vr);
      const trackOk = got?.track === TRACK[row.track];
      const scoreOk = got != null && Math.abs(got.score - row.p1) < 0.011;
      if (!trackOk || !scoreOk) misses.push(`${row.name} got ${got?.score}/${got?.track} want ${row.p1}/${TRACK[row.track]}`);
    }
    expect(misses).toEqual([]);
  });
});

describe("B0 1.3.3 auction amount floor", () => {
  it("keeps every fixture name and drops the five old prints under 500万", () => {
    for (const row of TAPE) expect(tape(row.amount).veto, row.name).not.toBe("AUCTION_AMOUNT_LOW");
    for (const amount of [1_771_000, 4_975_000, 2_500_000, 981_000, 509_000]) {
      const row = tape(amount);
      expect(row.veto).toBe("AUCTION_AMOUNT_LOW");
      expect(row.defenseLiquidity).toBe(true);
    }
    expect(tape(80_000_000).events.some((event) => event.rule === "DAY_AMOUNT_LOW")).toBe(false);
  });
});

describe("B0 1.3.3 local regime shares", () => {
  it("2026-12-02 with share inputs and 11 limit-ups is 震荡均衡", () => {
    const row = judgeRegime({
      openPcts: Array(100).fill(0.29),
      limitDownCount: 2,
      limitUpCount: 11,
      sectorAdvRatio: 1.39 / (1 + 1.39),
      stockAdvRatio: 0.643,
    });
    expect(row.regime).toBe("震荡均衡");
    expect(row.label).toBe("震荡");
    expect(row.upConfirms).toEqual([]);
    expect(row.weights).toEqual(REGIME_WEIGHTS["震荡均衡"]);
    expect(weightsForRegime(row.regime).weights).toEqual({ ethan: 0.25, lucas: 0.1, edwin: 0.2, sophia: 0.3, mia: 0.15 });
  });

  it("2026-11-19 share 0.292 plus two other down confirms is 大跌", () => {
    const row = judgeRegime({
      openPcts: Array(100).fill(-0.28),
      sectorAdvRatio: 0.19,
      stockAdvRatio: 0.292,
      limitDownCount: 21,
      limitUpCount: 0,
    });
    expect(row.confirms).toEqual(["板块上涨占比<0.30", "跌停>10只", "个股上涨占比<0.30"]);
    expect(row.regime).toBe("大跌");
    expect(row.weights).toEqual({ ethan: 0.15, lucas: 0.1, edwin: 0.25, sophia: 0.4, mia: 0.1 });
  });
});

describe("B0 1.3.3 sector list date", () => {
  it("uses the list only on 2026-12-01", () => {
    expect(sectorPackForDate("半导体", "2026-12-01").kind).toBe("bullish");
    expect(sectorPackForDate("黄金", "2026-12-01").kind).toBe("warning");
    const later = sectorPackForDate("半导体", "2026-12-02");
    expect(later.kind).toBe("none");
    expect(later.reason).toContain("不等于");
    expect(later.reason).toContain("2026-12-02");
    expect(sectorPackForDate("半导体", "2026-11-20").kind).toBe("none");
    expect(sectorPackForDate("不存在的行业", "2026-12-01").reason).toContain("未命中");
  });
});

describe("B0 1.3.3 2026-12-02 synthesis", () => {
  function scoreOf(row: (typeof TAPE)[number], over: Partial<{ mia: number; sophia: number; amount: number }> = {}) {
    return alphaxFinal20261202({
      ethan: row.ethan,
      t0: row.t0,
      lucas: row.lucas,
      edwin: row.edwin,
      sophiaLevel: over.sophia ?? row.sophia,
      auctionAmount: over.amount ?? row.amount,
    });
  }

  it("reports a residual for every name and keeps Mia and Sophia raw out of the score", () => {
    const residuals = TAPE.map((row) => {
      const got = scoreOf(row);
      return { name: row.name, want: row.final, got: got.final, residual: Math.round((got.final - row.final) * 1000) / 1000 };
    });
    expect(residuals.map((row) => [row.name, row.residual])).toEqual([
      ["苏试试验", 0], ["神州数码", -2.55], ["意华股份", -0.01], ["光迅科技", -2.53], ["四川长虹", 0],
      ["中嘉博创", -2.65], ["盛和资源", -0.01], ["深圳华强", 0], ["双星新材", 0.01], ["博迁新材", 0.01],
      ["振华股份", 0], ["华正新材", 0], ["北矿科技", 0], ["艾芬达", 0.01], ["云鼎科技", -1.28],
      ["中电鑫龙", 0], ["巴比食品", 0], ["鹿山新材", 0], ["承德露露", 0], ["春晖智控", 0],
    ]);
    const within = residuals.filter((row) => Math.abs(row.residual) <= 0.02);
    expect(within).toHaveLength(16);
    const first = TAPE[0]!;
    expect(scoreOf(first).final).toBe(scoreOf(first, { mia: first.mia === 90 ? 10 : 90 }).final);
    expect(scoreOf(first, { sophia: 0 }).final).toBe(scoreOf(first).final);
    const low = alphaxFinal20261202({ ethan: 50, t0: 0.6, lucas: 30, edwin: 30, sophiaLevel: 0, auctionAmount: 19_990_000 });
    const high = alphaxFinal20261202({ ethan: 50, t0: 0.6, lucas: 30, edwin: 30, sophiaLevel: 0, auctionAmount: 20_010_000 });
    expect(low.amountMult).toBe(0.5);
    expect(high.amountMult).toBe(1);
    expect(low.final / high.final).toBeCloseTo(0.5, 2);
    const ranked = [...TAPE].map((row) => ({ name: row.name, final: scoreOf(row).final })).sort((a, b) => b.final - a.final || a.name.localeCompare(b.name, "zh"));
    expect(ranked.slice(0, 8).map((row) => row.name)).toEqual(["苏试试验", "意华股份", "神州数码", "四川长虹", "光迅科技", "盛和资源", "深圳华强", "双星新材"]);
    expect(residuals.map((row) => `${row.name} ${row.residual}`).join("\n")).toContain("苏试试验");
  });
});

describe("B0 1.3.3 volume-ratio measurement", () => {
  it("prints the 20 names and marks every stored source 找不到", () => {
    const rows: VolumeRatioMeasureRow[] = TAPE.map((row) => ({
      code: row.code,
      name: row.name,
      fixture: row.vr,
      vendor: null,
      tushareRaw: null,
      fromBars: null,
      b0VolRatio: null,
    }));
    const table = volumeRatioTable(rows);
    expect(table.match(/找不到/g)?.length).toBe(20 * 4);
    expect(table).toContain("8.78701");
    expect(table).toContain("6.34889");
    expect(rows.every((row) => row.vendor == null && row.tushareRaw == null && row.fromBars == null && row.b0VolRatio == null)).toBe(true);
  });
});
