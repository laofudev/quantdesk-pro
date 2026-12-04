import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { C_RANKING_PINS, DEFAULT_CONFIGS, type StrategyConfig } from "@contracts/quant";
import { contrastConfig } from "./contrast";
import { decide } from "./strategy";
import { pitGuard } from "./store";
import { buildMemStore, FIXTURE_ASOF, FIXTURE_DATE } from "./fixtures/mem-store";
import { REGIME_WEIGHTS } from "./b0";

const golden = JSON.parse(readFileSync(new URL("./fixtures/golden-3bbf14d-2026-12-02.json", import.meta.url), "utf8")) as Record<"C" | "D", { rank: number; code: string; score: number; weight: number }[]>;
const dBackup = JSON.parse(readFileSync(new URL("./fixtures/d-path-backup-2026-12-03.json", import.meta.url), "utf8")) as {
  path: string;
  source: string;
  ranking: { alphaxSynth: boolean; alphaxSectorBonus: boolean; smallAmountByAuction: boolean; method: string };
  config: StrategyConfig & { alphaxSynth: boolean; alphaxSectorBonus: boolean; smallAmountByAuction: boolean; positionMode: string };
  regimeWeights: typeof REGIME_WEIGHTS;
};

const baseD: StrategyConfig = { ...DEFAULT_CONFIGS.b0, positionMode: "skip_reduce" };
async function run(config: StrategyConfig, official: boolean) {
  return decide(pitGuard(buildMemStore(), FIXTURE_ASOF, FIXTURE_DATE), FIXTURE_DATE, FIXTURE_ASOF, "b0", config, official, false);
}
const brief = (r: Awaited<ReturnType<typeof run>>) => r.targets.map((t) => ({ rank: t.rank, code: t.code, score: t.score, weight: t.weight }));

describe("official 09:26 B0 ranks with C pins", () => {
  it("matches C golden even when saved alphaxSynth is off (default D)", async () => {
    const out = brief(await run(baseD, true));
    expect(out).toEqual(golden.C);
    expect(out).not.toEqual(golden.D);
  });

  it("stays on C when saved switches disagree with the pins", async () => {
    const hostile: StrategyConfig = {
      ...baseD,
      alphaxSynth: false,
      alphaxSectorBonus: true,
      smallAmountByAuction: true,
    };
    expect(brief(await run(hostile, true))).toEqual(golden.C);
  });

  it("uses the same ranking pins as contrastConfig / C_RANKING_PINS", () => {
    expect(C_RANKING_PINS).toEqual({ alphaxSynth: true, alphaxSectorBonus: false, smallAmountByAuction: false });
    expect(contrastConfig({ ...baseD, alphaxSynth: false, alphaxSectorBonus: true, smallAmountByAuction: true })).toMatchObject(C_RANKING_PINS);
  });

  it("still leaves shadow on D when the saved synth switch is off", async () => {
    expect(brief(await run(baseD, false))).toEqual(golden.D);
  });

  it("keeps an ALPHAX_SYNTH degrade note on the official path", async () => {
    const decision = await run({ ...baseD, alphaxSynth: false }, true);
    expect(decision.degrade.some((d) => d.code === "ALPHAX_SYNTH")).toBe(true);
    expect(decision.b0Diag?.synthNote).toMatch(/正式 09:26 按 C/);
  });
});

describe("D path backup file", () => {
  it("exists and captures the pre-switch D ranking definition (not a single switch)", () => {
    expect(dBackup.path).toBe("D");
    expect(dBackup.source).toBe("repo-definition");
    expect(dBackup.ranking).toMatchObject({
      method: "nine_regime_agent_weights",
      alphaxSynth: false,
      alphaxSectorBonus: false,
      smallAmountByAuction: false,
    });
    expect(dBackup.config).toMatchObject({
      id: "b0",
      topK: DEFAULT_CONFIGS.b0.topK,
      positionMode: "skip_both",
      alphaxSynth: false,
      alphaxSectorBonus: false,
      smallAmountByAuction: false,
      minAuctionAmount: DEFAULT_CONFIGS.b0.minAuctionAmount,
      minTurnover: DEFAULT_CONFIGS.b0.minTurnover,
      minVolRatio: DEFAULT_CONFIGS.b0.minVolRatio,
      openBandEnabled: true,
      enforceIndustryCap: false,
    });
    expect(dBackup.regimeWeights).toEqual(REGIME_WEIGHTS);
  });
});
