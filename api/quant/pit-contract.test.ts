import { describe, expect, it } from "vitest";
import { LookaheadError } from "./store";
import {
  assertPitAvailable,
  checkPitVisibility,
  exercisePitContractRules,
  filterByAvailableTime,
  hasPitFieldShape,
  markPitUnverifiable,
  PIT_GUARD_COVERAGE,
  pitIndustryAsOf,
  pitRecordFromAuctionCapture,
  pitRecordFromDailyBar,
  pitRecordFromFinance,
  pitStOrNameAsOf,
  validatePitRecordShape,
  type PitRecord,
} from "./pit-contract";
import { falsifyPitContract, runFalsificationSuite } from "./strict-validation";
import { DEFAULT_COST } from "@contracts/quant";
import { buildMemStore, FIXTURE_ASOF, FIXTURE_DATE } from "./fixtures/mem-store";

const decisionTime = Date.parse("2026-06-01T09:26:00+08:00");

describe("PIT data contract", () => {
  it("requires the six provenance fields", () => {
    const full: PitRecord = {
      event_time: 1,
      available_time: 2,
      ingested_at: 3,
      source: "tushare",
      revision: "r1",
      dataset_version: "x.v1",
    };
    expect(hasPitFieldShape(full)).toBe(true);
    expect(validatePitRecordShape(full).ok).toBe(true);
    expect(validatePitRecordShape({ event_time: 1, source: "x" }).missing).toEqual(
      expect.arrayContaining(["available_time", "ingested_at", "revision", "dataset_version"]),
    );
  });

  it("blocks available_time after decision_time (must not pass)", () => {
    const future: PitRecord = {
      event_time: decisionTime - 1000,
      available_time: decisionTime + 1000,
      ingested_at: decisionTime + 2000,
      source: "test",
      revision: 1,
      dataset_version: "t.v1",
    };
    const vis = checkPitVisibility(future, decisionTime);
    expect(vis.ok).toBe(false);
    if (!vis.ok) expect(vis.kind).toBe("lookahead");
    expect(() => assertPitAvailable(future, decisionTime)).toThrow(LookaheadError);
  });

  it("marks missing available_time as insufficient / unverifiable — no silent repair", () => {
    const missing: PitRecord = {
      event_time: decisionTime - 1000,
      available_time: null,
      ingested_at: null,
      source: "test",
      revision: 1,
      dataset_version: "t.v1",
    };
    const vis = checkPitVisibility(missing, decisionTime);
    expect(vis.ok).toBe(false);
    if (!vis.ok) {
      expect(vis.kind).toBe("unverifiable");
      expect(vis.evidence).toBe("insufficient");
    }
    // assertPitAvailable must NOT invent availability or throw past into a pass
    const asserted = assertPitAvailable(missing, decisionTime);
    expect(asserted.ok).toBe(false);
    if (!asserted.ok) expect(asserted.kind).toBe("unverifiable");
  });

  it("filterByAvailableTime never promotes blocked or unverifiable into visible", () => {
    const past = pitRecordFromAuctionCapture({
      eventDate: "2026-05-30",
      capturedAt: decisionTime - 86_400_000,
      source: "capture",
    });
    const future: PitRecord = { ...past, available_time: decisionTime + 1 };
    const gap: PitRecord = { ...past, available_time: null };
    const { visible, blocked, unverifiable } = filterByAvailableTime([past, future, gap], decisionTime);
    expect(visible).toEqual([past]);
    expect(blocked).toHaveLength(1);
    expect(unverifiable).toHaveLength(1);
  });

  it("industry and pre-sync ST are unverifiable; finance without annDate too", () => {
    expect(pitIndustryAsOf("600000.SH", "2026-01-02").evidence).toBe("insufficient");
    const st = pitStOrNameAsOf({ code: "600000.SH", decisionDate: "2026-01-02" });
    expect("kind" in st && st.kind === "unverifiable").toBe(true);
    const fin = pitRecordFromFinance({ annDate: null, report: "20250930" });
    expect("kind" in fin && fin.kind === "unverifiable").toBe(true);
    const bar = pitRecordFromDailyBar({
      barDate: "2026-05-29",
      availableTime: null,
      source: "tushare",
    });
    expect("kind" in bar && bar.kind === "unverifiable").toBe(true);
  });

  it("finance with annDate maps available_time from annDate, not fetchedAt", () => {
    const fin = pitRecordFromFinance({
      annDate: "2026-04-30",
      report: "20260331",
      fetchedAt: decisionTime + 10_000_000,
    });
    expect("available_time" in fin && typeof (fin as PitRecord).available_time === "number").toBe(true);
    const rec = fin as PitRecord;
    expect(rec.available_time).toBe(Date.parse("2026-04-30T00:00:00+08:00"));
    expect(rec.ingested_at).toBe(decisionTime + 10_000_000);
    expect(checkPitVisibility(rec, decisionTime).ok).toBe(true);
  });

  it("markPitUnverifiable never invents available_time", () => {
    const m = markPitUnverifiable({ dataset: "x", reason: "gap" });
    expect(m.partial.available_time).toBeNull();
    expect(m.evidence).toBe("insufficient");
  });

  it("exercise + falsifyPitContract pass; suite records pit_contract", () => {
    expect(exercisePitContractRules(decisionTime).ok).toBe(true);
    expect(falsifyPitContract(FIXTURE_ASOF).ok).toBe(true);
    const suite = runFalsificationSuite({
      store: buildMemStore({ n: 10 }),
      decisionDate: FIXTURE_DATE,
      decisionAsOf: FIXTURE_ASOF,
      ticks: [{
        date: FIXTURE_DATE, code: "600000.SH", buyPx: 10, sellPx: 10.1, notional: 100_000,
        buyRefAmount: 1e7, sellRefAmount: 1e7, sellRefSource: "export", weight: 1,
      }],
      cost: DEFAULT_COST,
      featureSample: {
        auction: { gap: 0.01, turnover: 0.01, amount: 1e7, price: 10 },
        bars: [{ close: 10, high: 10.2, low: 9.8, amount: 1e7 }],
      },
    });
    expect(suite.cases.some((c) => c.id === "pit_contract" && c.ok)).toBe(true);
    expect(suite.cases.some((c) => c.id === "lookahead" && c.ok)).toBe(true);
  });

  it("documents what pitGuard already covers", () => {
    expect(PIT_GUARD_COVERAGE.guardedReads.length).toBeGreaterThan(5);
    expect(PIT_GUARD_COVERAGE.unguardedOrPartial.some((s) => /industry|ST/.test(s))).toBe(true);
  });
});
