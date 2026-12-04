import { describe, expect, it } from "vitest";
import { DEFAULT_COST } from "@contracts/quant";
import { dailyNavCsv, tradesCsv, type TradeSim } from "./backtest";
import { parseExportedTickCsv, independentRecalcFromExportedLedger } from "./independent-recalc";
import { settlePosition, type PriceBar } from "./settle";

describe("backtest export for independent recalc", () => {
  it("settlePosition exposes sell-day bar.amount as sellRefAmount", () => {
    const bar: PriceBar = {
      date: "2026-01-06", open: 10, high: 10.5, low: 9.8, close: 10.2, preClose: 10,
      volume: 1e6, amount: 80_000_000, complete: true,
    };
    const settled = settlePosition({
      code: "301050.SZ", isST: false, buyPx: 53.34, shares: 100, auctionAmount: 40_952_491.52,
      cost: DEFAULT_COST, tradingDaysAfter: ["2026-01-06"],
      bars: new Map([["2026-01-06", bar]]), asOfDate: "2026-01-06", sessionComplete: true,
    });
    expect(settled.status).toBe("settled");
    expect(settled.sellRefFromBar).toBe(true);
    expect(settled.sellRefAmount).toBe(80_000_000);
  });

  it("tradesCsv includes sell_day_amount and day_nav; empty sell cell stays empty", () => {
    const trades: TradeSim[] = [
      {
        code: "301050.SZ", date: "2026-01-05", status: "filled",
        entryPx: 53.34, exitPx: 55.33, exitDate: "2026-01-06",
        grossRet: 0.037, netRet: 0.0339, fillRatio: 1, approximate: false,
        weight: 0.125, notional: 125_000, auctionAmount: 40_952_491.52, sellDayAmount: 80_000_000,
      },
      {
        code: "600000.SH", date: "2026-01-06", status: "filled",
        entryPx: 10, exitPx: 10.1, exitDate: "2026-01-07",
        grossRet: 0.01, netRet: 0.007, fillRatio: 1, approximate: false,
        weight: 0.125, notional: 125_000, auctionAmount: 22_000_000, sellDayAmount: null,
      },
    ];
    const daily = [
      { date: "2026-01-05", nav: 1.004, nTargets: 8 },
      { date: "2026-01-06", nav: 1.005, nTargets: 8 },
      { date: "2026-01-07", nav: 1.005, nTargets: 0 },
    ];
    const csv = tradesCsv(trades, daily);
    expect(csv.split("\n")[0]).toMatch(/sell_day_amount/);
    expect(csv).toContain("80000000");
    // Second row: sell_day_amount empty between commas (not auction amount).
    const row2 = csv.split("\n")[2]!;
    expect(row2).toMatch(/22000000,10,10\.1,,2026-01-07/);
    const navCsv = dailyNavCsv(daily);
    expect(navCsv.split("\n")).toHaveLength(4);
    expect(navCsv).toContain("2026-01-07,1.005,0");

    const parsed = parseExportedTickCsv(csv, { capital: 1_000_000 });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.ledger.sellRefColumnAbsent).toBe(false);
    expect(parsed.ledger.ticks[0]!.sellRefSource).toBe("export");
    expect(parsed.ledger.ticks[0]!.sellRefAmount).toBe(80_000_000);
    expect(parsed.ledger.ticks[1]!.sellRefSource).toBe("missing");
    expect(parsed.ledger.ticks[1]!.sellRefAmount).toBeNull();

    const via = independentRecalcFromExportedLedger(
      { trades: parsed.ledger.ticks.map((t) => ({
        date: t.date, code: t.code, status: "filled",
        buyPx: t.buyPx, sellPx: t.sellPx, weight: t.weight, notional: t.notional,
        auction_amount: t.buyRefAmount, sell_day_amount: t.sellRefAmount,
        day_nav: t.platformDayNav,
      })), calendarDates: daily.map((d) => d.date) },
      DEFAULT_COST,
      { emptyDayPolicy: "carry_flat", calendarDates: daily.map((d) => d.date) },
    );
    expect(via.ok).toBe(true);
    if (!via.ok) return;
    expect(via.result.summary.sellRefPresentTrades).toBe(1);
    expect(via.result.summary.missingSellRefTrades).toBe(1);
    expect(via.result.summary.carryFlatDays).toBe(1);
  });
});
