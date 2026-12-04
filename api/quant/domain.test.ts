import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_COST } from "@contracts/quant";
import { auctionSemanticHash, auctionWindow, detectGapContamination, extractQuoteAt, inferCaptureStartedAt, isAmountSparse, isOfficialFinalWindow, officialWindowVerdict, preferCompleteAuctionTape, sameFootprintAsLateCapture, selectOfficialWindowCapture, shouldStartPipelineAfterCapture } from "./auction-window";
import { canPullLiveStkAuction, canUseStkAuctionForOfficial, fillMissingAuctionRows } from "./auction-tushare";
import { classifyDailyBar, mergeDailyBar, planBarWrites } from "./bars";
import { decryptCredential, deriveKey, encryptCredential, maskKey } from "./credentials";
import { edwinScore, icWeights, rankIC, visibleFinance } from "./factors";
import { AMBIGUOUS_INDUSTRY_NAMES, resolveIndustry } from "./industry";
import { assessPromotion, capResearchCodes, selectResearchUniverse, runWalkForward, walkForwardFolds, type ResearchDay } from "./iteration";
import { financeBackfillOrder } from "./jobs";
import { annualizedReturn, averageTurnover, maxDrawdown, sharpeRatio } from "./metrics";
import { isOfficialRun } from "./official";
import { filterByScoreQuantile } from "./quantile";
import { resolveEntry } from "./backtest";
import { dueJobs } from "./schedule";
import { canSellAtClose, settlePosition, summarizeSettlements, type PriceBar } from "./settle";
import { shAt } from "./time";
import { evaluateOpenFill, listedTradingDays } from "./tradability";
import { cacheTtlMs, classifyTushareFailure, fromAuctionIntradayRow, fromAuctionOpenRow, fromDailyRow, fromFinanceRow, redactSecret, resetTushareThrottle, STK_AUCTION_HISTORY_START, tushareQuery } from "./tushare";
import { volumeRatioFromBars } from "./strategy";

const costConfig = { excludeST: true, excludeBSE: true, cost: DEFAULT_COST };
const days = ["2026-01-05", "2026-01-06", "2026-01-07", "2026-01-08", "2026-01-09"];

function fill(code: string, name: string, preClose: number | null, open: number | null, extra: Partial<Parameters<typeof evaluateOpenFill>[0]> = {}) {
  return evaluateOpenFill({ code, name, preClose, open, auctionAmount: 20_000_000, listedTradingDays: 99, notional: 100_000, config: costConfig, ...extra });
}

describe("industry, bars, official window and schedule", () => {
  it("maps unambiguous names and keeps ambiguous ones", () => {
    expect(resolveIndustry("电气设备")).toMatchObject({ status: "l1", industry: "电力设备" });
    expect(resolveIndustry("半导体")).toMatchObject({ status: "l1", industry: "电子" });
    expect(resolveIndustry("银行/非银金融").status).toBe("ambiguous");
    for (const name of AMBIGUOUS_INDUSTRY_NAMES) expect(resolveIndustry(name).status).toBe("ambiguous");
    expect(resolveIndustry("  ").industry).toBe("未知");
  });

  it("drops a partial today and refuses to replace a complete bar", () => {
    const morning = shAt("2026-11-30", "09:31:00");
    const afterClose = shAt("2026-11-30", "15:10:00");
    expect(classifyDailyBar("2026-11-30", morning)).toBe("partial");
    expect(classifyDailyBar("2026-11-30", afterClose)).toBe("complete");
    const planned = planBarWrites([{ code: "600000.SH", date: "2026-11-30", open: 10, high: 10, low: 10, close: 10, volume: 1, complete: false }], morning);
    expect(planned.upserts).toHaveLength(0);
    expect(planned.droppedPartial).toBe(1);
    const complete = { date: "2026-11-27", complete: true };
    expect(mergeDailyBar(complete, { date: "2026-11-27", complete: false })).toEqual(complete);
  });

  it("keeps official status inside the final window for the active strategy only", () => {
    expect(isOfficialRun({ trigger: "auto", late: false, hms: "09:25:00", strategyId: "b0", activeStrategy: "b0" })).toBe(true);
    expect(isOfficialRun({ trigger: "auto", late: false, hms: "09:30:00", strategyId: "b0" })).toBe(false);
    expect(isOfficialRun({ trigger: "manual", late: false, hms: "09:26:00", strategyId: "b0" })).toBe(false);
    expect(isOfficialRun({ trigger: "auto", late: false, hms: "09:26:00", strategyId: "q1", activeStrategy: "b0" })).toBe(false);
    expect(dueJobs("09:25:05", false).map((job) => job.id)).not.toContain("captureFinal");
    expect(dueJobs("15:10:00", true).map((job) => job.id)).toEqual(expect.arrayContaining(["eodIngest", "settle"]));
    expect(dueJobs("13:00:00", true).map((job) => job.id)).not.toContain("eodIngest");
    expect(dueJobs("06:01:00", false).map((job) => job.id)).toEqual(["calendarSync"]);
  });

  it("keeps picked names in the research sample and backfills missing finance first", () => {
    const universe = selectResearchUniverse([["600000.SH", "000001.SZ"], ["600000.SH"]], ["300001.SZ"], 1);
    expect(universe.codes[0]).toBe("600000.SH");
    expect(universe.addedFromPicks).toEqual(["300001.SZ"]);
    expect(capResearchCodes([["600000.SH"]], 250)).toEqual(["600000.SH"]);
    expect(financeBackfillOrder(["600000.SH", "000001.SZ", "300001.SZ"], new Set(["600000.SH"]), 2)).toEqual(["000001.SZ", "300001.SZ"]);
  });

  it("keeps generated SQL runnable on MySQL and MariaDB", () => {
    const upgrade = readFileSync(new URL("../../db/migrations/0001_market_research.sql", import.meta.url), "utf8");
    const initial = readFileSync(new URL("../../db/migrations/0000_funny_viper.sql", import.meta.url), "utf8");
    expect(initial + upgrade).not.toContain("serial AUTO_INCREMENT");
    expect(upgrade).toContain("UPDATE `daily_bars` SET `complete` = 1");
  });

  it("dedupes an unchanged auction window", () => {
    expect(auctionWindow("09:26:00", "final")).toBe("final-official");
    expect(auctionWindow("09:30:01", "final")).toBe("final-late");
    const rows = [{ code: "600000.SH", price: 10.1, gap: 0.01, amount: 1000 }];
    expect(auctionSemanticHash(rows)).toBe(auctionSemanticHash([...rows].reverse()));
  });

  it("selects the official-window snapshot, never a fatter late capture", () => {
    expect(isOfficialFinalWindow("09:25:41")).toBe(true);
    expect(isOfficialFinalWindow("09:29:59")).toBe(true);
    expect(isOfficialFinalWindow("09:30:00")).toBe(false);
    expect(isOfficialFinalWindow("09:25:41", true)).toBe(false);
    expect(shouldStartPipelineAfterCapture({ stage: "final", late: true })).toBe(false);
    expect(shouldStartPipelineAfterCapture({ stage: "final", late: false })).toBe(true);
    expect(shouldStartPipelineAfterCapture({ stage: "live", late: false })).toBe(false);
    const officialThin = { capturedAt: 1, got: 5388, expected: 5927, late: false, traded: 4200 };
    const earlySparse = { capturedAt: 2, got: 5900, expected: 5927, late: false, traded: 80 };
    expect(isAmountSparse(earlySparse)).toBe(true);
    expect(isAmountSparse(officialThin)).toBe(false);
    expect(selectOfficialWindowCapture([officialThin, earlySparse])).toEqual(officialThin);
  });

  it("treats a legacy post-09:30 capture as late even when late=false, and rejects 09:30 quote time", () => {
    const hmsOf = (ts: number) => {
      const t = new Date(ts);
      const p = (n: number) => String(n).padStart(2, "0");
      // Use the provided epoch as already-Shanghai by formatting UTC components of a Shanghai-shifted instant
      return `${p(t.getUTCHours())}:${p(t.getUTCMinutes())}:${p(t.getUTCSeconds())}`;
    };
    const at = (hms: string, ms = 0) => Date.UTC(2026, 11, 1, ...hms.split(":").map(Number) as [number, number, number]) + ms;
    expect(hmsOf(at("11:29:55"))).toBe("11:29:55");
    expect(officialWindowVerdict({ capturedAt: at("11:29:55"), late: false, ms: 14_000 }, hmsOf).eligible).toBe(false);
    expect(officialWindowVerdict({ capturedAt: at("10:12:48"), late: false, ms: 20_000 }, hmsOf).eligible).toBe(false);
    expect(officialWindowVerdict({ capturedAt: at("09:39:40"), late: true, ms: 30_000 }, hmsOf).eligible).toBe(false);
    expect(officialWindowVerdict({ capturedAt: at("09:30:33"), late: false, quoteAt: at("09:30:33") }, hmsOf).eligible).toBe(false);
    expect(officialWindowVerdict({ capturedAt: at("09:30:33"), late: false, ms: 5 * 60_000, quoteAt: at("09:25:41") }, hmsOf).eligible).toBe(true);
    expect(officialWindowVerdict({ capturedAt: at("09:26:31"), late: false, quoteAt: at("09:25:41") }, hmsOf).eligible).toBe(true);
    expect(officialWindowVerdict({ capturedAt: at("09:25:41"), late: false }, hmsOf).eligible).toBe(true);
    expect(inferCaptureStartedAt(at("11:29:55"), 14_000)).toBe(at("11:29:55") - 14_000);
    expect(extractQuoteAt({ timestamp: at("09:25:41") })).toBe(at("09:25:41"));
    expect(extractQuoteAt(JSON.stringify({ _quoteAt: at("09:25:41") }))).toBe(at("09:25:41"));
  });

  it("flags a window tape that drifted from LIVE gaps or shares a late capture footprint", () => {
    const live = [{ code: "002930.SZ", gap: 0.1007 }, { code: "603960.SH", gap: 0.02 }, { code: "002579.SZ", gap: 0.01 }, { code: "301391.SZ", gap: 0.03 }, { code: "600000.SH", gap: 0.01 }, { code: "600001.SH", gap: 0.02 }, { code: "600002.SH", gap: 0.015 }, { code: "600003.SH", gap: 0.00 }, { code: "600004.SH", gap: 0.04 }, { code: "600005.SH", gap: -0.01 }];
    const drifted = live.map((r) => r.code === "002930.SZ" ? { ...r, gap: 0.0354 } : r.code === "603960.SH" ? { ...r, gap: -0.0999 } : r.code === "002579.SZ" ? { ...r, gap: -0.0935 } : r.code === "301391.SZ" ? { ...r, gap: -0.0795 } : r);
    const check = detectGapContamination(drifted, live);
    expect(check.contaminated).toBe(true);
    expect(check.diverged).toBeGreaterThanOrEqual(4);
    expect(detectGapContamination(live, live).contaminated).toBe(false);
    expect(sameFootprintAsLateCapture(5584, 5927, [{ got: 5584, expected: 5927, capturedAt: 2 }], 1)).toBe(true);
    expect(sameFootprintAsLateCapture(5584, 5927, [{ got: 4000, expected: 5927, capturedAt: 2 }], 1)).toBe(false);
    expect(sameFootprintAsLateCapture(150, 150, [{ got: 150, expected: 150, capturedAt: 2 }], 1)).toBe(false);
  });
});

describe("fills, settlement and quantile", () => {
  it("blocks limit-up, new listings, unaffordable lots and missing prices", () => {
    expect(fill("600000.SH", "浦发银行", 10, 11)).toMatchObject({ status: "unfilled", reason: "LIMIT_UP_OPEN" });
    expect(fill("600000.SH", "浦发银行", 10, 10.9).status).toBe("filled");
    expect(fill("300001.SZ", "创业板", 10, 11.2).status).toBe("filled");
    expect(fill("300001.SZ", "创业板", 10, 12)).toMatchObject({ reason: "LIMIT_UP_OPEN" });
    expect(fill("688001.SH", "科创", 10, 12)).toMatchObject({ reason: "LIMIT_UP_OPEN" });
    expect(fill("688001.SH", "科创", 10, 11.2).status).toBe("filled");
    expect(fill("830001.BJ", "北交", 10, 12, { config: { ...costConfig, excludeBSE: false } }).status).toBe("filled");
    expect(fill("830001.BJ", "北交", 10, 13, { config: { ...costConfig, excludeBSE: false } })).toMatchObject({ reason: "LIMIT_UP_OPEN" });
    expect(fill("600000.SH", "*ST测试", 10, 10.5)).toMatchObject({ reason: "ST_EXCLUDED" });
    expect(fill("900901.SH", "B股", 10, 10.2)).toMatchObject({ reason: "B_SHARE_EXCLUDED" });
    expect(fill("600000.SH", "新股", 10, 10.2, { listedTradingDays: 3 })).toMatchObject({ reason: "NEW_STOCK_EXCLUDED" });
    expect(fill("600000.SH", "缺价", null, 10)).toMatchObject({ reason: "NO_AUCTION_TRADE" });
    expect(fill("600000.SH", "高价", 100, 100, { notional: 5_000 })).toMatchObject({ reason: "LOT_UNAFFORDABLE" });
    expect(listedTradingDays(null, "2026-01-09", days)).toBe(999);
  });

  it("defers a limit-down lock and does not invent a return", () => {
    const locked: PriceBar = { date: "2026-01-06", open: 9, high: 9, low: 9, close: 9, preClose: 10, volume: 100, amount: 900, complete: true };
    expect(canSellAtClose(locked, "600000.SH", false).ok).toBe(false);
    const open = settlePosition({
      code: "600000.SH", isST: false, buyPx: 10, shares: 100, auctionAmount: 1_000_000, cost: DEFAULT_COST,
      tradingDaysAfter: ["2026-01-06"], bars: new Map([["2026-01-06", locked]]), asOfDate: "2026-01-06", sessionComplete: true,
    });
    expect(open.status).toBe("deferred");
    expect(open.netRet).toBeNull();
    const missing = settlePosition({
      code: "600000.SH", isST: false, buyPx: 10, shares: 100, auctionAmount: 1_000_000, cost: DEFAULT_COST,
      tradingDaysAfter: ["2026-01-06", "2026-01-07"], bars: new Map(), asOfDate: "2026-01-07", sessionComplete: true,
    });
    expect(missing.status).toBe("nodata");
    const flat = settlePosition({
      code: "600000.SH", isST: false, buyPx: 10, shares: 1000, auctionAmount: 5_000_000, cost: DEFAULT_COST,
      tradingDaysAfter: ["2026-01-06"],
      bars: new Map([["2026-01-06", { ...locked, high: 10.2, low: 9.8, close: 10, preClose: 10, amount: 5_000_000 }]]),
      asOfDate: "2026-01-06", sessionComplete: true,
    });
    expect(flat.status).toBe("settled");
    expect(flat.grossRet).toBe(0);
    expect(flat.netRet).toBeLessThan(0);
    expect(flat.sellRefFromBar).toBe(true);
    expect(flat.sellRefAmount).toBe(5_000_000);
    expect(summarizeSettlements([]).winRateNet).toBeNull();
  });

  it("keeps the top quantile and does not use a later close as the entry", () => {
    const rows = Array.from({ length: 10 }, (_, index) => ({ score: index }));
    expect(filterByScoreQuantile(rows, 0.8).kept.map((row) => row.score)).toEqual([8, 9]);
    expect(filterByScoreQuantile(rows, 0).removed).toBe(0);
    const bar = { date: "2026-01-06", open: 10, high: 12, low: 9, close: 11, preClose: 10, amount: 100, volume: 1 };
    expect(resolveEntry(null, bar)).toMatchObject({ price: 10, approximate: true });
    expect(resolveEntry({ price: 10.2, amount: 50, preClose: 10 }, bar)?.approximate).toBe(false);
  });
});

describe("tushare parsing, cache and secrets", () => {
  it("converts units and treats a missing announcement date as absent", () => {
    expect(fromDailyRow({ ts_code: "600000.SH", trade_date: "20260106", open: 10, high: 11, low: 9, close: 10.5, pre_close: 10, vol: 10, amount: 2 })).toMatchObject({ volume: 1000, amount: 2000 });
    expect(fromAuctionOpenRow({ ts_code: "600000.SH", trade_date: "20260106", close: 5, vol: 45400, amount: 227000 })).toMatchObject({ volume: 45400, amount: 227000, auctionHigh: null, auctionLow: null, auctionVwap: 5 });
    expect(fromAuctionOpenRow({ ts_code: "600000.SH", trade_date: "20260106", close: 5, vol: 45400, amount: 227000, high: 5.2, low: 4.9, vwap: 5.05 })).toMatchObject({ auctionHigh: 5.2, auctionLow: 4.9, auctionVwap: 5 });
    expect(fromFinanceRow({ ts_code: "600000.SH", end_date: "20250930", ann_date: "20251031", roe: 10 })).toMatchObject({ roe: 0.1 });
    expect(fromFinanceRow({ ts_code: "600000.SH", end_date: "20250930", roe: 10 })).toBeNull();
    expect(visibleFinance([{ report: "2025-09-30", annDate: "2025-10-31" }, { report: "2025-06-30", annDate: "2025-08-30" }], "2025-10-31")?.report).toBe("2025-06-30");
  });

  it("does not cache a permission failure and redacts the token", async () => {
    resetTushareThrottle();
    let calls = 0;
    const result = await tushareQuery({
      token: "secret-token-value", api: "stk_auction_o", params: { trade_date: "20250102" }, minIntervalMs: 0, retries: 2,
      fetchImpl: (async () => {
        calls += 1;
        return new Response(JSON.stringify({ code: 40203, msg: "没有接口访问权限 secret-token-value" }), { status: 200 });
      }) as typeof fetch,
    });
    expect(calls).toBe(1);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).not.toContain("secret-token-value");
    expect(classifyTushareFailure(0, "每分钟最多访问")).toBe("RATE");
    expect(redactSecret("token secret-token-value", "secret-token-value")).toBe("token <redacted>");
    const morning = shAt("2026-11-30", "10:00:00");
    expect(cacheTtlMs("daily", { trade_date: "20261130" }, morning)).toBeNull();
  });

  it("encrypts the two providers with different keys and masks the result", () => {
    const secret = "0123456789abcdef0123456789abcdef";
    const fuyao = encryptCredential(1, "fuyao", "fuyao-key-1234567890", secret);
    const tushare = encryptCredential(1, "tushare", "tushare-token-1234567890", secret);
    expect(fuyao.ciphertext).not.toBe(tushare.ciphertext);
    expect(decryptCredential(1, "fuyao", fuyao, secret)).toBe("fuyao-key-1234567890");
    expect(maskKey("fuyao-key-1234567890")).not.toContain("1234567890");
    expect(deriveKey(1, "fuyao", secret).equals(deriveKey(1, "tushare", secret))).toBe(false);
  });
});

describe("research metrics and promotion guardrails", () => {
  it("reports an empty win rate as null and includes the first day's turnover", () => {
    expect(sharpeRatio([0.01, -0.02, 0.03])).not.toBeNull();
    expect(annualizedReturn([{ date: "a", nav: 1.1 }, { date: "b", nav: 1.2 }])).not.toBeNull();
    expect(maxDrawdown([{ date: "a", nav: 1 }, { date: "b", nav: 0.8 }]).maxDD).toBeCloseTo(-0.2);
    expect(averageTurnover([[{ code: "600000.SH", weight: 0.5 }, { code: "000001.SZ", weight: 0.5 }]])).toBe(1);
  });

  it("does not promote a short or weaker sample", () => {
    const good = { avgNet: 0.02, maxDD: -0.1, trades: 30 };
    const base = { avgNet: 0.01, maxDD: -0.12, trades: 30 };
    expect(assessPromotion({ proposed: good, baseline: base, minTrades: 20, maxDrawdownLimit: -0.2, activeStrategy: "b0" }).ok).toBe(true);
    expect(assessPromotion({ proposed: { ...good, trades: 3 }, baseline: base, minTrades: 20, maxDrawdownLimit: -0.2, activeStrategy: "b0" }).ok).toBe(false);
    expect(assessPromotion({ proposed: { ...good, avgNet: 0 }, baseline: base, minTrades: 20, maxDrawdownLimit: -0.2, activeStrategy: "q1" }).ok).toBe(false);
    expect(assessPromotion({ proposed: { ...good, maxDD: -0.4 }, baseline: base, minTrades: 20, maxDrawdownLimit: -0.2, activeStrategy: "q1" }).ok).toBe(false);
    const dates = Array.from({ length: 20 }, (_, index) => `2026-01-${String(index + 1).padStart(2, "0")}`);
    const folds = walkForwardFolds(dates, 10, 4, 2);
    expect(folds[0]?.test[0]).toBe(dates[12]);
  });

  it("fits weights on the training window and still returns numbers when the sample is large enough", () => {
    const days: ResearchDay[] = Array.from({ length: 16 }, (_, day) => ({
      date: `2026-02-${String(day + 1).padStart(2, "0")}`,
      rows: Array.from({ length: 40 }, (_, name) => {
        const signal = name / 39;
        return { code: `600${String(name).padStart(3, "0")}.SH`, industry: ["银行", "电子", "医药生物", "计算机"][name % 4]!, factors: { gap: signal, turnover: (name * 3) % 7, amtToPrev: null, maSpread: null, ret20: null, amp20: null, distHigh: null }, fwdNet: signal / 50 };
      }),
    }));
    const result = runWalkForward(days, { topK: 8, minScoreQuantile: 0.8 }, { trainDays: 8, testDays: 3, embargoDays: 1 });
    expect("status" in result).toBe(false);
    if (!("status" in result)) expect(result.proposed.trades).toBeGreaterThan(0);
    const fitted = icWeights({ gap: Array.from({ length: 40 }, () => 0.2), turnover: Array.from({ length: 10 }, () => 0.01) }, { gap: 0.5, turnover: 0.5 });
    expect(fitted.dropped).toContain("turnover");
    expect(rankIC(new Map([["a", 1]]), new Map([["a", 1]]))).toBeNull();
    expect(edwinScore({ regime: "均衡", floatMcap: 1, amp20: 0, ret60: 0, finance: null })).toBeCloseTo(53.75, 5);
    expect(capResearchCodes([["a", "b"], ["a"]], 1)).toEqual(["a"]);
  });
});

describe("tushare opening-auction mapping and official window fill", () => {
  it("maps stk_auction units and pre-close gap, and only fills holes in the Fuyao tape", () => {
    const row = fromAuctionIntradayRow({ ts_code: "002930.SZ", trade_date: "20261201", vol: 3030800, price: 7.61, amount: 23064388, pre_close: 7.35, turnover_rate: 0.699279, volume_ratio: 54.6601, float_share: 43341.8 });
    expect(row).toMatchObject({ code: "002930.SZ", price: 7.61, volume: 3030800, amount: 23064388, preClose: 7.35 });
    expect(row!.gap).toBeCloseTo(0.035374, 5);
    expect(row!.turnover).toBeCloseTo(0.00699279, 8);
    expect(row!.floatMcap).toBeCloseTo(43341.8 * 10_000 * 7.61, 0);
    expect(row!.volRatio).toBeCloseTo(54.6601 * 2.4, 4);
    expect(row!.volRatio).toBeCloseTo(volumeRatioFromBars(3_030_800, 5_544_811.4)!, 3);
    expect(STK_AUCTION_HISTORY_START).toBe("2025-01-16");
    const base = [{ code: "600715.SH", name: "文投", gap: 0.0165, price: 3.08, volume: 0, amount: 0, volRatio: null, turnover: null, floatMcap: null, preClose: 3.03, capturedAt: 1, late: false }, { code: "002930.SZ", name: "宏川", gap: 0.0354, price: 7.61, volume: 100, amount: 1e7, volRatio: null, turnover: null, floatMcap: null, preClose: 7.35, capturedAt: 1, late: false }];
    const fill = [{ code: "600715.SH", name: "文投", gap: 0.0165, price: 3.08, volume: 17969900, amount: 55347292, volRatio: 2.3, turnover: 0.006, floatMcap: 1, preClose: 3.03, capturedAt: 2, late: false }];
    const merged = fillMissingAuctionRows(base, fill);
    expect(merged.filledAmount).toBe(1);
    expect(merged.rows.find((r) => r.code === "600715.SH")?.amount).toBe(55347292);
    expect(merged.rows.find((r) => r.code === "002930.SZ")?.amount).toBe(1e7);
  });

  it("overwrites a zero-amount Fuyao gap/price with the Tushare official print", () => {
    const base = [{ code: "600715.SH", name: "文投控股", gap: 0, price: 3.03, volume: 0, amount: 0, volRatio: null, turnover: null, floatMcap: null, preClose: 3.03, capturedAt: 1, late: false }];
    const fill = [{ code: "600715.SH", name: "文投控股", gap: 3.08 / 3.03 - 1, price: 3.08, volume: 17_969_900, amount: 55_347_292, volRatio: 2.3149, turnover: 0.00627797, floatMcap: 8.8e9, preClose: 3.03, capturedAt: 2, late: false }];
    const merged = fillMissingAuctionRows(base, fill);
    const row = merged.rows.find((r) => r.code === "600715.SH")!;
    expect(merged.filledAmount).toBe(1);
    expect(row.amount).toBe(55_347_292);
    expect(row.price).toBe(3.08);
    expect(row.gap).toBeCloseTo(3.08 / 3.03 - 1, 6);
  });

  it("only uses stk_auction for the official run inside 09:25:30–09:28:30", () => {
    expect(canPullLiveStkAuction("09:25:29")).toBe(false);
    expect(canPullLiveStkAuction("09:25:30")).toBe(true);
    expect(canUseStkAuctionForOfficial("09:28:29")).toBe(true);
    expect(canUseStkAuctionForOfficial("09:28:30")).toBe(false);
    expect(canUseStkAuctionForOfficial("11:29:00")).toBe(false);
  });
});

describe("prefer a complete Tushare tape over a Fuyao window", () => {
  it("uses Tushare once its own coverage is at least 98%, even if Fuyao also cleared 98%", () => {
    expect(preferCompleteAuctionTape({ got: 5900, expected: 5927 }, { got: 6110, expected: 6110 })).toBe(true);
  });
  it("prefers Tushare when Fuyao is 94.2% and Tushare is complete", () => {
    expect(preferCompleteAuctionTape({ got: 5584, expected: 5927 }, { got: 6110, expected: 6110 })).toBe(true);
  });
  it("does not switch when Tushare is thinner or missing", () => {
    expect(preferCompleteAuctionTape({ got: 5584, expected: 5927 }, { got: 100, expected: 6110 })).toBe(false);
    expect(preferCompleteAuctionTape({ got: 5584, expected: 5927 }, null)).toBe(false);
  });
});
