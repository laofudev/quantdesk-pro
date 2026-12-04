import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIGS } from "@contracts/quant";
import { batchChunks, chunkCodes, hasAuctionTrade, mapAuctionRow, parseAuctionSnapshot, settledShare, type FyResult } from "./fuyao";
import { captureBackoffMs, remapStoredAuction, shouldRegenerateOfficial } from "./services";
import { b0TapeFilters } from "./b0-align";
import { hardBlock, volumeRatioFromBars } from "./strategy";
import { fromAuctionIntradayRow } from "./tushare";
import type { StoreAuction } from "./store";

// Real rows from /api/a-share/auction/snapshot?stage=final on 2026-12-01 09:29–09:31 (Asia/Shanghai), trimmed.
const pufa = { thscode: "600000.SH", ticker: "600000", name: "浦发银行", auction_price: 10.12, auction_pct: -1.0753, auction_amount: 3853696.0, auction_unmatched: -76.43, auction_volume_ratio: 0.0, pre_close_price: 10.23, open_price: 10.12, last_price: 10.12, float_market_cap: 337055083596 };
const xiandao = { thscode: "600641.SH", ticker: "600641", name: "先导基电", auction_price: 33.0, auction_pct: 8.055, auction_amount: 0.0, auction_unmatched: -1277.24, auction_turnover_pct: 0.6688, auction_volume_ratio: 0.0, pre_close_price: 30.54, open_price: 33.57, last_price: 33.59, float_market_cap: 31259859012.8 };
const pingan = { thscode: "000001.SZ", ticker: "000001", name: "平安银行", auction_price: 12.16, auction_pct: -0.491, auction_volume: 5893.0, auction_amount: 7165888.0, auction_unmatched: 2058.0, auction_turnover_pct: 0.003, auction_yesterday_ratio_pct: 0.3464, auction_volume_ratio: 0.0, pre_close_price: 12.22, open_price: 12.16, last_price: 12.16, float_market_cap: 235973129490.56 };
const catl = { thscode: "300750.SZ", ticker: "300750", name: "宁德时代", auction_price: 215.0, auction_pct: -1.7367, auction_volume: 6927.19, auction_amount: 1.4893459e8, auction_unmatched: 102.81, auction_turnover_pct: 0.0163, auction_yesterday_ratio_pct: 0.9227, auction_volume_ratio: 0.0, pre_close_price: 218.8, open_price: 215.0, last_price: 215.0, float_market_cap: 916032672845 };

describe("auction field mapping (2026-12-01 real shapes)", () => {
  it("treats auction_volume_ratio 0.0 as not computed and approximates it from yesterday's share", () => {
    const row = mapAuctionRow(pingan, "final");
    expect(row.volRatio).toBeCloseTo(0.3464 / 100 * 240, 6);
    expect(mapAuctionRow(pufa, "final").volRatio).toBeUndefined();
  });

  it("derives a Shanghai amount from turnover × float market cap when auction_amount is 0", () => {
    const row = mapAuctionRow(xiandao, "final");
    expect(row.amount).toBeCloseTo(0.006688 * 31259859012.8, 0);
    expect(row.volume).toBeCloseTo(row.amount! / 33, 0);
    expect(hasAuctionTrade(row)).toBe(true);
    expect((row.raw as { _derived?: string[] })._derived).toContain("amount<-turnover×mcap");
  });

  it("turnover × mcap agrees with the reported amount where Fuyao gives both", () => {
    for (const x of [pingan, catl]) {
      const implied = x.auction_turnover_pct / 100 * x.float_market_cap;
      expect(Math.abs(implied / x.auction_amount - 1)).toBeLessThan(0.02);
    }
  });

  it("derives Shanghai volume and turnover from amount when both are missing", () => {
    const row = mapAuctionRow(pufa, "final");
    expect(row.volume).toBeCloseTo(3853696 / 10.12, 0);
    expect(row.turnover).toBeCloseTo(3853696 / 337055083596, 10);
  });

  it("falls back to open_price and back-solves the previous close", () => {
    const row = mapAuctionRow({ thscode: "600001.SH", auction_pct: 2, open_price: 10.2, auction_amount: 1e6 }, "final");
    expect(row.price).toBe(10.2);
    expect(row.preClose).toBeCloseTo(10, 6);
  });

  it("keeps a real no-trade row as no trade", () => {
    const row = mapAuctionRow({ thscode: "600002.SH", auction_price: 5, pre_close_price: 5, auction_amount: 0, auction_volume_ratio: 0 }, "final");
    expect(hasAuctionTrade(row)).toBe(false);
  });

  it("rejects a final batch that has not settled yet and accepts a settled one", () => {
    const empty = Array.from({ length: 30 }, (_, i) => ({ thscode: `${String(600100 + i)}.SH`, auction_price: 10, pre_close_price: 10, auction_amount: 0, auction_volume_ratio: 0 }));
    const unsettled = parseAuctionSnapshot({ auction_phase: "matching", data_status: "final", item: empty }, "final");
    expect(unsettled.ok).toBe(false);
    if (!unsettled.ok) expect(unsettled.unsettled).toBe(true);
    const settled = parseAuctionSnapshot({ auction_phase: "matched", data_status: "final", item: [...empty.slice(0, 5), ...Array.from({ length: 25 }, () => pingan)] }, "final");
    expect(settled.ok).toBe(true);
    if (settled.ok) expect(settledShare(settled.rows)).toBeGreaterThan(0.8);
    // live snapshots are never gated this way
    expect(parseAuctionSnapshot({ data_status: "final", item: empty }, "live").ok).toBe(true);
  });
});

describe("B0 hard filter on mapped rows", () => {
  const asStore = (x: Record<string, unknown>): StoreAuction => { const r = mapAuctionRow(x, "final"); return { code: r.code, name: r.name ?? null, gap: r.gap ?? null, price: r.price ?? null, volume: r.volume ?? null, amount: r.amount ?? null, volRatio: r.volRatio ?? null, turnover: r.turnover ?? null, floatMcap: r.floatMcap ?? null, preClose: r.preClose ?? null, capturedAt: 0, late: false }; };
  it("a hot Shanghai open is no longer NO_AUCTION_TRADE and passes when volume ratio is unknown", () => {
    expect(hardBlock("600641.SH", "先导基电", asStore(xiandao), DEFAULT_CONFIGS.b0)).toBeNull();
  });
  it("the old stored values (amount 0, vol ratio 0) were vetoed", () => {
    const old = { ...asStore(xiandao), amount: 0, volRatio: 0 };
    expect(hardBlock("600641.SH", "先导基电", old, DEFAULT_CONFIGS.b0)).toBe("NO_AUCTION_TRADE");
    const lowRatio = { ...asStore(xiandao), volRatio: 0 };
    expect(hardBlock("600641.SH", "先导基电", lowRatio, DEFAULT_CONFIGS.b0)).toBeNull();
    expect(b0TapeFilters({
      openPct: 1, price: lowRatio.price, preClose: lowRatio.preClose, volRatio: 0, auctionVolRatio5d: 1.2, vwap: 33,
      auctionAmount: 8_000_000,
      prior: { turnover: 0.02, amount: 8_000_000, pe: 18, peTtm: 16, totalMcap: 2e10, basicsPresent: true },
      netMargin: null, minTurnover: 0.005, minAmount: 5_000_000, minVolRatio: 1,
    }).veto).toBe("VOLUME_RATIO_LOW");
  });
  it("volume ratio from bars: auction volume over the 5-day per-minute mean", () => {
    expect(volumeRatioFromBars(240_000, 24_000_000)).toBeCloseTo(2.4, 6);
    expect(volumeRatioFromBars(null, 1)).toBeNull();
    expect(volumeRatioFromBars(100, undefined)).toBeNull();
  });
});

describe("snapshot completeness and official regeneration", () => {
  it("retries only failed chunks and reports chunk coverage", async () => {
    const chunks = chunkCodes(Array.from({ length: 250 }, (_, i) => `${String(i).padStart(6, "0")}.SZ`));
    expect(chunks.map((c) => c.length)).toEqual([100, 100, 50]);
    const fail = new Set([1]);
    const fn = async (chunk: string[]): Promise<FyResult<string[]>> => fail.has(chunks.indexOf(chunk)) ? { ok: false, fail: "RATE", ms: 1 } : { ok: true, data: chunk, ms: 1 };
    const first = await batchChunks(chunks, fn, 2);
    expect(first.rows).toHaveLength(150);
    expect(first.failedChunks).toEqual([chunks[1]]);
    expect(first.okChunks).toBe(2);
    fail.clear();
    const retry = await batchChunks(first.failedChunks, fn, 2);
    expect(retry.rows).toHaveLength(100);
    expect(retry.failedChunks).toHaveLength(0);
  });

  it("an unsettled chunk throws the whole round away", async () => {
    const chunks = chunkCodes(Array.from({ length: 300 }, (_, i) => `${String(i).padStart(6, "0")}.SZ`));
    const r = await batchChunks(chunks, async (chunk) => chunk === chunks[0] ? { ok: false, fail: "UNSETTLED", message: "x", ms: 1 } : { ok: true, data: chunk, ms: 1 }, 1);
    expect(r.unsettled).toBe("x");
    expect(r.rows).toHaveLength(0);
  });

  it("regenerates the official run once a meaningfully fuller snapshot arrives before 09:29:30", () => {
    expect(shouldRegenerateOfficial({ previousGot: 4131, got: 5584, hms: "09:26:31", late: false })).toBe(true);
    expect(shouldRegenerateOfficial({ previousGot: 5584, got: 5590, hms: "09:26:40", late: false })).toBe(false);
    expect(shouldRegenerateOfficial({ previousGot: 4131, got: 5584, hms: "09:29:31", late: false })).toBe(false);
    expect(shouldRegenerateOfficial({ previousGot: 4131, got: 5584, hms: "09:31:00", late: true })).toBe(false);
    expect(shouldRegenerateOfficial({ previousGot: null, got: 5584, hms: "09:26:00", late: false })).toBe(false);
  });

  it("backs off between retry rounds", () => {
    expect(captureBackoffMs(0)).toBe(3000);
    expect(captureBackoffMs(20)).toBe(10000);
  });
});

describe("shadow run re-mapping of stored rows", () => {
  it("re-derives amount and drops the 0 vol ratio from raw_json", () => {
    const stored = { code: "600641.SH", name: "先导基电", gap: 0.08055, price: 33, volume: null, amount: 0, volRatio: 0, turnover: 0.006688, floatMcap: 31259859012.8, preClose: 30.54, capturedAt: 1, late: false, rawJson: JSON.stringify(xiandao) };
    const r = remapStoredAuction(stored);
    expect(r.amount).toBeGreaterThan(2e8);
    expect(r.volRatio).toBeNull();
    expect(remapStoredAuction({ ...stored, rawJson: null }).amount).toBe(0);
  });
});

describe("B0 eligibility on the 2026-12-01 Tushare official print", () => {
  it("lets 文投控股 through once the 55,347,292 yuan print is restored, and hides a stored amount of 0", () => {
    const raw = { thscode: "600715.SH", name: "文投控股", auction_price: 3.03, auction_pct: 0, auction_amount: 0.0, auction_turnover_pct: 0.627797, auction_volume_ratio: 0.0, pre_close_price: 3.03, float_market_cap: 8_816_099_600 };
    const stored = { code: "600715.SH", name: "文投控股", gap: 0, price: 3.03, volume: null, amount: 0, volRatio: 0, turnover: 0.00627797, floatMcap: 8_816_099_600, preClose: 3.03, capturedAt: 1, late: false, rawJson: JSON.stringify(raw) };
    expect(hardBlock("600715.SH", "文投控股", stored, DEFAULT_CONFIGS.b0)).toBe("NO_AUCTION_TRADE");
    const remapped = remapStoredAuction(stored);
    expect(remapped.amount).toBeGreaterThan(5_000_000);
    expect(hardBlock("600715.SH", "文投控股", remapped, DEFAULT_CONFIGS.b0)).toBeNull();
    const tushare = fromAuctionIntradayRow({ ts_code: "600715.SH", trade_date: "20261201", vol: 17969900, price: 3.08, amount: 55347292, pre_close: 3.03, turnover_rate: 0.627797, volume_ratio: 2.3149, float_share: 286237 });
    expect(tushare!.amount).toBe(55_347_292);
    expect(tushare!.gap).toBeCloseTo(3.08 / 3.03 - 1, 5);
    expect(hardBlock("600715.SH", "文投控股", { ...tushare!, name: "文投控股", volRatio: tushare!.volRatio, turnover: tushare!.turnover, floatMcap: tushare!.floatMcap, capturedAt: 1, late: false }, DEFAULT_CONFIGS.b0)).toBeNull();
  });

  it("excludes a near-limit-down auction on the live open band (open < -5%)", () => {
    const tushare = fromAuctionIntradayRow({ ts_code: "603960.SH", trade_date: "20261201", vol: 3960300, price: 21.27, amount: 84235581, pre_close: 23.63, turnover_rate: 1.51042, volume_ratio: 9.58427, float_share: 26219.8 });
    expect(tushare!.gap).toBeCloseTo(21.27 / 23.63 - 1, 5);
    expect(tushare!.gap!).toBeLessThan(-0.09);
    expect(hardBlock("603960.SH", "克来机电", { ...tushare!, name: "克来机电", volRatio: tushare!.volRatio, turnover: tushare!.turnover, floatMcap: tushare!.floatMcap, capturedAt: 1, late: false }, DEFAULT_CONFIGS.b0)).toBe("OPEN_TOO_LOW");
    const empty = { code: "603960.SH", name: "克来机电", gap: -0.0999, price: 21.27, volume: null, amount: 0, volRatio: null, turnover: null, floatMcap: null, preClose: 23.63, capturedAt: 1, late: false };
    expect(hardBlock("603960.SH", "克来机电", empty, DEFAULT_CONFIGS.b0)).toBe("NO_AUCTION_TRADE");
  });
});
