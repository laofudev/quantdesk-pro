import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { auctionCaptures, auctionSnapshots, dailyBars, iterationLogs, jobLogs, picks, providerCache, runs, securities, settlements, tradingDays, users } from "@db/schema";
import { planBarWrites } from "./bars";
import { saveCredential } from "./credentials";
import { claimJob, confirmOpens, runEodIngest, runIteration, runTushareSync, settleOpenPositions } from "./jobs";
import { dueJobs } from "./schedule";
import { captureAuction } from "./services";
import { createStore } from "./store";
import { shAt } from "./time";
import { getDb } from "../queries/connection";

const enabled = process.env.DAY_SIM === "1" && !!process.env.DATABASE_URL;
const suite = enabled ? describe : describe.skip;

suite("mocked trading day", () => {
  const now = vi.spyOn(Date, "now");
  const auctionCalls: number[] = [];
  const dailyCalls: number[] = [];
  let userId = 0;

  beforeAll(async () => {
    process.env.CREDENTIAL_SECRET ||= "day-sim-secret-day-sim-secret-32";
    process.env.TUSHARE_MIN_INTERVAL_MS = "0";
    now.mockReturnValue(shAt("2026-11-30", "09:25:10"));
    vi.stubGlobal("fetch", async (input: string | URL, init?: { body?: unknown }) => {
      const url = String(input);
      if (url.includes("/auction/snapshot")) {
        auctionCalls.push(1);
        if (auctionCalls.length === 1) return new Response("", { status: 429 });
        return json({
          code: 0,
          data: { items: [{
            thscode: "600000.SH", name: "浦发银行", auction_price: 10.2, auction_pct: 2,
            auction_amount: 20_000_000, auction_volume: 100000, auction_volume_ratio: 3,
            auction_turnover_pct: 1.2, float_market_cap: 1e11, pre_close_price: 10,
          }] },
        });
      }
      if (url.includes("/prices/historical")) {
        return json({
          code: 0,
          data: { items: [{
            date_ms: shAt("2026-11-30", "15:00:00"), open_price: 10.2, high_price: 10.8,
            low_price: 10.1, close_price: 10.6, prev_price: 10, volume: 1_000_000, turnover: 10_000_000,
          }] },
        });
      }
      if (url.includes("api.tushare.pro")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { api_name?: string };
        if (body.api_name === "daily") {
          dailyCalls.push(1);
          if (dailyCalls.length === 1) return json({ code: -2001, msg: "每分钟访问过于频繁" });
        }
        return json({ code: 0, data: tusharePayload(body.api_name ?? "") });
      }
      return json({ code: 404, message: "unmocked" });
    });
    const db = getDb();
    await db.delete(providerCache);
    await db.delete(jobLogs);
    const [stale] = await db.select().from(users).where(eq(users.username, "daysim")).limit(1);
    if (stale) {
      await db.delete(picks).where(eq(picks.runId, "prior-run"));
      await db.delete(auctionSnapshots).where(eq(auctionSnapshots.date, "2026-11-30"));
      await db.delete(auctionCaptures).where(eq(auctionCaptures.date, "2026-11-30"));
      await db.delete(settlements).where(eq(settlements.userId, stale.id));
      await db.delete(runs).where(eq(runs.userId, stale.id));
      await db.delete(iterationLogs).where(eq(iterationLogs.userId, stale.id));
      await db.delete(users).where(eq(users.id, stale.id));
    }
    await db.insert(users).values({ unionId: "day-sim", username: "daysim", name: "模拟", role: "admin", passwordHash: "x" });
    const [user] = await db.select().from(users).where(eq(users.username, "daysim")).limit(1);
    userId = user!.id;
    await db.insert(securities).values({ code: "600000.SH", name: "浦发银行", exchange: "SH", board: "MAIN", industry: "银行", listDate: "1999-11-10", updatedAt: Date.now() }).onDuplicateKeyUpdate({ set: { name: "浦发银行", listDate: "1999-11-10", updatedAt: Date.now() } });
    await db.delete(tradingDays);
    await db.insert(tradingDays).values(["2026-11-24", "2026-11-25", "2026-11-26", "2026-11-27", "2026-11-28", "2026-11-30"].map((date) => ({ date }))).onDuplicateKeyUpdate({ set: { date: sql`${tradingDays.date}` } });
    await db.insert(dailyBars).values({ code: "600000.SH", date: "2026-11-28", open: 10, high: 10.5, low: 9.8, close: 10.4, preClose: 10, volume: 1_000_000, amount: 10_000_000, adjust: "raw", complete: true, src: "fuyao" }).onDuplicateKeyUpdate({ set: { complete: true, close: 10.4 } });
    await saveCredential(userId, "fuyao-day-sim-key", true, "fuyao");
    await db.insert(runs).values({
      runId: "prior-run", userId, date: "2026-11-27", asOf: shAt("2026-11-27", "09:26:00"),
      startedAt: shAt("2026-11-27", "09:26:00"), finishedAt: shAt("2026-11-27", "09:26:00"),
      status: "done", official: true, officialKey: `${userId}:2026-11-27:b0`, late: false,
      strategyId: "b0", strategyVersion: "1.0.0", configHash: "prior", exposure: 1, diagnostics: "{}",
    });
    await db.insert(picks).values({ runId: "prior-run", rank: 1, code: "600000.SH", score: 1, weight: 1, explain: "{}" });
    await db.insert(settlements).values([
      { runId: "prior-run", code: "600000.SH", userId, tradeDate: "2026-11-27", status: "filled", buyPx: 10, shares: 1000, notional: 10000, delayedDays: 0, updatedAt: Date.now(), detail: "{}" },
      { runId: "prior-run", code: "000001.SZ", userId, tradeDate: "2026-11-27", status: "filled", buyPx: 10, shares: 100, notional: 1000, delayedDays: 0, updatedAt: Date.now(), detail: "{}" },
    ]);
  });

  afterAll(() => {
    now.mockRestore();
    vi.unstubAllGlobals();
  });

  it("captures once, confirms the open, ingests the close, and settles T+1 without look-ahead", async () => {
    now.mockReturnValue(shAt("2026-11-30", "09:25:10"));
    expect(await claimJob("captureFinal", "2026-11-30", "09:25:05", 60_000)).toBe(true);
    expect(await claimJob("captureFinal", "2026-11-30", "09:25:05", 60_000)).toBe(false);
    const first = await captureAuction(userId, "final", "auto", "09:25:05");
    expect(first.skipped).toBe(false);
    expect(auctionCalls.length).toBeGreaterThan(1);
    const again = await captureAuction(userId, "final", "auto", "09:25:05");
    expect(again.skipped).toBe(true);
    const official = await getDb().select().from(runs).where(eq(runs.userId, userId));
    expect(official.filter((row) => row.date === "2026-11-30" && row.official && row.strategyId === "b0")).toHaveLength(1);

    now.mockReturnValue(shAt("2026-11-30", "09:31:10"));
    const opened = await confirmOpens(userId);
    expect(opened.filled).toBeGreaterThan(0);
    const openedAgain = await confirmOpens(userId);
    expect(openedAgain.filled).toBe(0);

    now.mockReturnValue(shAt("2026-11-30", "13:00:00"));
    expect(dueJobs("13:00:00", true).map((job) => job.id)).not.toContain("eodIngest");
    expect(planBarWrites([{ code: "600000.SH", date: "2026-11-30", open: 10, high: 11, low: 9, close: 10, volume: 1, complete: true }], Date.now()).upserts).toHaveLength(0);

    now.mockReturnValue(shAt("2026-11-30", "15:10:00"));
    await runEodIngest(userId);
    const bars = await getDb().select().from(dailyBars).where(eq(dailyBars.code, "600000.SH"));
    const todayBar = bars.find((row) => row.date === "2026-11-30");
    expect(todayBar?.complete).toBe(true);
    const visible = await createStore().bars("600000.SH", { endExclusive: "2026-11-30", n: 10 });
    expect(visible.map((row) => row.date)).not.toContain("2026-11-30");

    const settled = await settleOpenPositions(userId);
    expect(settled.settled).toBe(1);
    const rows = await getDb().select().from(settlements).where(eq(settlements.userId, userId));
    const prior = rows.find((row) => row.runId === "prior-run" && row.code === "600000.SH");
    const missing = rows.find((row) => row.code === "000001.SZ");
    const sameDay = rows.find((row) => row.tradeDate === "2026-11-30" && row.code === "600000.SH");
    expect(prior?.status).toBe("settled");
    expect(prior?.netRet).not.toBeNull();
    expect(prior?.sellDate).toBe("2026-11-28");
    expect(missing?.status).toBe("nodata");
    expect(missing?.netRet).toBeNull();
    expect(sameDay?.status).toBe("filled");
    const againSettle = await settleOpenPositions(userId);
    const [priorAgain] = (await getDb().select().from(settlements).where(eq(settlements.userId, userId))).filter((row) => row.runId === "prior-run" && row.code === "600000.SH");
    expect(againSettle.settled).toBe(0);
    expect(priorAgain?.netRet).toBe(prior?.netRet);

    now.mockReturnValue(shAt("2026-11-30", "20:30:10"));
    await saveCredential(userId, "tushare-day-sim-token", true, "tushare");
    await runTushareSync(userId);
    await runTushareSync(userId);
    await runIteration(userId);
    const logs = await getDb().select().from(iterationLogs).where(eq(iterationLogs.userId, userId));
    expect(logs.length).toBeGreaterThan(0);
    expect(dailyCalls.length).toBeGreaterThan(1);

    now.mockReturnValue(shAt("2026-12-01", "09:25:10"));
    await expect(captureAuction(userId, "final", "auto", "09:25:05")).rejects.toThrow(/非交易日/);
    expect(dueJobs("09:25:10", false).some((job) => job.id === "captureFinal")).toBe(false);
  }, 60_000);
});

function json(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

function tusharePayload(api: string) {
  if (api === "stock_basic") return { fields: ["ts_code", "name", "industry", "list_date", "delist_date", "list_status"], items: [["600000.SH", "浦发银行", "银行", "19991110", null, "L"]] };
  if (api === "trade_cal") return { fields: ["cal_date", "is_open"], items: [["20261127", "1"], ["20261130", "1"], ["20261201", "0"]] };
  if (api === "daily") return { fields: ["ts_code", "trade_date", "open", "high", "low", "close", "pre_close", "vol", "amount"], items: [["600000.SH", "20261130", 10.2, 10.8, 10.1, 10.6, 10, 10000, 10000]] };
  if (api === "stk_auction_o") return { fields: ["ts_code", "trade_date", "close", "open", "high", "low", "vol", "amount", "vwap"], items: [["600000.SH", "20261130", 10.2, 10.2, 10.2, 10.2, 100000, 1_020_000, 10.2]] };
  if (api === "fina_indicator") return { fields: ["ts_code", "ann_date", "end_date", "roe", "netprofit_yoy", "or_yoy", "netprofit_margin", "debt_to_assets"], items: [["600000.SH", "20261101", "20260930", 10, 5, 4, 20, 40]] };
  return { fields: [], items: [] };
}
