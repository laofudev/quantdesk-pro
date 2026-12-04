import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { DEFAULT_CONFIGS, type StrategyConfig } from "@contracts/quant";
import { contrastConfig, runContrastC, type ContrastDeps, type ContrastWriter } from "./contrast";
import { dueJobs, claimStaleMs } from "./schedule";
import { buildMemStore, FIXTURE_ASOF, FIXTURE_DATE } from "./fixtures/mem-store";
import { shAt } from "./time";
import type { AlphaXRegime } from "./alphax-regime";

const golden = JSON.parse(readFileSync(new URL("./fixtures/golden-3bbf14d-2026-12-02.json", import.meta.url), "utf8")) as Record<"C" | "D", { rank: number; code: string; score: number; weight: number }[]>;
const saved: StrategyConfig = { ...DEFAULT_CONFIGS.b0, positionMode: "skip_reduce" };
const regime = (kw: string[] | null): AlphaXRegime => ({ marketRegimeCn: "震荡", regime0830Cn: null, calibrationReason: null, auctionTrimmedMean: 0.3, auctionDownRatio: 0.3, circuitBreakerStatus: "NORMAL", circuitBreakerReason: null, miaKeywords0925: kw });

function harness(over: Partial<ContrastDeps> = {}, existing = false) {
  const calls: string[] = []; const runs: Parameters<ContrastWriter["saveRun"]>[] = []; const sectors: Parameters<ContrastWriter["saveSectorList"]>[0][] = [];
  const store = buildMemStore();
  const writer: ContrastWriter = {
    hasRun: async () => { calls.push("hasRun"); return existing; },
    saveRun: async (...args) => { calls.push("saveRun"); runs.push(args); },
    saveSectorList: async (row) => { calls.push("saveSectorList"); sectors.push(row); },
  };
  const tapeRows = () => store.auction(FIXTURE_DATE, { asOf: FIXTURE_ASOF, stage: "final" });
  const deps: ContrastDeps = {
    now: () => shAt(FIXTURE_DATE, "09:41:30"),
    isTradingDay: async () => true,
    loadTape: async () => ({ capturedAt: FIXTURE_ASOF, rows: await tapeRows(), got: 160, expected: 160, src: "fuyao", label: "测试快照" }),
    baseStore: () => store,
    config: async () => saved,
    regime: async () => regime(["半导体", "电力设备"]),
    writer, ...over,
  };
  return { deps, calls, runs, sectors };
}

describe("C contrast job (simulation only)", () => {
  it("pins the C formula and keeps the research switches off, whatever the saved config says", () => {
    const c = contrastConfig({ ...saved, alphaxSynth: false, alphaxSectorBonus: true, smallAmountByAuction: true });
    expect(c).toMatchObject({ alphaxSynth: true, alphaxSectorBonus: false, smallAmountByAuction: false });
  });

  it("writes one C run whose picks equal the 3bbf14d C ranking on the fixture day", async () => {
    const h = harness();
    const r = await runContrastC(1, FIXTURE_DATE, h.deps);
    expect(r.status).toBe("ok");
    const [run, picks] = h.runs[0]!;
    expect(picks.map((p) => ({ rank: p.rank, code: p.code, score: p.score, weight: p.weight }))).toEqual(golden.C);
    expect(run.date).toBe(FIXTURE_DATE);
    expect(JSON.parse(run.diagnostics)).toMatchObject({ contrast: true, simulationOnly: true });
  });

  it("only touches the contrast writer: three methods, no ledger writes", async () => {
    const h = harness();
    await runContrastC(1, FIXTURE_DATE, h.deps);
    expect(new Set(h.calls)).toEqual(new Set(["hasRun", "saveSectorList", "saveRun"]));
    expect(Object.keys(h.deps.writer).sort()).toEqual(["hasRun", "saveRun", "saveSectorList"]);
  });

  it("source never references the official ledger tables or an official run", () => {
    const src = readFileSync(new URL("./contrast.ts", import.meta.url), "utf8");
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    const schemaImport = code.match(/import\s*\{([^}]*)\}\s*from\s*"@db\/schema"/)![1]!.split(",").map((x) => x.trim()).filter(Boolean).sort();
    expect(schemaImport).toEqual(["auctionCaptures", "auctionSnapshots", "contrastPicks", "contrastRuns", "sectorLists"]);
    expect(code).toMatch(/false, false\)/); // decide(..., official=false, late=false)
    expect(code).not.toMatch(/official:\s*true/);
    expect(code).not.toMatch(/confirmOpens|settleOpenPositions|runPipeline/);
  });

  it("is idempotent: a day that already has a C run writes nothing", async () => {
    const h = harness({}, true);
    expect(await runContrastC(1, FIXTURE_DATE, h.deps)).toMatchObject({ status: "skipped", reason: "already-ran" });
    expect(h.calls).toEqual(["hasRun"]);
  });

  it("does nothing before 09:41 or on a non-trading day", async () => {
    const early = harness({ now: () => shAt(FIXTURE_DATE, "09:40:59") });
    expect(await runContrastC(1, FIXTURE_DATE, early.deps)).toMatchObject({ status: "skipped", reason: "before-09:41" });
    expect(early.calls).toEqual([]);
    const off = harness({ isTradingDay: async () => false });
    expect(await runContrastC(1, FIXTURE_DATE, off.deps)).toMatchObject({ status: "skipped", reason: "not-trading-day" });
    expect(off.calls).toEqual([]);
  });

  it("records the sector list even when no tape exists, and writes no run", async () => {
    const h = harness({ loadTape: async () => null });
    expect(await runContrastC(1, FIXTURE_DATE, h.deps)).toMatchObject({ status: "skipped", reason: "no-official-window-tape" });
    expect(h.sectors).toEqual([{ date: FIXTURE_DATE, source: "ok", keywords: ["半导体", "电力设备"], fetchedAt: shAt(FIXTURE_DATE, "09:41:30") }]);
    expect(h.runs).toHaveLength(0);
  });

  it("marks the sector list unavailable when the platform read fails or has no field", async () => {
    for (const regimeFn of [async () => null, async () => regime(null), async () => { throw new Error("x"); }]) {
      const h = harness({ regime: regimeFn });
      await runContrastC(1, FIXTURE_DATE, h.deps);
      expect(h.sectors[0]).toMatchObject({ source: "unavailable", keywords: null });
      expect(h.runs).toHaveLength(1);
    }
  });

  it("is scheduled once a day from 09:41 and not before the official chain", () => {
    expect(dueJobs("09:40:59", true).map((j) => j.id)).not.toContain("contrastC");
    expect(dueJobs("09:26:00", true).map((j) => j.id)).not.toContain("contrastC");
    expect(dueJobs("09:41:00", true).filter((j) => j.id === "contrastC")).toEqual([{ id: "contrastC", slot: "09:41" }]);
    expect(dueJobs("10:00:00", false).map((j) => j.id)).not.toContain("contrastC");
    expect(claimStaleMs("contrastC")).toBeGreaterThan(0);
  });
});
