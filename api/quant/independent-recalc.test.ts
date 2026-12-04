import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEFAULT_COST } from "@contracts/quant";
import { buyCost, netReturn, sellCost } from "./cost";
import {
  GOLDEN_B0_COMPARISON_MISSING,
  GOLDEN_B0_INTERVAL,
  assertNavConsistency,
  independentRecalcFromExportedLedger,
  independentRecalcFromTicks,
  loadExportedTickLedgerFile,
  parseExportedTickCsv,
  parseExportedTickLedger,
  recalcTradeTick,
  type TradeTick,
} from "./independent-recalc";

const here = dirname(fileURLToPath(import.meta.url));
const fixturePath = join(here, "fixtures/independent-recalc-ticks.json");
const csvFixturePath = join(here, "fixtures/independent-recalc-sample.csv");
const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as {
  ticks: TradeTick[];
};

/** Sample from production export check: 2026-01-05 301050.SZ (synthetic row only; not the full dump). */
const SAMPLE_301050 = {
  date: "2026-01-05",
  code: "301050.SZ",
  buyPx: 53.34,
  sellPx: 55.33,
  weight: 0.125,
  notional: 125_000,
  auctionAmount: 40_952_491.52,
  platformNet: 0.0339296362954629,
  bothAuctionNet: 0.033203520809898635,
};

const SAMPLE_COST = {
  commission: 0.00025,
  minFee: 5,
  stampSell: 0.0005,
  transfer: 0.00001,
  capacityRatio: DEFAULT_COST.capacityRatio,
  slippageTiers: DEFAULT_COST.slippageTiers,
};

describe("independent tick-by-tick recalc", () => {
  it("pins the report's B0 long interval without inventing production P&L", () => {
    expect(GOLDEN_B0_INTERVAL.from).toBe("2026-01-01");
    expect(GOLDEN_B0_INTERVAL.to).toBe("2026-12-02");
    expect(GOLDEN_B0_INTERVAL.strategyFamily).toBe("b0");
    expect(GOLDEN_B0_COMPARISON_MISSING.length).toBeGreaterThan(0);
  });

  it("rebuilds per-trade fees and net return from ticks with explicit sell ref", () => {
    const tick = fixture.ticks[0]!;
    const rebuilt = recalcTradeTick(tick, DEFAULT_COST);
    expect(rebuilt.costBuy).toBe(buyCost(tick.notional, tick.buyRefAmount, DEFAULT_COST));
    const sellNotional = tick.notional * tick.sellPx / tick.buyPx;
    expect(rebuilt.costSell).toBe(sellCost(sellNotional, tick.sellRefAmount!, DEFAULT_COST));
    expect(rebuilt.grossRet).toBeCloseTo(tick.sellPx / tick.buyPx - 1, 12);
    expect(rebuilt.netRet).toBe(netReturn(tick.buyPx, tick.sellPx, tick.notional, {
      buyRefAmount: tick.buyRefAmount,
      sellRefAmount: tick.sellRefAmount!,
    }, DEFAULT_COST));
    expect(rebuilt.netRet).toBeLessThan(rebuilt.grossRet);
    expect(rebuilt.sellRefAssumedFromBuyAuction).toBe(false);
  });

  it("301050.SZ: buy slip 0.0015 + sell slip 0.0008 matches platform net_ret", () => {
    // auction ~40.95M → buy tier 0.0015; sellRef >= 50M → sell tier 0.0008
    const tick: TradeTick = {
      date: SAMPLE_301050.date,
      code: SAMPLE_301050.code,
      buyPx: SAMPLE_301050.buyPx,
      sellPx: SAMPLE_301050.sellPx,
      notional: SAMPLE_301050.notional,
      buyRefAmount: SAMPLE_301050.auctionAmount,
      sellRefAmount: 80_000_000,
      sellRefSource: "export",
      weight: SAMPLE_301050.weight,
    };
    const rebuilt = recalcTradeTick(tick, SAMPLE_COST);
    expect(rebuilt.netRet).toBeCloseTo(SAMPLE_301050.platformNet, 12);
    expect(rebuilt.sellRefAssumedFromBuyAuction).toBe(false);
  });

  it("301050.SZ: both sides on auction (0.0015) matches prior independent mismatch", () => {
    const tick: TradeTick = {
      date: SAMPLE_301050.date,
      code: SAMPLE_301050.code,
      buyPx: SAMPLE_301050.buyPx,
      sellPx: SAMPLE_301050.sellPx,
      notional: SAMPLE_301050.notional,
      buyRefAmount: SAMPLE_301050.auctionAmount,
      sellRefAmount: null,
      sellRefSource: "missing",
      weight: SAMPLE_301050.weight,
    };
    const rebuilt = recalcTradeTick(tick, SAMPLE_COST);
    expect(rebuilt.netRet).toBeCloseTo(SAMPLE_301050.bothAuctionNet, 12);
    expect(rebuilt.sellRefAssumedFromBuyAuction).toBe(true);
    expect(rebuilt.sellRefSource).toBe("missing");
  });

  it("does not silently treat auction_amount as sell ref when claiming export parity", () => {
    const parsed = parseExportedTickLedger({
      trades: [{
        date: SAMPLE_301050.date,
        code: SAMPLE_301050.code,
        status: "filled",
        buy_px: SAMPLE_301050.buyPx,
        sell_px: SAMPLE_301050.sellPx,
        weight: SAMPLE_301050.weight,
        auction_amount: SAMPLE_301050.auctionAmount,
        net_ret: SAMPLE_301050.platformNet,
      }],
    }, { capital: 1_000_000 });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.ledger.sellRefColumnAbsent).toBe(true);
    expect(parsed.ledger.ticks[0]!.sellRefSource).toBe("missing");
    expect(parsed.ledger.ticks[0]!.sellRefAmount).toBeNull();
    expect(parsed.ledger.ticks[0]!.notional).toBe(125_000);
    expect(parsed.warnings.some((w) => /卖出侧参照额|不静默/.test(w))).toBe(true);

    const via = independentRecalcFromExportedLedger({
      trades: parsed.ledger.ticks.map((t) => ({
        date: t.date, code: t.code, status: "filled",
        buyPx: t.buyPx, sellPx: t.sellPx, notional: t.notional,
        auctionAmount: t.buyRefAmount, weight: t.weight,
      })),
    }, SAMPLE_COST);
    expect(via.ok).toBe(true);
    if (!via.ok) return;
    expect(via.result.summary.missingSellRefTrades).toBe(1);
    expect(via.result.trades[0]!.sellRefAssumedFromBuyAuction).toBe(true);
    expect(via.result.trades[0]!.netRet).toBeCloseTo(SAMPLE_301050.bothAuctionNet, 12);
    // Must not equal platform when sell ref was faked from auction
    expect(via.result.trades[0]!.netRet).not.toBeCloseTo(SAMPLE_301050.platformNet, 6);
  });

  it("uses an explicit sell-side column when the export actually has one", () => {
    const parsed = parseExportedTickLedger({
      trades: [{
        date: SAMPLE_301050.date,
        code: SAMPLE_301050.code,
        status: "filled",
        buy_px: SAMPLE_301050.buyPx,
        sell_px: SAMPLE_301050.sellPx,
        weight: SAMPLE_301050.weight,
        auction_amount: SAMPLE_301050.auctionAmount,
        sell_day_amount: 80_000_000,
      }],
    }, { capital: 1_000_000 });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.ledger.sellRefColumnAbsent).toBe(false);
    expect(parsed.ledger.ticks[0]!.sellRefAmount).toBe(80_000_000);
    expect(parsed.ledger.ticks[0]!.sellRefSource).toBe("export");
    const rebuilt = recalcTradeTick(parsed.ledger.ticks[0]!, SAMPLE_COST);
    expect(rebuilt.netRet).toBeCloseTo(SAMPLE_301050.platformNet, 12);
  });

  it("parses platform-style CSV (buy_px/sell_px/auction_amount/status/weight/day_nav)", () => {
    const csv = readFileSync(csvFixturePath, "utf8");
    const parsed = parseExportedTickCsv(csv, { capital: 1_000_000 });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.ledger.ticks).toHaveLength(2);
    expect(parsed.ledger.ticks[0]!.code).toBe("301050.SZ");
    expect(parsed.ledger.ticks[0]!.buyPx).toBe(53.34);
    expect(parsed.ledger.ticks[0]!.sellRefSource).toBe("missing");
    expect(parsed.ledger.platformDaily?.length).toBe(2);
    expect(parsed.ledger.sellRefColumnAbsent).toBe(true);
  });

  it("rebuilds NAV, maxDD, Sharpe, turnover and annualized from the fixture ledger", () => {
    const result = independentRecalcFromTicks(fixture.ticks, DEFAULT_COST);
    expect(result.trades).toHaveLength(fixture.ticks.length);
    expect(result.daily).toHaveLength(3);
    const check = assertNavConsistency(result.daily);
    expect(result.metrics.maxDD).toBe(check.maxDD);
    expect(result.metrics.annualized).toBe(check.annualized);
    expect(result.metrics.trades).toBe(4);
    expect(result.metrics.turnover == null || Number.isFinite(result.metrics.turnover)).toBe(true);
    expect(result.metrics.maxDD!).toBeLessThan(0);
    expect(result.summary.emptyDayPolicy).toBe("omit");
  });

  it("carry_flat keeps no-filled calendar days without pretending they were traded", () => {
    const ticks = fixture.ticks.filter((t) => t.date === "2026-01-05" || t.date === "2026-01-07");
    const result = independentRecalcFromTicks(ticks, DEFAULT_COST, {
      calendarDates: ["2026-01-05", "2026-01-06", "2026-01-07"],
      emptyDayPolicy: "carry_flat",
    });
    expect(result.daily).toHaveLength(3);
    expect(result.daily[1]!.kind).toBe("carry_flat");
    expect(result.daily[1]!.nav).toBe(result.daily[0]!.nav);
    expect(result.summary.carryFlatDays).toBe(1);
    expect(result.summary.emptyDayNote).toMatch(/carry_flat/);
  });

  it("parses an exported tick ledger and recomputes from it", () => {
    const exported = {
      interval: { from: "2026-01-01", to: "2026-12-02", strategyFamily: "b0" },
      source: "synthetic-fixture",
      ticks: fixture.ticks,
    };
    const parsed = parseExportedTickLedger(exported);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const viaExport = independentRecalcFromExportedLedger(exported, DEFAULT_COST);
    expect(viaExport.ok).toBe(true);
    if (!viaExport.ok) return;
    expect(viaExport.missingForProductionCompare).toEqual([...GOLDEN_B0_COMPARISON_MISSING]);
    expect(viaExport.result.metrics).toEqual(independentRecalcFromTicks(fixture.ticks, DEFAULT_COST).metrics);
  });

  it("accepts entryPx/exitPx aliases in exports", () => {
    const parsed = parseExportedTickLedger({
      ticks: [{
        date: "2026-01-05",
        code: "600000.SH",
        entryPx: 10,
        exitPx: 10.1,
        notional: 100000,
        buyRefAmount: 20_000_000,
        sellRefAmount: 20_000_000,
      }],
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.ledger.ticks[0]!.buyPx).toBe(10);
    expect(parsed.ledger.ticks[0]!.sellPx).toBe(10.1);
    expect(parsed.ledger.ticks[0]!.sellRefSource).toBe("export");
  });

  it("aligns with backtest trades export (filled + entryPx/exitPx; skips noBuy)", () => {
    const parsed = parseExportedTickLedger({
      fromDate: "2026-01-01",
      toDate: "2026-12-02",
      strategyId: "b0",
      trades: [
        { date: "2026-01-05", code: "600000.SH", status: "filled", entryPx: 10, exitPx: 10.2, fillRatio: 1 },
        { date: "2026-01-05", code: "600001.SH", status: "noBuy", entryPx: 9, exitPx: null, fillRatio: 0 },
        { date: "2026-01-06", code: "000001.SZ", status: "filled", entryPx: 12, exitPx: 11.8, fillRatio: 1, notional: 50_000 },
      ],
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.ledger.ticks).toHaveLength(2);
    expect(parsed.ledger.ticks[0]!.notional).toBe(100_000);
    expect(parsed.ledger.ticks[1]!.notional).toBe(50_000);
    expect(parsed.warnings.some((w) => /回测 trades|notional|noBuy|非成交|卖出侧/.test(w))).toBe(true);
  });

  it("does not invent production ticks when the export file is absent", () => {
    const missing = loadExportedTickLedgerFile(join(here, "fixtures/production-b0-2026-golden-ticks.json"));
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.error).toMatch(/不存在/);
    expect(missing.missing.some((m) => /生产导出|缺少文件/.test(m))).toBe(true);
  });

  it("loads the synthetic fixture file as an export", () => {
    const loaded = loadExportedTickLedgerFile(fixturePath);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.ledger.ticks.length).toBe(fixture.ticks.length);
  });

  it("loads the synthetic CSV fixture", () => {
    const loaded = loadExportedTickLedgerFile(csvFixturePath, { capital: 1_000_000 });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.ledger.ticks[0]!.code).toBe("301050.SZ");
  });

  it("reads platform backtest JSON with sellDayAmount + daily calendar for carry_flat", () => {
    const exported = {
      fromDate: "2026-01-01",
      toDate: "2026-12-02",
      strategyId: "b0",
      calendarDates: ["2026-01-05", "2026-01-06", "2026-01-07"],
      daily: [
        { date: "2026-01-05", nav: 1.01, nTargets: 8 },
        { date: "2026-01-06", nav: 1.01, nTargets: 0 },
        { date: "2026-01-07", nav: 1.02, nTargets: 8 },
      ],
      trades: [
        {
          date: "2026-01-05", code: "301050.SZ", status: "filled",
          entryPx: SAMPLE_301050.buyPx, exitPx: SAMPLE_301050.sellPx,
          weight: SAMPLE_301050.weight, notional: SAMPLE_301050.notional,
          auctionAmount: SAMPLE_301050.auctionAmount, sellDayAmount: 80_000_000,
          grossRet: 0.0373078365204342, netRet: SAMPLE_301050.platformNet,
        },
        {
          date: "2026-01-07", code: "600000.SH", status: "filled",
          entryPx: 10, exitPx: 10.1, weight: 0.125, notional: 125_000,
          auctionAmount: 22_000_000, sellDayAmount: 60_000_000,
        },
      ],
    };
    const via = independentRecalcFromExportedLedger(exported, SAMPLE_COST, { emptyDayPolicy: "carry_flat" });
    expect(via.ok).toBe(true);
    if (!via.ok) return;
    expect(via.result.summary.missingSellRefTrades).toBe(0);
    expect(via.result.trades[0]!.netRet).toBeCloseTo(SAMPLE_301050.platformNet, 12);
    expect(via.result.daily).toHaveLength(3);
    expect(via.result.daily[1]!.kind).toBe("carry_flat");
    expect(via.result.platformDaily?.some((d) => d.date === "2026-01-05")).toBe(true);
  });
});
