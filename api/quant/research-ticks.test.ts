import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_COST } from "@contracts/quant";
import { ExperimentLedger } from "./experiment-ledger";
import { Q1_PRIORS } from "./factors";
import { evaluateIterationShadowAdmission } from "./iteration-shadow-evidence";
import { buildResearchFillAndLabel, ticksFromResearchBook } from "./research-ticks";
import { runWalkForward, type ResearchDay, type ResearchFill } from "./iteration";
import { buildMemStore } from "./fixtures/mem-store";
import { independentRecalcFromTicks, recalcTradeTick } from "./independent-recalc";
import { netReturn } from "./cost";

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

function makeDays(n: number, opts?: { missingSell?: boolean; noFill?: boolean; noAuctionAmt?: boolean }): ResearchDay[] {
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
        const rowFill = opts?.noFill
          ? undefined
          : opts?.noAuctionAmt
            ? undefined
            : fill({
              buyPx: 10 + signal,
              sellPx: 10 + signal + 0.05 + (day % 3) * 0.01,
              buyRefAmount: 1_000_000 + name * 10_000,
              sellRefAmount: opts?.missingSell ? null : 2_000_000 + name * 5_000,
              sellRefSource: opts?.missingSell ? "missing" : "bar",
              exitDate: d.toISOString().slice(0, 10),
            });
        return {
          code: `600${String(name).padStart(3, "0")}.SH`,
          industry: ["银行", "电子", "医药生物", "计算机"][name % 4]!,
          factors: {
            gap: signal, turnover: (name * 3) % 7 / 10, amtToPrev: 1 + signal,
            maSpread: signal / 2, ret20: signal / 3, amp20: -signal / 4, distHigh: -signal / 5,
          },
          // Align with buildResearchFillAndLabel: no sell bar amount → no usable fwdNet.
          fwdNet: opts?.missingSell || !rowFill
            ? null
            : (signal - 0.4) / 100 + day * 0.00001,
          fill: rowFill,
        };
      }),
    });
  }
  return out;
}

describe("research label ↔ tick sell-ref alignment", () => {
  it("same fill: label net matches independent recalc when sell bar amount exists", () => {
    const labeled = buildResearchFillAndLabel({
      buyPx: 10,
      sellPx: 10.5,
      buyAuctionAmount: 8_000_000,
      sellBarAmount: 9_000_000,
      exitDate: "2026-02-03",
      cost: DEFAULT_COST,
    });
    expect(labeled.evidence).toBe("ok");
    expect(labeled.fill?.sellRefSource).toBe("bar");
    expect(labeled.fwdNet).not.toBeNull();
    const tick = {
      date: "2026-02-02",
      code: "600000.SH",
      buyPx: labeled.fill!.buyPx,
      sellPx: labeled.fill!.sellPx,
      notional: labeled.fill!.notional,
      buyRefAmount: labeled.fill!.buyRefAmount,
      sellRefAmount: labeled.fill!.sellRefAmount,
      sellRefSource: labeled.fill!.sellRefSource,
    } as const;
    const rebuilt = recalcTradeTick(tick, DEFAULT_COST);
    expect(rebuilt.sellRefAssumedFromBuyAuction).toBe(false);
    expect(labeled.fwdNet).toBeCloseTo(rebuilt.netRet, 12);
    expect(labeled.fwdNet).toBeCloseTo(
      netReturn(10, 10.5, 100_000, { buyRefAmount: 8_000_000, sellRefAmount: 9_000_000 }, DEFAULT_COST),
      12,
    );
  });

  it("missing sell bar amount: both sides mark missing; label net is null (no buy-auction fallback)", () => {
    const buyAuction = 8_000_000;
    const labeled = buildResearchFillAndLabel({
      buyPx: 10,
      sellPx: 10.5,
      buyAuctionAmount: buyAuction,
      sellBarAmount: null,
      exitDate: "2026-02-03",
      cost: DEFAULT_COST,
    });
    expect(labeled.evidence).toBe("insufficient");
    expect(labeled.fwdNet).toBeNull();
    expect(labeled.fill?.sellRefSource).toBe("missing");
    expect(labeled.fill?.sellRefAmount).toBeNull();
    // Must not silently equal netReturn that used buy auction as sellRef
    const dishonest = netReturn(10, 10.5, 100_000, { buyRefAmount: buyAuction, sellRefAmount: buyAuction }, DEFAULT_COST);
    expect(labeled.fwdNet).not.toBe(dishonest);
    const fake100k = netReturn(10, 10.5, 100_000, { buyRefAmount: buyAuction, sellRefAmount: 100_000 }, DEFAULT_COST);
    expect(labeled.fwdNet).not.toBe(fake100k);
  });

  it("missing buy auction amount: no fill, no invented label", () => {
    const labeled = buildResearchFillAndLabel({
      buyPx: 10,
      sellPx: 10.5,
      buyAuctionAmount: null,
      sellBarAmount: 9_000_000,
      exitDate: "2026-02-03",
      cost: DEFAULT_COST,
    });
    expect(labeled.fill).toBeUndefined();
    expect(labeled.fwdNet).toBeNull();
    expect(labeled.evidence).toBe("insufficient");
  });
});

describe("research panel → TradeTick", () => {
  it("builds ticks from fills with bar sellRef; never uses buy auction as sellRef", () => {
    const days = makeDays(20);
    const result = ticksFromResearchBook(days, Q1_PRIORS, 8, 0.8);
    expect(result.evidence).toBe("ok");
    expect(result.ticks.length).toBeGreaterThan(0);
    expect(result.ticks.every((t) => t.notional === 100_000)).toBe(true);
    expect(result.ticks.every((t) => t.buyRefAmount > 0)).toBe(true);
    expect(result.ticks.every((t) => t.sellRefSource === "bar" && t.sellRefAmount != null)).toBe(true);
    expect(result.ticks.every((t) => t.sellRefAmount !== t.buyRefAmount || t.sellRefAmount! > 0)).toBe(true);
    // Cost stress / replay can consume these ticks
    const recalc = independentRecalcFromTicks(result.ticks, DEFAULT_COST);
    expect(recalc.trades.length).toBe(result.ticks.length);
  });

  it("missing sell amount → no usable fwdNet → book emits no ticks for those names", () => {
    const days = makeDays(15, { missingSell: true });
    expect(days.every((d) => d.rows.every((r) => r.fwdNet == null))).toBe(true);
    expect(days.every((d) => d.rows.every((r) => r.fill?.sellRefSource === "missing"))).toBe(true);
    const result = ticksFromResearchBook(days, Q1_PRIORS, 8, 0.8);
    // Book selection requires fwdNet; aligned口径 means no invented labels → no ticks from this panel.
    expect(result.ticks).toEqual([]);
    expect(result.evidence).toBe("insufficient");
  });

  it("does not invent ticks when fills are absent", () => {
    const days = makeDays(10, { noFill: true });
    expect(days.every((d) => d.rows.every((r) => r.fill == null && r.fwdNet == null))).toBe(true);
    const result = ticksFromResearchBook(days, Q1_PRIORS, 8, 0.8);
    expect(result.ticks).toEqual([]);
    expect(result.evidence).toBe("insufficient");
    // No valued picks (fwdNet null) → nothing to skip-as-no-fill; still no invented ticks.
    expect(result.pickedNames).toBe(0);
  });

  it("feeds research ticks into shadow admission (may still fail other gates)", () => {
    const days = makeDays(40);
    const walked = runWalkForward(days, { topK: 8, minScoreQuantile: 0.8 }, { trainDays: 12, testDays: 5, embargoDays: 1 });
    expect("status" in walked).toBe(false);
    if ("status" in walked) return;
    const built = ticksFromResearchBook(days, walked.weights, walked.params.topK, walked.params.minScoreQuantile);
    expect(built.ticks.length).toBeGreaterThan(0);
    const ledger = new ExperimentLedger(join(mkdtempSync(join(tmpdir(), "rt-")), "ledger.jsonl"));
    const result = evaluateIterationShadowAdmission({
      days,
      walked,
      cost: DEFAULT_COST,
      store: buildMemStore({ n: 40 }),
      reference: { topK: 8, minScoreQuantile: 0.8, weights: Q1_PRIORS },
      ledger,
      hypothesis: "research ticks",
      author: "test",
      data_snapshot_id: "snap",
      ticks: built.ticks,
      featureSample: {
        auction: { gap: 0.02, turnover: 0.01, amount: 2e7, price: 10.5 },
        bars: Array.from({ length: 40 }, (_, i) => ({
          close: 10 + i * 0.01, high: 10.2 + i * 0.01, low: 9.8 + i * 0.01, amount: 1e7,
        })),
      },
    });
    // With real ticks, cost stress / replay are no longer blocked for missing ticks.
    expect(result.falsification.cases.find((c) => c.id === "replay")?.ok).toBe(true);
    expect(result.falsification.cases.find((c) => c.id === "cost_double")?.ok).toBe(true);
    expect(result.evidenceNotes.some((n) => /ticks=/.test(n))).toBe(true);
  });
});
