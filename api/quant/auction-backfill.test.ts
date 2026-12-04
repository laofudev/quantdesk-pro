import { describe, expect, it } from "vitest";
import { MYSQL_SIGNED_INT_MAX, captureElapsedMs } from "./auction-persist";
import { summarizeAuctionBackfill } from "./jobs";
import { displayVolRatio } from "./strategy";
import { fromAuctionOpenRow, fromAuctionIntradayRow } from "./tushare";
import { shAt } from "./time";

describe("captureElapsedMs", () => {
  it("stores a short fetch duration unchanged", () => {
    expect(captureElapsedMs(1_000, 2_643)).toBe(1_643);
  });

  it("does not write now-minus-historical-capturedAt into a signed INT column", () => {
    const capturedAt = shAt("2026-05-25", "09:25:00");
    const now = 1_779_672_300_000 + 16_430_401_523; // matches the production overflow payload shape
    const raw = now - capturedAt;
    expect(raw).toBeGreaterThan(MYSQL_SIGNED_INT_MAX);
    expect(captureElapsedMs(capturedAt, now)).toBe(MYSQL_SIGNED_INT_MAX);
  });

  it("treats missing, non-finite, or inverted clocks as 0", () => {
    expect(captureElapsedMs(undefined, 10)).toBe(0);
    expect(captureElapsedMs(Number.NaN, 10)).toBe(0);
    expect(captureElapsedMs(20, 10)).toBe(0);
  });
});

describe("summarizeAuctionBackfill", () => {
  it("keeps going after per-day failures and mentions them", () => {
    const text = summarizeAuctionBackfill({
      total: 130, days: 128, rows: 700_000, empty: 1,
      failed: ["2026-05-25 Failed query: insert into `auction_captures`"],
      from: "2026-05-25", to: "2026-12-01",
    });
    expect(text).toContain("失败 1 天");
    expect(text).toContain("2026-05-25");
    expect(text).toContain("有数据 128 天");
  });
});

describe("displayVolRatio", () => {
  it("hides snapshot 0 so the UI does not show 0.00 as a real volume ratio", () => {
    expect(displayVolRatio(0)).toBeNull();
    expect(displayVolRatio(null)).toBeNull();
    expect(displayVolRatio(1.87)).toBeCloseTo(1.87, 6);
  });
});

describe("Tushare auction row builder", () => {
  it("maps realistic stk_auction_o fields (vol=shares, amount=yuan) and computes gap from pre-close", () => {
    const mapped = fromAuctionOpenRow({
      ts_code: "000001.SZ",
      trade_date: "20260525",
      close: 11.52,
      open: 11.5,
      high: 11.55,
      low: 11.48,
      vol: 1_256_800,
      amount: 14_463_000,
      vwap: 11.508,
    });
    expect(mapped).toMatchObject({ code: "000001.SZ", date: "2026-05-25", price: 11.52, volume: 1_256_800, amount: 14_463_000 });
    const preClose = 11.4;
    const gap = mapped!.price / preClose - 1;
    expect(gap).toBeCloseTo(0.010526, 5);
  });

  it("maps realistic stk_auction fields including volume_ratio", () => {
    const mapped = fromAuctionIntradayRow({
      ts_code: "600000.SH",
      trade_date: "20261201",
      price: 10.2,
      vol: 800_000,
      amount: 8_160_000,
      pre_close: 10,
      turnover_rate: 0.35,
      volume_ratio: 1.42,
      float_share: 1200,
    });
    expect(mapped).toMatchObject({ code: "600000.SH", date: "2026-12-01", price: 10.2, volume: 800_000, amount: 8_160_000 });
    expect(mapped!.volRatio).toBeCloseTo(1.42 * 2.4, 6);
    expect(mapped!.gap).toBeCloseTo(0.02, 8);
    expect(mapped!.turnover).toBeCloseTo(0.0035, 8);
  });
});
