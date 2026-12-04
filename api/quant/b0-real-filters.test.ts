import { describe, expect, it } from "vitest";
import { auctionVwapFromPrint, b0TapeFilters, decisionAuctionRange, filterStatList, lossBlock, skipWarnings, tallyFilter, type FilterStat } from "./b0-align";
import { tushareCacheKey } from "./tushare";

const prior = { turnover: 0.02, amount: 8_000_000, pe: 18, peTtm: 16, totalMcap: 2e10, basicsPresent: true };

function tape(over: Partial<Parameters<typeof b0TapeFilters>[0]> = {}) {
  return b0TapeFilters({
    openPct: 2, price: 10, preClose: 9.8, volRatio: 2, auctionVolRatio5d: 1.4, vwap: 10.05,
    auctionAmount: 8_000_000, prior, netMargin: null, minTurnover: 0.005, minAmount: 5_000_000, minVolRatio: 1, ...over,
  });
}

describe("auction VWAP from the real print", () => {
  it("treats stk_auction amount as yuan and volume as shares", () => {
    expect(auctionVwapFromPrint(10_000, 1_000, 10)).toBe(10);
  });

  it("converts Fuyao lots when amount / volume is about 100 times the price", () => {
    expect(auctionVwapFromPrint(10_000, 10, 10)).toBe(10);
  });

  it("converts a 千元 amount when the raw ratio is about 0.001 of the price", () => {
    expect(auctionVwapFromPrint(10, 1_000, 10)).toBe(10);
  });

  it("stays missing only when amount or volume is absent", () => {
    expect(auctionVwapFromPrint(null, 1_000, 10)).toBeNull();
    expect(auctionVwapFromPrint(10_000, 0, 10)).toBeNull();
  });
});

describe("auction amount floor, with T-1 turnover unchanged", () => {
  it("does not reject a tiny auction turnover when yesterday's full-day turnover clears 0.5%", () => {
    const result = tape();
    expect(result.veto).toBeNull();
    expect(result.events.some((event) => event.rule === "DAY_TURNOVER_LOW")).toBe(false);
  });

  it("rejects an auction print below 500万 and ignores a low T-1 amount", () => {
    expect(tape({ auctionAmount: 4_000_000, prior: { ...prior, amount: 80_000_000 } }).veto).toBe("AUCTION_AMOUNT_LOW");
    expect(tape({ auctionAmount: 8_000_000, prior: { ...prior, amount: 4_000_000 } }).veto).toBeNull();
    expect(tape({ prior: { ...prior, turnover: 0.002 } }).veto).toBe("DAY_TURNOVER_LOW");
  });

  it("excludes a missing auction print and does not veto a missing T-1 amount", () => {
    const missing = tape({ auctionAmount: null, prior: { ...prior, amount: null } });
    expect(missing.veto).toBe("AUCTION_AMOUNT_LOW");
    expect(missing.events).toContainEqual({ rule: "AUCTION_AMOUNT_LOW", kind: "eliminated" });
    expect(missing.events.some((event) => event.rule === "DAY_AMOUNT_LOW")).toBe(false);
    const result = tape({ auctionAmount: 8_000_000, prior: { ...prior, turnover: null, amount: null } });
    const stats = new Map<string, FilterStat>();
    for (const event of result.events) tallyFilter(stats, event.rule, event.kind);
    const rows = filterStatList(stats);
    expect(rows.find((row) => row.rule === "DAY_TURNOVER_LOW")).toMatchObject({ eliminated: 0, skipped: 1 });
    expect(rows.find((row) => row.rule === "AUCTION_AMOUNT_LOW")).toBeUndefined();
    expect(skipWarnings(rows).map((warning) => warning.code)).toEqual(["DAY_TURNOVER_LOW_SKIPPED"]);
  });

  it("lets a defense name through only the liquidity gates", () => {
    const thin = tape({ volRatio: 0.4 });
    expect(thin.veto).toBe("VOLUME_RATIO_LOW");
    expect(thin.defenseLiquidity).toBe(true);
    const loss = tape({ volRatio: 0.4, prior: { ...prior, pe: null, peTtm: null } });
    expect(loss.defenseLiquidity).toBe(false);
  });
});

describe("loss makers versus a missing PE", () => {
  it("treats a stored daily_basic row with both PE fields empty as a loss", () => {
    expect(lossBlock({ pe: null, peTtm: null, basicsPresent: true, netMargin: null })).toBe("loss");
  });

  it("does not exclude a profitable PE, and caps PE above 100", () => {
    expect(lossBlock({ pe: 18, peTtm: null, basicsPresent: true, netMargin: null })).toBe("ok");
    expect(lossBlock({ pe: 120, peTtm: 12, basicsPresent: true, netMargin: null })).toBe("cap");
  });

  it("uses a negative net margin only when both PE fields are empty, and flags a missing row", () => {
    expect(lossBlock({ pe: null, peTtm: 12, basicsPresent: false, netMargin: -0.04 })).toBe("ok");
    expect(lossBlock({ pe: null, peTtm: null, basicsPresent: false, netMargin: -0.04 })).toBe("loss");
    expect(lossBlock({ pe: null, peTtm: null, basicsPresent: false, netMargin: null })).toBe("unknown");
    expect(tape({ prior: null, netMargin: null }).events).toContainEqual({ rule: "PE_LOSS", kind: "skipped" });
    expect(tape({ prior: { ...prior, pe: null, peTtm: null }, netMargin: null }).veto).toBe("PE_LOSS");
  });
});

describe("auction range is the single match price in every chain", () => {
  it("evaluates the 5% rule as zero instead of skipping a vendor high and low", () => {
    expect(decisionAuctionRange(10)).toEqual({ high: 10, low: 10 });
    const result = tape({ price: 10, preClose: 9.5 });
    expect(result.events.find((event) => event.rule === "AUCTION_RANGE_HIGH")).toBeUndefined();
  });
});

describe("daily_basic cache key includes the requested fields", () => {
  it("does not reuse a payload that omitted total_mv or turnover_rate", () => {
    const params = { trade_date: "20261201" };
    const oldKey = tushareCacheKey("daily_basic", params, "ts_code,trade_date,pe,pe_ttm,pb");
    const newKey = tushareCacheKey("daily_basic", params, "ts_code,trade_date,pe,pe_ttm,pb,total_mv,turnover_rate");
    expect(newKey).not.toBe(oldKey);
  });
});
