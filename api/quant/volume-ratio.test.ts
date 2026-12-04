import { describe, expect, it } from "vitest";
import { remapStoredAuction } from "./fuyao";
import { describeVolumeRatioMissing, volumeRatioFromBars } from "./strategy";
import { fromAuctionIntradayRow, fromTushareVolumeRatio, TUSHARE_VOLUME_RATIO_TO_AUCTION } from "./tushare";

describe("Tushare volume_ratio scale", () => {
  it("converts stk_auction volume_ratio onto the 1.0 竞价量比 (exactly × 2.4)", () => {
    // 2026-12-01 宏川智慧: vendor 54.6601 vs bar-based 131.18; 131.18/54.6601 = 2.4
    const avgDailyShares = 5_544_811.4;
    const auctionShares = 3_030_800;
    expect(TUSHARE_VOLUME_RATIO_TO_AUCTION).toBe(2.4);
    expect(fromTushareVolumeRatio(54.6601)).toBeCloseTo(54.6601 * 2.4, 6);
    expect(fromTushareVolumeRatio(54.6601)).toBeCloseTo(volumeRatioFromBars(auctionShares, avgDailyShares)!, 3);
    expect(fromTushareVolumeRatio(0)).toBeNull();
    expect(fromTushareVolumeRatio(null)).toBeNull();
  });

  it("maps and remaps already-stored raw Tushare volume_ratio so old snapshots stay consistent", () => {
    const mapped = fromAuctionIntradayRow({
      ts_code: "002930.SZ", trade_date: "20261201", vol: 3030800, price: 7.61, amount: 23064388,
      pre_close: 7.35, turnover_rate: 0.699279, volume_ratio: 54.6601, float_share: 43341.8,
    });
    expect(mapped!.volRatio).toBeCloseTo(131.184, 3);
    const stored = remapStoredAuction({
      code: "002930.SZ", name: "宏川智慧", gap: 0.0354, price: 7.61, volume: 3030800, amount: 23064388,
      volRatio: 54.6601, turnover: 0.00699279, floatMcap: 1, preClose: 7.35, capturedAt: 1, late: false,
      src: "tushare",
      rawJson: JSON.stringify({ ts_code: "002930.SZ", volume_ratio: 54.6601, _api: "stk_auction" }),
    });
    expect(stored.volRatio).toBeCloseTo(131.184, 3);
  });

  it("says how many stocks lack a volume ratio, and calls out B-shares", () => {
    const codes = [
      "200011.SZ", "200012.SZ", "200026.SZ", "200028.SZ", "200429.SZ", "200488.SZ", "200539.SZ", "200725.SZ", "200726.SZ",
      "900901.SH", "900904.SH", "900905.SH", "900908.SH", "900909.SH", "900910.SH", "900911.SH", "900917.SH", "900925.SH",
      "900926.SH", "900932.SH", "900941.SH", "900948.SH", "562690.SH",
    ];
    const text = describeVolumeRatioMissing(codes);
    expect(text).toContain("有 23 只股票");
    expect(text).toContain("B股 22 只");
    expect(text).toContain("非 B 股 1 只");
    expect(text).toContain("562690.SH");
    expect(text).toContain("200725.SZ");
  });
});
