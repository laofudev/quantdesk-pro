import { describe, expect, it } from "vitest";
import { DEFAULT_COST } from "@contracts/quant";
import { independentRecalcFromTicks, type TradeTick } from "./independent-recalc";
import {
  buildIntervalSummarySnapshot,
  hashIntervalSummaryMetrics,
  metricsFromBacktestResult,
  parseIntervalSummarySnapshot,
  reconcileIntervalSummarySnapshot,
  serializeIntervalSummarySnapshot,
} from "./interval-summary-snapshot";

const GOLDEN_HINT = { from: "2026-01-01", to: "2026-12-02" };

const sampleTicks: TradeTick[] = [
  {
    date: "2026-01-05", code: "600000.SH", buyPx: 10, sellPx: 10.2, notional: 100_000,
    buyRefAmount: 20_000_000, sellRefAmount: 25_000_000, sellRefSource: "export", weight: 1,
  },
  {
    date: "2026-01-06", code: "000001.SZ", buyPx: 12, sellPx: 11.8, notional: 100_000,
    buyRefAmount: 18_000_000, sellRefAmount: null, sellRefSource: "missing", weight: 1,
  },
];

describe("interval summary snapshot", () => {
  it("same metrics → same content_hash twice (deterministic)", () => {
    const metrics = {
      totalReturn: 0.12,
      maxDD: -0.05,
      sharpe: 1.2,
      annualized: 0.3,
      sampleDays: 20,
      skippedNoFinalDays: 2,
      filledTrades: 40,
      sellRefMissingCount: 1,
      approximateTrades: 0,
    };
    const a = buildIntervalSummarySnapshot({
      strategyFamily: "b0", from: "2026-01-01", to: "2026-02-01", metrics, generatedAt: "2026-12-04T00:00:00.000Z",
    });
    const b = buildIntervalSummarySnapshot({
      strategyFamily: "b0", from: "2026-01-01", to: "2026-02-01", metrics, generatedAt: "2099-01-01T00:00:00.000Z",
    });
    expect(a.content_hash).toBe(b.content_hash);
    expect(a.content_hash).toBe(hashIntervalSummaryMetrics(metrics));
    expect(a.productionParityClaim).toBe(false);
  });

  it("serialize → parse round-trip preserves metrics hash", () => {
    const snap = buildIntervalSummarySnapshot({
      strategyFamily: "q1",
      from: "2026-02-01",
      to: "2026-03-01",
      metrics: metricsFromBacktestResult({
        metrics: {
          days: 15, trades: 30, totalReturn: -0.1, maxDD: -0.2, sharpe: -1, annualized: -0.5,
        },
        trades: [
          { status: "filled", sellDayAmount: 1e7, approximate: false },
          { status: "filled", sellDayAmount: null, approximate: true },
          { status: "noBuy", sellDayAmount: null },
        ],
        skippedNoFinalDates: ["2026-02-10"],
      }),
    });
    expect(snap.metrics.sellRefMissingCount).toBe(1);
    expect(snap.metrics.approximateTrades).toBe(1);
    expect(snap.metrics.skippedNoFinalDays).toBe(1);
    const parsed = parseIntervalSummarySnapshot(serializeIntervalSummarySnapshot(snap));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.snapshot.content_hash).toBe(snap.content_hash);
    expect(parsed.snapshot.metrics.totalReturn).toBe(snap.metrics.totalReturn);
  });

  it("reconcile marks insufficient without inventing; mismatch when fields diverge", () => {
    const independent = independentRecalcFromTicks(sampleTicks, DEFAULT_COST);
    const matching = buildIntervalSummarySnapshot({
      strategyFamily: "b0",
      from: "2026-01-01",
      to: "2026-12-02",
      metrics: {
        totalReturn: independent.metrics.totalReturn,
        maxDD: independent.metrics.maxDD,
        sharpe: independent.metrics.sharpe,
        annualized: independent.metrics.annualized,
        sampleDays: independent.daily.length,
        skippedNoFinalDays: 0,
        filledTrades: independent.summary.filledTrades,
        sellRefMissingCount: independent.summary.missingSellRefTrades,
      },
    });
    const ok = reconcileIntervalSummarySnapshot(matching, independent);
    expect(ok.evidence).toBe("ok");
    expect(ok.matched).toBe(true);
    expect(ok.productionParityClaim).toBe(false);
    expect(ok.missingForProductionCompare.some((m) => /production|生产/.test(m))).toBe(true);

    const bad = buildIntervalSummarySnapshot({
      strategyFamily: "b0",
      from: "2026-01-01",
      to: "2026-12-02",
      metrics: { ...matching.metrics, totalReturn: 0.999 },
    });
    const mismatch = reconcileIntervalSummarySnapshot(bad, independent);
    expect(mismatch.evidence).toBe("mismatch");
    expect(mismatch.matched).toBe(false);

    const insuff = reconcileIntervalSummarySnapshot("{not-json", independent);
    expect(insuff.evidence).toBe("insufficient");
    expect(reconcileIntervalSummarySnapshot(matching, null).evidence).toBe("insufficient");
  });

  it("does not claim production parity even on matched reconcile", () => {
    const independent = independentRecalcFromTicks(sampleTicks, DEFAULT_COST);
    const snap = buildIntervalSummarySnapshot({
      strategyFamily: "b0",
      from: GOLDEN_HINT.from,
      to: GOLDEN_HINT.to,
      metrics: {
        totalReturn: independent.metrics.totalReturn,
        maxDD: independent.metrics.maxDD,
        sharpe: independent.metrics.sharpe,
        annualized: independent.metrics.annualized,
        sampleDays: independent.daily.length,
        skippedNoFinalDays: 0,
        filledTrades: independent.summary.filledTrades,
        sellRefMissingCount: independent.summary.missingSellRefTrades,
      },
    });
    expect(snap.notes.some((n) => /≠|不等于|生产/.test(n))).toBe(true);
  });
});
