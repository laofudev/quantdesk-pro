import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIGS } from "@contracts/quant";
import { decide } from "./strategy";
import { pitGuard } from "./store";
import { decisionExtras, decisionsCsv } from "./backtest";
import { parseAlphaXRegime, parseKeywordList } from "./alphax-regime";
import { buildMemStore, FIXTURE_ASOF, FIXTURE_DATE } from "./fixtures/mem-store";

async function picks() {
  return (await decide(pitGuard(buildMemStore(), FIXTURE_ASOF, FIXTURE_DATE), FIXTURE_DATE, FIXTURE_ASOF, "b0", { ...DEFAULT_CONFIGS.b0, positionMode: "skip_reduce" }, true, false)).targets;
}

describe("per-stock T0 sub-scores in picks.explain", () => {
  it("stores t0 / catalyst / safety / confirm as finite numbers on every pick", async () => {
    const targets = await picks();
    expect(targets.length).toBe(8);
    for (const t of targets) {
      const p = t.explain.t0Parts!;
      for (const v of [p.t0, p.catalyst, p.safety, p.confirm]) expect(Number.isFinite(v)).toBe(true);
      expect(Math.abs(p.t0 - (p.catalyst * 0.5 + p.safety * 0.3 + p.confirm * 0.2))).toBeLessThan(0.0021);
      expect(t.explain.notes.join(" ")).toContain(`T0 ${p.t0.toFixed(3)}`);
    }
  });

  it("is additive: stripping t0Parts leaves components, rules and notes untouched", async () => {
    const t = (await picks())[0]!;
    const rest: Record<string, unknown> = { ...t.explain }; delete rest.t0Parts;
    expect(Object.keys(rest).sort()).toEqual(["components", "notes", "rules"]);
  });
});

describe("backtest decision records and export", () => {
  it("decisionExtras carries 量比, 换手 and the T0 parts; code/score/weight stay as they were", async () => {
    const t = (await picks())[0]!;
    const x = decisionExtras(t);
    expect(x).toMatchObject({ rank: t.rank, volRatio: t.volRatio, turnover: t.turnover, t0: t.explain.t0Parts!.t0, t0Catalyst: t.explain.t0Parts!.catalyst });
  });

  it("CSV has the 量比 and 换手 columns and one row per pick", async () => {
    const targets = await picks();
    const csv = decisionsCsv([{ date: FIXTURE_DATE, targets: targets.map((t) => ({ code: t.code, score: t.score, weight: t.weight, ...decisionExtras(t) })) }]);
    const [header, ...rows] = csv.split("\n");
    expect(header).toContain("量比(vol_ratio)");
    expect(header).toContain("换手(turnover)");
    expect(rows).toHaveLength(8);
    const cols = header!.split(",");
    const row = rows[0]!.split(",");
    expect(row[cols.indexOf("量比(vol_ratio)")]).toBe(String(targets[0]!.volRatio));
    expect(row[cols.indexOf("换手(turnover)")]).toBe(String(targets[0]!.turnover));
    expect(row[cols.indexOf("t0")]).toBe(String(targets[0]!.explain.t0Parts!.t0));
  });

  it("old decision records without the new fields still export (blank cells)", () => {
    const csv = decisionsCsv([{ date: "2026-01-05", targets: [{ code: "600000.SH", score: 1, weight: 0.125 }] }]);
    expect(csv.split("\n")[1]).toBe("2026-01-05,1,600000.SH,1,0.125,,,,,,,,");
  });
});

describe("platform sector list (mia_keywords_0925)", () => {
  it("parses an array or a delimited string, de-duplicates, and returns null when absent", () => {
    expect(parseKeywordList(["a", " b ", "a", ""])).toEqual(["a", "b"]);
    expect(parseKeywordList("光伏、锂电,半导体")).toEqual(["光伏", "锂电", "半导体"]);
    expect(parseKeywordList(undefined)).toBeNull();
    expect(parseKeywordList([])).toBeNull();
  });
  it("is read from the public market-regime body and does not break the existing fields", () => {
    const r = parseAlphaXRegime({ data: { market_regime_cn: "震荡", mia_keywords_0925: ["光伏"] } })!;
    expect(r.miaKeywords0925).toEqual(["光伏"]);
    expect(r.marketRegimeCn).toBe("震荡");
    expect(parseAlphaXRegime({ data: { market_regime_cn: "震荡" } })!.miaKeywords0925).toBeNull();
  });
});
