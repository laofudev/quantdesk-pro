import { describe, expect, it } from "vitest";
import { madClip, neutralize, prepareFactor } from "./preprocess";

describe("preprocess", () => {
  it("clips a MAD outlier and keeps nulls", () => {
    const input = new Map<string, number | null>([
      ["a", 1], ["b", 2], ["c", 3], ["d", 4], ["e", 5], ["f", 100], ["g", null],
    ]);
    const clipped = madClip(input);
    expect(clipped.get("f")).toBeLessThan(100);
    expect(clipped.get("f")).toBeGreaterThan(5);
    expect(clipped.get("a")).toBe(1);
    expect(clipped.get("g")).toBeNull();
  });

  it("makes residuals orthogonal to industry dummies", () => {
    const values = new Map<string, number | null>();
    const industry = new Map<string, string>();
    const logMcap = new Map<string, number | null>();
    for (let i = 0; i < 40; i++) {
      const code = `c${i}`;
      const group = i < 24 ? "银行" : "电子";
      values.set(code, (group === "银行" ? 5 : -3) + (i % 5) * 0.1);
      industry.set(code, group);
      logMcap.set(code, 20 + (i % 7));
    }
    const out = neutralize(values, industry, logMcap);
    expect(out.applied).toBe(true);
    for (const group of ["银行", "电子"]) {
      let sum = 0;
      for (const [code, residual] of out.residuals) if (industry.get(code) === group) sum += residual ?? 0;
      expect(Math.abs(sum)).toBeLessThan(1e-8);
    }
  });

  it("skips neutralization below 30 names and does not throw on an empty factor", () => {
    const small = new Map<string, number | null>([["a", 1], ["b", 2]]);
    expect(neutralize(small, new Map([["a", "银行"]]), new Map()).applied).toBe(false);
    const empty = new Map<string, number | null>([["a", null], ["b", null]]);
    const prepared = prepareFactor(empty, { mad: true, neutralize: true, industry: new Map(), logMcap: new Map() });
    expect(prepared.coverage).toBe(0);
    expect(prepared.neutralized).toBe(false);
    expect([...prepared.z.values()]).toEqual([0, 0]);
  });
});
