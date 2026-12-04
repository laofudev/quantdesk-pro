import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { DEFAULT_CONFIGS, strategyConfigSchema, type StrategyConfig } from "@contracts/quant";
import { decide, configHash } from "./strategy";
import { pitGuard } from "./store";
import { buildMemStore, FIXTURE_ASOF, FIXTURE_DATE } from "./fixtures/mem-store";

// Golden produced by running the SAME fixture through commit 3bbf14d (git worktree), not by this branch.
const golden = JSON.parse(readFileSync(new URL("./fixtures/golden-3bbf14d-2026-12-02.json", import.meta.url), "utf8")) as Record<"C" | "D", { rank: number; code: string; score: number; weight: number }[]>;

const baseD: StrategyConfig = { ...DEFAULT_CONFIGS.b0, positionMode: "skip_reduce" };
async function run(config: StrategyConfig, store = buildMemStore(), official = false) {
  // Default official=false: N2 tests the nine-tier / auction-amount switch on the D ranking path.
  // Official 09:26 now always uses C pins; see official-c-ranking.test.ts.
  return decide(pitGuard(store, FIXTURE_ASOF, FIXTURE_DATE), FIXTURE_DATE, FIXTURE_ASOF, "b0", config, official, false);
}
const brief = (r: Awaited<ReturnType<typeof run>>) => r.targets.map((t) => ({ rank: t.rank, code: t.code, score: t.score, weight: t.weight }));

describe("小额打折按竞价成交额 (N2) switch", () => {
  it("is not part of the default config, so the default object and its hash are untouched", () => {
    expect("smallAmountByAuction" in DEFAULT_CONFIGS.b0).toBe(false);
    expect(strategyConfigSchema.parse(baseD).smallAmountByAuction).toBeUndefined();
  });

  it("OFF (key absent) reproduces the 3bbf14d D picks exactly on the nine-tier path", async () => {
    const out = brief(await run(baseD));
    expect(out).toHaveLength(8);
    expect(out).toEqual(golden.D);
  });

  it("OFF (explicit false) is identical to key absent", async () => {
    expect(brief(await run({ ...baseD, smallAmountByAuction: false }))).toEqual(golden.D);
  });

  it("OFF leaves the C ranking (alphaxSynth) identical to 3bbf14d as well", async () => {
    expect(brief(await run({ ...baseD, alphaxSynth: true }))).toEqual(golden.C);
  });

  it("OFF: the discount stays on the T-1 basis, so the auction amount around 20,000,000 changes nothing", async () => {
    const a = brief(await run(baseD, buildMemStore({ auctionAmount: 19_999_999 })));
    const b = brief(await run(baseD, buildMemStore({ auctionAmount: 20_000_000 })));
    expect(a).toEqual(b);
  });

  it("ON: auction amount < 20,000,000 halves the score, exactly 20,000,000 does not", async () => {
    const on = { ...baseD, smallAmountByAuction: true };
    const below = await run(on, buildMemStore({ auctionAmount: 19_999_999 }));
    const at = await run(on, buildMemStore({ auctionAmount: 20_000_000 }));
    const atScore = new Map(at.targets.map((t) => [t.code, t.score]));
    const common = below.targets.filter((t) => atScore.has(t.code));
    expect(common.length).toBeGreaterThan(0);
    for (const t of common) expect(Math.abs(t.score - atScore.get(t.code)! * 0.5)).toBeLessThanOrEqual(0.011);
    const rule = below.targets[0]!.explain.rules.find((r) => r.rule === "流动性惩罚")!;
    expect(rule.threshold).toBe("竞价额 / 换手 T-1");
    expect(String(rule.value)).toContain("竞价额<2000万 ×0.5");
    expect(at.targets[0]!.explain.rules.find((r) => r.rule === "流动性惩罚")!.hit).toBe(false);
  });

  it("ON changes the nine-tier ranking on the fixture day (the switch does something), OFF does not", async () => {
    const on = brief(await run({ ...baseD, smallAmountByAuction: true }));
    expect(on).not.toEqual(golden.D);
  });

  it("ON does not touch the C (formula synth) ranking: C already uses the auction amount", async () => {
    const c = brief(await run({ ...baseD, alphaxSynth: true, smallAmountByAuction: true }));
    expect(c).toEqual(golden.C);
  });

  it("ON does not change official 09:26, which pins smallAmountByAuction off and ranks with C", async () => {
    const onOfficial = brief(await run({ ...baseD, smallAmountByAuction: true }, buildMemStore(), true));
    expect(onOfficial).toEqual(golden.C);
  });

  it("config hash stays the same when the key is absent", () => {
    expect(configHash(baseD)).toBe(configHash(strategyConfigSchema.parse(baseD)));
  });
});
