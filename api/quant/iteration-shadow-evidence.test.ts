import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_COST } from "@contracts/quant";
import { ExperimentLedger } from "./experiment-ledger";
import { Q1_PRIORS, Q1_FEATURE_PIPELINE } from "./factors";
import { buildMemStore, FIXTURE_ASOF, FIXTURE_DATE } from "./fixtures/mem-store";
import {
  buildIterationExperimentInput,
  evaluateIterationShadowAdmission,
  runIterationFalsification,
} from "./iteration-shadow-evidence";
import { researchDailyNetSeries, runWalkForward, type ResearchDay } from "./iteration";
import type { TradeTick } from "./independent-recalc";
import { auditResearchPitReads } from "./research-pit-audit";

function makeDays(n: number): ResearchDay[] {
  const out: ResearchDay[] = [];
  const start = Date.parse("2026-01-02T00:00:00Z");
  for (let i = 0; out.length < n; i++) {
    const d = new Date(start + i * 86400_000);
    const wd = d.getUTCDay();
    if (wd === 0 || wd === 6) continue;
    const day = out.length;
    out.push({
      date: d.toISOString().slice(0, 10),
      rows: Array.from({ length: 40 }, (_, name) => {
        const signal = name / 39;
        return {
          code: `600${String(name).padStart(3, "0")}.SH`,
          industry: ["银行", "电子", "医药生物", "计算机"][name % 4]!,
          factors: {
            gap: signal, turnover: (name * 3) % 7 / 10, amtToPrev: 1 + signal,
            maSpread: signal / 2, ret20: signal / 3, amp20: -signal / 4, distHigh: -signal / 5,
          },
          fwdNet: (signal - 0.5) / 80 + (day % 7) * 0.0001,
        };
      }),
    });
  }
  return out;
}

const sampleTicks: TradeTick[] = [
  {
    date: "2026-02-05", code: "600000.SH", buyPx: 10, sellPx: 10.1, notional: 100_000,
    buyRefAmount: 20_000_000, sellRefAmount: 25_000_000, sellRefSource: "export", weight: 1,
  },
  {
    date: "2026-02-06", code: "600001.SH", buyPx: 12, sellPx: 11.9, notional: 100_000,
    buyRefAmount: 18_000_000, sellRefAmount: 22_000_000, sellRefSource: "export", weight: 1,
  },
];

describe("iteration shadow evidence (real pack, no stub)", () => {
  it("builds immutable input from research.days without inventing ticks", () => {
    const days = makeDays(40);
    const walked = runWalkForward(days, { topK: 8, minScoreQuantile: 0.8 }, { trainDays: 12, testDays: 5, embargoDays: 1 });
    expect("status" in walked).toBe(false);
    if ("status" in walked) return;
    const input = buildIterationExperimentInput({
      days,
      walked,
      cost: DEFAULT_COST,
      reference: { topK: 8, minScoreQuantile: 0.8, weights: Q1_PRIORS },
      hypothesis: "test",
      author: "test",
      data_snapshot_id: "snap",
    });
    expect(input.ticks).toBeUndefined();
    expect(input.dailyNet.length).toBe(40);
    expect(input.baselineDailyNet?.length).toBe(40);
    expect(input.paramNeighborhood?.neighbors.length).toBeGreaterThan(0);
    expect(input.paramNeighborhood!.neighbors.every((n) => (n.dailyNet?.length ?? 0) > 0)).toBe(true);
    expect(researchDailyNetSeries(days, walked.weights, walked.params.topK, walked.params.minScoreQuantile)[0]?.date).toBe(days[0]!.date);
  });

  it("blocks shadow when ticks are missing (evidence insufficient), without throwing", () => {
    const days = makeDays(40);
    const walked = runWalkForward(days, { topK: 8, minScoreQuantile: 0.8 }, { trainDays: 12, testDays: 5, embargoDays: 1 });
    expect("status" in walked).toBe(false);
    if ("status" in walked) return;
    const ledger = new ExperimentLedger(join(mkdtempSync(join(tmpdir(), "ise-")), "ledger.jsonl"));
    const store = buildMemStore({ n: 40 });
    const result = evaluateIterationShadowAdmission({
      days,
      walked,
      cost: DEFAULT_COST,
      store,
      reference: { topK: 8, minScoreQuantile: 0.8, weights: Q1_PRIORS },
      ledger,
      hypothesis: "no ticks",
      author: "test",
      data_snapshot_id: "snap_no_ticks",
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/shadow|反证|严格验证|证据/i);
    expect(result.evidenceNotes.some((n) => /ticks|共享 q1RawFactors|q1RawFactors/.test(n))).toBe(true);
    expect(result.falsification.ok).toBe(false);
    expect(result.falsification.failures.some((f) => /ticks/.test(f))).toBe(true);
    expect(ledger.listFailed().length).toBeGreaterThan(0);
    expect(result.compareHints.doesNotTouchOfficial).toBe(true);
    expect(result.compareHints.autoPromoteClosed).toBe(true);
    expect(result.compareHints.readyForHumanCompare).toBe(false);
    const logged = JSON.parse(ledger.listFailed()[0]!.log_ref!);
    expect(logged.compareHints).toBeTruthy();
  });

  it("can admit shadow when folds + ticks + falsification all pass", () => {
    const days = makeDays(40);
    const walked = runWalkForward(days, { topK: 8, minScoreQuantile: 0.8 }, { trainDays: 12, testDays: 5, embargoDays: 1 });
    expect("status" in walked).toBe(false);
    if ("status" in walked) return;
    const ledger = new ExperimentLedger(join(mkdtempSync(join(tmpdir(), "ise-ok-")), "ledger.jsonl"));
    const store = buildMemStore({ n: 40 });
    const result = evaluateIterationShadowAdmission({
      days,
      walked,
      cost: DEFAULT_COST,
      store,
      reference: { topK: 8, minScoreQuantile: 0.8, weights: Q1_PRIORS },
      ledger,
      hypothesis: "with ticks",
      author: "test",
      data_snapshot_id: "snap_ticks",
      ticks: sampleTicks,
      featureSample: {
        auction: { gap: 0.02, turnover: 0.01, amount: 2e7, price: 10.5 },
        bars: Array.from({ length: 40 }, (_, i) => ({
          close: 10 + i * 0.01, high: 10.2 + i * 0.01, low: 9.8 + i * 0.01, amount: 1e7,
        })),
      },
    });
    expect(result.validation.ok).toBe(true);
    expect(result.falsification.cases.find((c) => c.id === "signal_delay")?.ok).toBe(true);
    expect(result.falsification.cases.find((c) => c.id === "label_shuffle")?.ok).toBe(true);
    expect(result.falsification.cases.find((c) => c.id === "data_missing")?.ok).toBe(true);
    expect(result.falsification.ok).toBe(true);
    expect(result.ok).toBe(true);
    expect(result.evidenceNotes.some((n) => /共享 q1RawFactors/.test(n))).toBe(true);
    expect(Q1_FEATURE_PIPELINE.sharedCore).toBe("q1RawFactors");
    expect(result.compareHints.worstInterval).not.toBeNull();
    expect(result.compareHints.signalsImmutable).toBe(true);
    expect(result.compareHints.shadowFrom).toBe(days[0]!.date);
    expect(result.compareHints.shadowTo).toBe(days.at(-1)!.date);
  });

  it("pitAudit insufficient rejects shadow even when ticks/validation would otherwise pass", () => {
    const days = makeDays(40);
    const walked = runWalkForward(days, { topK: 8, minScoreQuantile: 0.8 }, { trainDays: 12, testDays: 5, embargoDays: 1 });
    expect("status" in walked).toBe(false);
    if ("status" in walked) return;
    const ledger = new ExperimentLedger(join(mkdtempSync(join(tmpdir(), "ise-pit-")), "ledger.jsonl"));
    const pitAudit = auditResearchPitReads({
      auctions: [],
      barDatesWithoutAvailableTime: ["2026-01-05"],
      usedCurrentIndustry: true,
      usedStNameWithoutHistory: true,
    });
    expect(pitAudit.evidence).toBe("insufficient");
    const result = evaluateIterationShadowAdmission({
      days,
      walked,
      cost: DEFAULT_COST,
      store: buildMemStore({ n: 40 }),
      reference: { topK: 8, minScoreQuantile: 0.8, weights: Q1_PRIORS },
      ledger,
      hypothesis: "pit gate",
      author: "test",
      data_snapshot_id: "snap_pit",
      ticks: sampleTicks,
      pitAudit,
      featureSample: {
        auction: { gap: 0.02, turnover: 0.01, amount: 2e7, price: 10.5 },
        bars: Array.from({ length: 40 }, (_, i) => ({
          close: 10 + i * 0.01, high: 10.2 + i * 0.01, low: 9.8 + i * 0.01, amount: 1e7,
        })),
      },
    });
    expect(result.validation.ok).toBe(true);
    expect(result.falsification.ok).toBe(true);
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/PIT 数据契约质量失败/);
    expect(ledger.listFailed().some((r) => r.error_type === "pit_contract_quality_failed")).toBe(true);
  });

  it("falsification without ticks marks replay/cost_double insufficient; lookahead still runs", () => {
    const store = buildMemStore({ n: 20 });
    const suite = runIterationFalsification({
      store,
      decisionDate: FIXTURE_DATE,
      decisionAsOf: FIXTURE_ASOF,
      cost: DEFAULT_COST,
      featureSample: {
        auction: { gap: 0.01, turnover: 0.02, amount: 1e7, price: 11 },
        bars: [{ close: 10, high: 11, low: 9, amount: 1e7 }],
      },
    });
    expect(suite.ok).toBe(false);
    expect(suite.cases.find((c) => c.id === "lookahead")?.ok).toBe(true);
    expect(suite.cases.find((c) => c.id === "feature_parity")?.ok).toBe(true);
    expect(suite.cases.find((c) => c.id === "replay")?.detail).toMatch(/证据不足/);
    expect(suite.cases.find((c) => c.id === "cost_double")?.detail).toMatch(/证据不足/);
  });
});
