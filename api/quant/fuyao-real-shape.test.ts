import { describe, expect, it } from "vitest";
import { auctionVolumeShares, parseAuctionSnapshot } from "./fuyao";
import { fromDailyRow, fromFinanceRow, fromStockBasicRow, classifyTushareFailure } from "./tushare";

// Shapes copied from real responses captured on 2026-12-01 02:16 (Asia/Shanghai), values trimmed.
const maotai = { thscode: "600519.SH", ticker: "600519", name: "贵州茅台", auction_price: 1465.0, auction_pct: -0.4999, auction_volume: 354.12, auction_amount: 5.187858e7, auction_unmatched: 1.88, auction_turnover_pct: 0.0028, auction_yesterday_ratio_pct: 0.8896, auction_volume_ratio: 0.7212, pre_close_price: 1472.36, open_price: 1465.0, last_price: 1465.5, float_market_cap: 1831994586265.5 };

describe("fuyao auction snapshot (real response shape)", () => {
  it("drops not_ready answers, which carry the previous session's auction", () => {
    const parsed = parseAuctionSnapshot({ timestamp: 1796062616747, auction_phase: "closed", data_status: "not_ready", total: 1, item: [maotai] }, "live");
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.message).toContain("not_ready");
  });

  it("parses a ready answer and converts percent fields and lot volumes", () => {
    const parsed = parseAuctionSnapshot({ auction_phase: "final", data_status: "ready", total: 1, item: [maotai] }, "final");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const row = parsed.rows[0]!;
    expect(row.code).toBe("600519.SH");
    expect(row.gap).toBeCloseTo(-0.004999, 6);
    expect(row.price! / row.preClose! - 1).toBeCloseTo(row.gap!, 4);
    expect(row.turnover).toBeCloseTo(0.000028, 8);
    expect(row.volume).toBeCloseTo(35412, 0);
    expect(row.amount! / (row.volume! * row.price!)).toBeCloseTo(1, 2);
  });

  it("leaves volumes that are already shares alone", () => {
    expect(auctionVolumeShares(12600, 17904600, 1421)).toBe(12600);
    expect(auctionVolumeShares(8774, 188018050, 214.29)).toBe(877400);
    expect(auctionVolumeShares(100, undefined, 10)).toBe(100);
  });
});

describe("tushare rows (real response shape)", () => {
  it("daily: lots and thousand-yuan become shares and yuan", () => {
    const row = fromDailyRow({ ts_code: "000001.SZ", trade_date: "20261130", open: 12.17, high: 12.32, low: 12.12, close: 12.22, pre_close: 12.23, vol: 1701124.72, amount: 2077842.93727 })!;
    expect(row.date).toBe("2026-11-30");
    expect(row.volume).toBeCloseTo(170112472, 0);
    expect(row.amount! / row.volume).toBeGreaterThan(12.1);
    expect(row.amount! / row.volume).toBeLessThan(12.33);
  });

  it("stock_basic: delisted T-prefixed codes are skipped, normal rows kept", () => {
    expect(fromStockBasicRow({ ts_code: "T600018.SH", name: "上港集箱(退)", industry: null, list_date: "20000719", delist_date: "20061020", list_status: "D" })).toBeNull();
    expect(fromStockBasicRow({ ts_code: "920067.BJ", name: "华晟智能", industry: "专用机械", list_date: "20261123", delist_date: null, list_status: "L" })?.listDate).toBe("2026-11-23");
  });

  it("fina_indicator: percent points become fractions", () => {
    const row = fromFinanceRow({ ts_code: "600519.SH", ann_date: "20261031", end_date: "20260930", roe: 24.995, netprofit_yoy: -0.2465, or_yoy: 1.9595, netprofit_margin: 50.9405, debt_to_assets: 11.9016 })!;
    expect(row.roe).toBeCloseTo(0.24995, 6);
    expect(row.debtRatio).toBeCloseTo(0.119016, 6);
  });

  it("the real stk_auction_o refusal is classified as PERMISSION", () => {
    expect(classifyTushareFailure(40203, "抱歉，您没有接口(stk_auction_o)访问权限，权限的具体详情访问：https://tushare.pro/document/1?doc_id=108。")).toBe("PERMISSION");
  });
});
