import { describe, expect, it } from "vitest";
import { Q1_PRIORS } from "./factors";
import {
  falsifyDataMissing,
  falsifyLabelShuffle,
  falsifySignalDelay,
} from "./falsify-research";
import type { ResearchDay, ResearchFill } from "./iteration";
import { runFalsificationSuite } from "./strict-validation";
import { DEFAULT_COST } from "@contracts/quant";
import { buildMemStore, FIXTURE_ASOF, FIXTURE_DATE } from "./fixtures/mem-store";
import type { TradeTick } from "./independent-recalc";

function fill(partial?: Partial<ResearchFill>): ResearchFill {
  return {
    buyPx: 10,
    sellPx: 10.2,
    notional: 100_000,
    buyRefAmount: 5_000_000,
    sellRefAmount: 6_000_000,
    sellRefSource: "bar",
    exitDate: "2026-01-03",
    ...partial,
  };
}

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
            gap: signal,
            turnover: ((name * 3) % 7) / 10,
            amtToPrev: 1 + signal,
            maSpread: signal / 2,
            ret20: signal / 3,
            amp20: -signal / 4,
            distHigh: -signal / 5,
          },
          // Mild positive link to signal so real > shuffled typically
          fwdNet: (signal - 0.35) / 80 + Math.sin(day + name) * 0.0002,
          fill: fill({
            buyPx: 10 + signal * 0.1,
            sellPx: 10 + signal * 0.1 + 0.05,
            buyRefAmount: 1e6 + name * 1e4,
            sellRefAmount: 2e6 + name * 5e3,
          }),
        };
      }),
    });
  }
  return out;
}

const sampleTicks: TradeTick[] = [
  {
    date: "2026-02-05", code: "600000.SH", buyPx: 10, sellPx: 10.1, notional: 100_000,
    buyRefAmount: 20_000_000, sellRefAmount: 25_000_000, sellRefSource: "bar", weight: 1,
  },
];

describe("report §8 research falsifications", () => {
  it("signal_delay reports decay and fillability; delay must not beat baseline", () => {
    const days = makeDays(20);
    const result = falsifySignalDelay(days, Q1_PRIORS, 8, 0.8);
    expect(result.id).toBe("signal_delay");
    expect(result.ok).toBe(true);
    expect(result.detail).toMatch(/收益变化|衰减|可成交变化/);
  });

  it("label_shuffle: shuffled labels must not keep promotable edge", () => {
    const days = makeDays(20);
    const result = falsifyLabelShuffle(days, Q1_PRIORS, 8, 0.8, 42);
    expect(result.id).toBe("label_shuffle");
    expect(result.ok).toBe(true);
    expect(result.detail).toMatch(/打乱/);
  });

  it("data_missing: coverage drops and warns about null→0", () => {
    const days = makeDays(12);
    const result = falsifyDataMissing(days, Q1_PRIORS, 0.4, 7);
    expect(result.id).toBe("data_missing");
    expect(result.ok).toBe(true);
    expect(result.detail).toMatch(/覆盖率/);
    expect(result.detail).toMatch(/告警|null/);
  });

  it("insufficient panel days → evidence insufficient (no invention)", () => {
    const days = makeDays(2);
    expect(falsifySignalDelay(days, Q1_PRIORS, 8, 0.8).ok).toBe(false);
    expect(falsifySignalDelay(days, Q1_PRIORS, 8, 0.8).detail).toMatch(/证据不足/);
  });

  it("runFalsificationSuite wires the three when researchDays provided", () => {
    const days = makeDays(20);
    const suite = runFalsificationSuite({
      store: buildMemStore({ n: 20 }),
      decisionDate: FIXTURE_DATE,
      decisionAsOf: FIXTURE_ASOF,
      ticks: sampleTicks,
      cost: DEFAULT_COST,
      featureSample: {
        auction: { gap: 0.01, turnover: 0.01, amount: 1e7, price: 10 },
        bars: [{ close: 10, high: 10.2, low: 9.8, amount: 1e7 }],
      },
      researchDays: days,
      researchWeights: Q1_PRIORS,
      researchTopK: 8,
      researchQuantile: 0.8,
    });
    expect(suite.cases.some((c) => c.id === "signal_delay" && c.ok)).toBe(true);
    expect(suite.cases.some((c) => c.id === "label_shuffle" && c.ok)).toBe(true);
    expect(suite.cases.some((c) => c.id === "data_missing" && c.ok)).toBe(true);
  });
});
