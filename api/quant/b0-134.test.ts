import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIGS } from "@contracts/quant";
import { B0_LOGIC_VERSION } from "./b0";
import {
  ALPHAX_BOOST_PACKS,
  alphaxBoostHit,
  alphaxBoostPackForDate,
  alphaxFinal20261202,
  alphaxSectorBonusEnabled,
  BULLISH_SECTORS_20261201,
} from "./b0-align";

/** Alpha-X 2026-12-02 agent-scoring tape with coarse `industry` labels. */
const TAPE = [
  { code: "300416.SZ", name: "苏试试验", ethan: 86.3, t0: 0.6554, lucas: 31, edwin: 39.0, sophia: 0, amount: 23947451.61, final: 25.61, industry: "电器仪表" },
  { code: "000034.SZ", name: "神州数码", ethan: 71.2, t0: 0.6686, lucas: 29, edwin: 28.0, sophia: 1, amount: 93582195.0, final: 23.69, industry: "软件服务" },
  { code: "002897.SZ", name: "意华股份", ethan: 72.2, t0: 0.6873, lucas: 21, edwin: 38.5, sophia: 1, amount: 49940800.0, final: 21.77, industry: "元器件" },
  { code: "002281.SZ", name: "光迅科技", ethan: 62.6, t0: 0.6141, lucas: 44, edwin: 40.5, sophia: 2, amount: 115143448.0, final: 19.98, industry: "通信设备" },
  { code: "600839.SH", name: "四川长虹", ethan: 62.2, t0: 0.5991, lucas: 37, edwin: 35.5, sophia: 0, amount: 61978667.0, final: 19.57, industry: "家用电器" },
  { code: "000889.SZ", name: "中嘉博创", ethan: 52.0, t0: 0.6493, lucas: 55, edwin: 24.0, sophia: 2, amount: 92882920.0, final: 18.1, industry: "通信设备" },
  { code: "600392.SH", name: "盛和资源", ethan: 44.1, t0: 0.6466, lucas: 23, edwin: 45.0, sophia: 0, amount: 65601818.0, final: 15.82, industry: "小金属" },
  { code: "000062.SZ", name: "深圳华强", ethan: 55.6, t0: 0.6852, lucas: 15, edwin: 45.0, sophia: 2, amount: 55789380.0, final: 15.69, industry: "元器件" },
  { code: "002585.SZ", name: "双星新材", ethan: 44.7, t0: 0.668, lucas: 26, edwin: 35.0, sophia: 1, amount: 38934784.0, final: 15.46, industry: "塑料" },
  { code: "605376.SH", name: "博迁新材", ethan: 44.3, t0: 0.6341, lucas: 24, edwin: 35.5, sophia: 0, amount: 31272176.0, final: 15.19, industry: "小金属" },
  { code: "603067.SH", name: "振华股份", ethan: 49.8, t0: 0.6659, lucas: 36, edwin: 34.0, sophia: 2, amount: 42580317.0, final: 14.81, industry: "化工原料" },
  { code: "603186.SH", name: "华正新材", ethan: 51.4, t0: 0.6561, lucas: 17, edwin: 31.0, sophia: 2, amount: 86574936.0, final: 13.96, industry: "元器件" },
  { code: "600980.SH", name: "北矿科技", ethan: 44.3, t0: 0.6711, lucas: 19, edwin: 34.0, sophia: 2, amount: 30291370.0, final: 12.99, industry: "元器件" },
  { code: "301575.SZ", name: "艾芬达", ethan: 79.0, t0: 0.7139, lucas: 33, edwin: 36.5, sophia: 0, amount: 16065238.0, final: 12.31, industry: "家用电器" },
  { code: "000409.SZ", name: "云鼎科技", ethan: 72.5, t0: 0.6659, lucas: 26, edwin: 34.0, sophia: 0, amount: 9076743.0, final: 12.29, industry: "软件服务" },
  { code: "002298.SZ", name: "中电鑫龙", ethan: 78.0, t0: 0.642, lucas: 33, edwin: 33.5, sophia: 0, amount: 13125740.0, final: 11.67, industry: "电气设备" },
  { code: "605338.SH", name: "巴比食品", ethan: 70.1, t0: 0.6833, lucas: 27, edwin: 29.5, sophia: 0, amount: 14236172.0, final: 10.74, industry: "食品" },
  { code: "603051.SH", name: "鹿山新材", ethan: 65.9, t0: 0.619, lucas: 40, edwin: 31.0, sophia: 0, amount: 18916986.0, final: 10.28, industry: "塑料" },
  { code: "000848.SZ", name: "承德露露", ethan: 61.7, t0: 0.6502, lucas: 34, edwin: 39.5, sophia: 0, amount: 16591777.83, final: 10.07, industry: "软饮料" },
  { code: "300943.SZ", name: "春晖智控", ethan: 76.0, t0: 0.6236, lucas: 33, edwin: 34.5, sophia: 2, amount: 11307250.0, final: 9.66, industry: "机械基件" },
] as const;

const BOOST_HITS = ["神州数码", "光迅科技", "中嘉博创", "云鼎科技"] as const;

function scoreOf(row: (typeof TAPE)[number], sectorBoost: boolean) {
  return alphaxFinal20261202({
    ethan: row.ethan,
    t0: row.t0,
    lucas: row.lucas,
    edwin: row.edwin,
    sophiaLevel: row.sophia,
    auctionAmount: row.amount,
    sectorBoost,
  });
}

describe("B0 1.3.4 research sector bonus defaults", () => {
  it("keeps the flag off by default and stays on 1.3.4", () => {
    expect(B0_LOGIC_VERSION).toBe("1.4.0");
    expect(DEFAULT_CONFIGS.b0.alphaxSectorBonus).toBeUndefined();
    expect(DEFAULT_CONFIGS.b0.alphaxSynth).toBeUndefined();
    expect(alphaxSectorBonusEnabled(false, undefined)).toBe(false);
    expect(alphaxSectorBonusEnabled(false, false)).toBe(false);
  });

  it("never enables the bonus on the official path even when the flag is on", () => {
    expect(alphaxSectorBonusEnabled(true, true)).toBe(false);
    expect(alphaxSectorBonusEnabled(false, true)).toBe(true);
  });
});

describe("B0 1.3.4 same-day Alpha-X boost pack", () => {
  it("loads only the decision-day pack and stays separate from B0's 31 names", () => {
    const pack = alphaxBoostPackForDate("2026-12-02");
    expect(pack?.asOf).toBe("2026-12-02");
    expect(pack?.boost).toEqual(ALPHAX_BOOST_PACKS["2026-12-02"]);
    expect(alphaxBoostPackForDate("2026-12-01")).toBeNull();
    expect(alphaxBoostPackForDate("2026-11-20")).toBeNull();
    expect(ALPHAX_BOOST_PACKS["2026-12-02"]).not.toEqual(BULLISH_SECTORS_20261201);
    expect(ALPHAX_BOOST_PACKS["2026-12-02"]!.length).toBeLessThan(BULLISH_SECTORS_20261201.length);
  });

  it("matches coarse industry by exact equality only", () => {
    const boost = ALPHAX_BOOST_PACKS["2026-12-02"]!;
    expect(alphaxBoostHit("通信设备", boost)).toBe("通信设备");
    expect(alphaxBoostHit("软件服务", boost)).toBe("软件服务");
    expect(alphaxBoostHit("通信", boost)).toBeNull();
    expect(alphaxBoostHit("通信设备制造", boost)).toBeNull();
    expect(alphaxBoostHit("未知", boost)).toBeNull();
  });
});

describe("B0 1.3.4 flag off equals 1.3.3 formula", () => {
  it("keeps the un-bonused residuals and top 8 when sectorBoost is off", () => {
    const residuals = TAPE.map((row) => {
      const got = scoreOf(row, false);
      return { name: row.name, residual: Math.round((got.final - row.final) * 1000) / 1000 };
    });
    expect(residuals.map((row) => [row.name, row.residual])).toEqual([
      ["苏试试验", 0], ["神州数码", -2.55], ["意华股份", -0.01], ["光迅科技", -2.53], ["四川长虹", 0],
      ["中嘉博创", -2.65], ["盛和资源", -0.01], ["深圳华强", 0], ["双星新材", 0.01], ["博迁新材", 0.01],
      ["振华股份", 0], ["华正新材", 0], ["北矿科技", 0], ["艾芬达", 0.01], ["云鼎科技", -1.28],
      ["中电鑫龙", 0], ["巴比食品", 0], ["鹿山新材", 0], ["承德露露", 0], ["春晖智控", 0],
    ]);
    const ranked = [...TAPE].map((row) => ({ name: row.name, final: scoreOf(row, false).final }))
      .sort((a, b) => b.final - a.final || a.name.localeCompare(b.name, "zh"));
    expect(ranked.slice(0, 8).map((row) => row.name)).toEqual([
      "苏试试验", "意华股份", "神州数码", "四川长虹", "光迅科技", "盛和资源", "深圳华强", "双星新材",
    ]);
  });
});

describe("B0 1.3.4 same-day coarse industry bonus", () => {
  it("hits only 神州数码 / 光迅科技 / 中嘉博创 / 云鼎科技 on the 20-name sample", () => {
    const pack = alphaxBoostPackForDate("2026-12-02")!;
    const hits = TAPE.filter((row) => alphaxBoostHit(row.industry, pack.boost) != null).map((row) => row.name);
    expect(hits).toEqual([...BOOST_HITS]);
    expect(new Set(TAPE.filter((row) => hits.includes(row.name)).map((row) => row.industry))).toEqual(new Set(["通信设备", "软件服务"]));
  });

  it("applies Lucas×1.5 then final×1.08 and lifts 中嘉博创 into top 8", () => {
    const pack = alphaxBoostPackForDate("2026-12-02")!;
    const ranked = TAPE.map((row) => {
      const hit = alphaxBoostHit(row.industry, pack.boost) != null;
      const got = scoreOf(row, hit);
      return { name: row.name, final: got.final, hit, sectorBoostApplied: got.sectorBoostApplied };
    }).sort((a, b) => b.final - a.final || a.name.localeCompare(b.name, "zh"));

    expect(ranked.filter((row) => row.hit).map((row) => row.name).sort()).toEqual([...BOOST_HITS].sort());
    expect(ranked.filter((row) => row.hit).every((row) => row.sectorBoostApplied)).toBe(true);
    expect(ranked.slice(0, 8).map((row) => row.name)).toEqual([
      "苏试试验", "神州数码", "意华股份", "光迅科技", "四川长虹", "中嘉博创", "盛和资源", "深圳华强",
    ]);
    expect(ranked[8]?.name).toBe("双星新材");

    for (const name of BOOST_HITS) {
      const row = TAPE.find((item) => item.name === name)!;
      expect(scoreOf(row, true).final).toBeCloseTo(row.final, 1);
    }
  });

  it("applies no bonus when the pack date does not equal the decision date", () => {
    expect(alphaxBoostPackForDate("2026-12-01")).toBeNull();
    const row = TAPE.find((item) => item.name === "中嘉博创")!;
    const without = scoreOf(row, false);
    expect(without.sectorBoostApplied).toBe(false);
    expect(without.final).toBeCloseTo(15.45, 1);
    expect(without.final).toBe(scoreOf(row, false).final);
  });
});
