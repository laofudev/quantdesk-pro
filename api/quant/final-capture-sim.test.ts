import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq, inArray, sql } from "drizzle-orm";
import { auctionCaptures, auctionSnapshots, jobLogs, picks, runs, securities, tradingDays, users } from "@db/schema";
import { insertAuctionSnapshotsAppendOnly } from "./auction-persist";
import { tushareHistCapturedAt, writeTushareAuctionSnapshot } from "./auction-tushare";
import { saveCredential } from "./credentials";
import { resetFuyaoThrottle } from "./fuyao";
import { claimJob } from "./jobs";
import { captureAuction, shadowRun } from "./services";
import { shAt, shHMS } from "./time";
import { getDb } from "../queries/connection";

const enabled = process.env.DAY_SIM === "1" && !!process.env.DATABASE_URL;
const suite = enabled ? describe : describe.skip;
const DATE = "2026-11-25";
// 150 codes → 2 chunks. Shanghai-style rows: amount 0, no volume, turnover + mcap present, vol ratio 0 (as on 2026-12-01).
const CODES = Array.from({ length: 150 }, (_, i) => `${String(603000 + i)}.SH`);
const row = (code: string, i: number) => ({ thscode: code, name: `测试${i}`, auction_price: 10 + (i % 7), auction_pct: 1 + (i % 5) * 0.5, auction_amount: 0.0, auction_turnover_pct: 0.6 + (i % 3) * 0.1, auction_volume_ratio: 0.0, pre_close_price: (10 + (i % 7)) / (1 + (1 + (i % 5) * 0.5) / 100), open_price: 10 + (i % 7), float_market_cap: 3e9 });

suite("final capture: retry missing chunks, then decide once on the complete snapshot", () => {
  const now = vi.spyOn(Date, "now");
  let userId = 0; let chunkTwoFailures = 0; let unsettledAnswers = 0;
  beforeAll(async () => {
    process.env.CREDENTIAL_SECRET ||= "day-sim-secret-day-sim-secret-32";
    resetFuyaoThrottle();
    vi.stubGlobal("fetch", async (input: string | URL) => {
      const url = new URL(String(input));
      const codes = (url.searchParams.get("thscodes") ?? "").split(",");
      if (unsettledAnswers > 0) { unsettledAnswers--; return json({ code: 0, data: { auction_phase: "matching", data_status: "final", item: codes.map((c, i) => ({ ...row(c, i), auction_turnover_pct: 0 })) } }); }
      if (codes[0] === CODES[100] && chunkTwoFailures > 0) { chunkTwoFailures--; return new Response("", { status: 429 }); }
      return json({ code: 0, data: { auction_phase: "matched", data_status: "final", item: codes.map((c) => row(c, CODES.indexOf(c))) } });
    });
    const db = getDb();
    const [stale] = await db.select().from(users).where(eq(users.username, "finalsim")).limit(1);
    if (stale) { const ids = (await db.select({ id: runs.runId }).from(runs).where(eq(runs.userId, stale.id))).map((r) => r.id); if (ids.length) await db.delete(picks).where(inArray(picks.runId, ids)); await db.delete(runs).where(eq(runs.userId, stale.id)); await db.delete(users).where(eq(users.id, stale.id)); }
    await db.delete(auctionSnapshots).where(eq(auctionSnapshots.date, DATE));
    await db.delete(auctionCaptures).where(eq(auctionCaptures.date, DATE));
    await db.delete(jobLogs).where(eq(jobLogs.date, DATE));
    await db.delete(securities);
    await db.insert(securities).values(CODES.map((code, i) => ({ code, name: `测试${i}`, exchange: "SH", board: "MAIN", industry: `行业${i % 6}`, listDate: "2010-01-01", updatedAt: Date.now() })));
    await db.insert(tradingDays).values([{ date: DATE }]).onDuplicateKeyUpdate({ set: { date: sql`${tradingDays.date}` } });
    await db.insert(users).values({ unionId: "final-sim", username: "finalsim", name: "模拟", role: "admin", passwordHash: "x" });
    const [user] = await db.select().from(users).where(eq(users.username, "finalsim")).limit(1);
    userId = user!.id;
    await saveCredential(userId, "fuyao-final-sim-key", true, "fuyao");
  });
  afterAll(async () => { now.mockRestore(); vi.unstubAllGlobals(); resetFuyaoThrottle(); await getDb().delete(securities).where(inArray(securities.code, CODES)); });

  it("waits out an unsettled answer and a rate-limited chunk, stores one complete capture, makes one official run with picks", async () => {
    now.mockReturnValue(shAt(DATE, "09:25:06"));
    unsettledAnswers = 1; chunkTwoFailures = 3; // 3 × 429 exhausts fyGet's own retries, so round 1 ends with chunk 2 missing
    expect(await claimJob("captureFinal", DATE, "09:25:05", 5 * 60_000)).toBe(true);
    const result = await captureAuction(userId, "final", "auto", "09:25:05");
    expect(result.got).toBe(150);
    expect(result.status).toBe("ok");
    expect(result.coverage).toBe(1);
    const caps = await getDb().select().from(auctionCaptures).where(eq(auctionCaptures.date, DATE));
    expect(caps).toHaveLength(1);
    const stored = await getDb().select().from(auctionSnapshots).where(and(eq(auctionSnapshots.date, DATE), eq(auctionSnapshots.code, CODES[0]!)));
    expect(stored[0]!.amount).toBeGreaterThan(1e7);
    expect(stored[0]!.volRatio).toBeNull();
    const official = (await getDb().select().from(runs).where(eq(runs.userId, userId))).filter((r) => r.official && r.strategyId === "b0");
    expect(official).toHaveLength(1);
    const diag = JSON.parse(official[0]!.diagnostics) as { funnel: { step: string; remain: number }[]; snapshot: { got: number } };
    expect(diag.snapshot.got).toBe(150);
    expect(diag.funnel.find((f) => f.step === "硬过滤")!.remain).toBeGreaterThan(0);
    expect((await getDb().select().from(picks).where(eq(picks.runId, official[0]!.runId))).length).toBeGreaterThan(0);
  }, 60_000);

  it("a partial status is final for the slot: the scheduler does not re-claim it", async () => {
    await getDb().update(jobLogs).set({ status: "partial" }).where(and(eq(jobLogs.job, "captureFinal"), eq(jobLogs.date, DATE)));
    now.mockReturnValue(shAt(DATE, "09:26:30"));
    expect(await claimJob("captureFinal", DATE, "09:25:05", 5 * 60_000)).toBe(false);
  });

  it("shadow run re-derives from the stored snapshot without touching the official run", async () => {
    // make the stored columns look like the old parser wrote them (amount 0, vol ratio 0); raw_json still has the vendor row
    await getDb().update(auctionSnapshots).set({ amount: 0, volRatio: 0 }).where(eq(auctionSnapshots.date, DATE));
    now.mockReturnValue(shAt(DATE, "10:00:00"));
    const shadow = await shadowRun(userId, DATE, "b0");
    expect(shadow.got).toBe(150);
    expect(shadow.picks.length).toBeGreaterThan(0);
    expect(shadow.degrade).toContain("SHADOW_RUN");
    const all = await getDb().select().from(runs).where(eq(runs.userId, userId));
    expect(all.filter((r) => r.official && r.strategyId === "b0")).toHaveLength(1);
    expect(all.find((r) => r.runId === shadow.runId)!.kind).toBe("shadow");
  });

  it("late manual FINAL is diagnostic only; shadow keeps the official-window snapshot and does not insert twice", async () => {
    const before = await getDb().select().from(runs).where(eq(runs.userId, userId));
    const officialAt = before.find((r) => r.official && r.strategyId === "b0")!.asOf;
    const lateAt = shAt(DATE, "11:29:55");
    now.mockReturnValue(lateAt);
    const result = await captureAuction(userId, "final", "manual");
    expect(result.late).toBe(true);
    expect(result.runIds).toEqual([]);
    const caps = await getDb().select().from(auctionCaptures).where(eq(auctionCaptures.date, DATE));
    expect(caps.some((c) => c.capturedAt === result.capturedAt && c.late)).toBe(true);
    expect((await getDb().select().from(runs).where(eq(runs.userId, userId))).length).toBe(before.length);

    const shadow = await shadowRun(userId, DATE, "b0");
    expect(shadow.capturedAt).toBe(officialAt);
    expect(shHMS(shadow.capturedAt) < "09:30:00").toBe(true);
    expect(shadow.capturedAt).not.toBe(lateAt);
    const again = await shadowRun(userId, DATE, "b0");
    expect(again.runId).toBe(shadow.runId);
    expect(again.reused).toBe(true);
    const shadows = (await getDb().select().from(runs).where(eq(runs.userId, userId))).filter((r) => r.kind === "shadow" && r.strategyId === "b0");
    expect(shadows.every((r) => shHMS(r.asOf) < "09:30:00")).toBe(true);
    expect(shadows.some((r) => r.runId === shadow.runId)).toBe(true);
  }, 60_000);

  it("ignores a legacy 11:29 capture with late=false and does not reuse an older-code shadow", async () => {
    const db = getDb();
    const official = (await db.select().from(runs).where(eq(runs.userId, userId))).find((r) => r.official && r.strategyId === "b0")!;
    const officialShadow = (await db.select().from(runs).where(eq(runs.userId, userId))).find((r) => r.kind === "shadow" && r.asOf === official.asOf)!;
    const legacyAt = shAt(DATE, "11:29:41");
    const officialRows = await db.select().from(auctionSnapshots).where(and(eq(auctionSnapshots.date, DATE), eq(auctionSnapshots.stage, "final"), eq(auctionSnapshots.capturedAt, official.asOf)));
    expect(officialRows.length).toBe(150);
    await db.insert(auctionSnapshots).values(officialRows.map((r) => ({
      date: r.date, stage: r.stage, capturedAt: legacyAt, code: r.code, name: r.name,
      gap: r.gap, price: r.price, volume: r.volume, amount: (r.amount ?? 0) + 1e9,
      volRatio: r.volRatio, turnover: r.turnover, floatMcap: r.floatMcap, preClose: r.preClose,
      late: false, src: r.src, rawJson: JSON.stringify({ thscode: r.code, timestamp: shAt(DATE, "09:30:33") }),
    })));
    await db.insert(auctionCaptures).values({ date: DATE, stage: "final", capturedAt: legacyAt, expected: 150, got: 150, nonNullGap: 150, status: "ok", late: false, ms: 14_000 });
    await db.insert(runs).values({
      runId: "legacy-shadow-1129", userId, kind: "shadow", date: DATE, asOf: legacyAt,
      startedAt: legacyAt, finishedAt: legacyAt, status: "done", official: false, officialKey: null,
      late: true, strategyId: "b0", strategyVersion: officialShadow.strategyVersion, configHash: officialShadow.configHash,
      exposure: officialShadow.exposure, diagnostics: JSON.stringify({ shadow: true, funnel: [], degrade: [] }),
    });
    now.mockReturnValue(shAt(DATE, "13:07:00"));
    const shadow = await shadowRun(userId, DATE, "b0");
    expect(shadow.capturedAt).toBe(official.asOf);
    expect(shadow.runId).not.toBe("legacy-shadow-1129");
    expect(shadow.runId).not.toBe(officialShadow.runId);
    expect(shadow.reused).toBe(false);
    expect(shadow.snapshotHms).toBe(shHMS(official.asOf));
    expect(shadow.snapshotHms < "09:30:00").toBe(true);
    expect(shadow.degrade).toContain("SHADOW_RUN");
    const again = await shadowRun(userId, DATE, "b0");
    expect(again.runId).toBe(shadow.runId);
    expect(again.reused).toBe(true);
  }, 60_000);
});

function json(body: unknown) { return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }); }


const DATE2 = "2026-11-26";
const CONTAM_CODES = Array.from({ length: 20 }, (_, i) => `${String(600000 + i)}.SH`);

suite("final snapshots stay immutable and contaminated official-window tapes are refused", () => {
  let userId = 0;
  beforeAll(async () => {
    process.env.CREDENTIAL_SECRET ||= "day-sim-secret-day-sim-secret-32";
    const db = getDb();
    const [stale] = await db.select().from(users).where(eq(users.username, "finalsim2")).limit(1);
    if (stale) { const ids = (await db.select({ id: runs.runId }).from(runs).where(eq(runs.userId, stale.id))).map((r) => r.id); if (ids.length) await db.delete(picks).where(inArray(picks.runId, ids)); await db.delete(runs).where(eq(runs.userId, stale.id)); await db.delete(users).where(eq(users.id, stale.id)); }
    await db.delete(auctionSnapshots).where(eq(auctionSnapshots.date, DATE2));
    await db.delete(auctionCaptures).where(eq(auctionCaptures.date, DATE2));
    await db.insert(securities).values(CONTAM_CODES.map((code, i) => ({ code, name: `污染${i}`, exchange: "SH", board: "MAIN", industry: `行业${i % 4}`, listDate: "2010-01-01", updatedAt: Date.now() }))).onDuplicateKeyUpdate({ set: { name: sql`VALUES(name)` } });
    await db.insert(tradingDays).values([{ date: DATE2 }]).onDuplicateKeyUpdate({ set: { date: sql`${tradingDays.date}` } });
    await db.insert(users).values({ unionId: "final-sim-2", username: "finalsim2", name: "模拟2", role: "admin", passwordHash: "x" });
    const [user] = await db.select().from(users).where(eq(users.username, "finalsim2")).limit(1);
    userId = user!.id;
  });
  afterAll(async () => { await getDb().delete(securities).where(inArray(securities.code, CONTAM_CODES)); });

  it("does not overwrite an earlier snapshot row when a later write hits the same key", async () => {
    const capturedAt = shAt(DATE2, "09:26:10");
    const db = getDb();
    await db.insert(auctionSnapshots).values({ date: DATE2, stage: "final", capturedAt, code: CONTAM_CODES[0]!, name: "宏川", gap: 0.1007, price: 11, volume: 1000, amount: 1e8, late: false, src: "fuyao" });
    await insertAuctionSnapshotsAppendOnly([{ date: DATE2, stage: "final", capturedAt, code: CONTAM_CODES[0]!, name: "宏川", gap: 0.0354, price: 10.3, volume: 9000, amount: 9e8, late: false, src: "tushare" }]);
    const [row] = await db.select().from(auctionSnapshots).where(and(eq(auctionSnapshots.date, DATE2), eq(auctionSnapshots.stage, "final"), eq(auctionSnapshots.capturedAt, capturedAt), eq(auctionSnapshots.code, CONTAM_CODES[0]!))).limit(1);
    expect(row?.gap).toBeCloseTo(0.1007, 4);
    expect(row?.price).toBe(11);
    expect(row?.src).toBe("fuyao");
  });

  it("does not refuse a window snapshot solely because gaps differ from LIVE 09:25", async () => {
    const db = getDb();
    const liveAt = shAt(DATE2, "09:25:25");
    const windowAt = shAt(DATE2, "09:26:31");
    const lateAt = shAt(DATE2, "11:29:55");
    const liveGap = (i: number) => 0.01 + i * 0.004;
    const lateGap = (i: number) => (i < 8 ? -0.08 + i * 0.01 : liveGap(i));
    await db.insert(auctionSnapshots).values(CONTAM_CODES.map((code, i) => ({ date: DATE2, stage: "live" as const, capturedAt: liveAt, code, name: `污染${i}`, gap: liveGap(i), price: 10, volume: 100, amount: 1e7, late: false, src: "fuyao" as const })));
    await db.insert(auctionCaptures).values({ date: DATE2, stage: "live", capturedAt: liveAt, expected: 20, got: 20, nonNullGap: 20, status: "ok", late: false, ms: 8_000 });
    await db.insert(auctionSnapshots).values(CONTAM_CODES.map((code, i) => ({ date: DATE2, stage: "final" as const, capturedAt: windowAt, code, name: `污染${i}`, gap: lateGap(i), price: 10, volume: 100, amount: 1e7, late: false, src: "fuyao" as const, rawJson: JSON.stringify({ thscode: code, timestamp: shAt(DATE2, "09:25:41") }) })));
    await db.insert(auctionCaptures).values({ date: DATE2, stage: "final", capturedAt: windowAt, expected: 22, got: 20, nonNullGap: 20, status: "ok", late: false, ms: 41_000 });
    await db.insert(auctionCaptures).values({ date: DATE2, stage: "final", capturedAt: lateAt, expected: 22, got: 20, nonNullGap: 20, status: "ok", late: true, ms: 14_000 });
    const shadow = await shadowRun(userId, DATE2, "b0");
    // LIVE 指示价可以和最终成交不一致；只凭与 LIVE 的涨幅差不再拒绝选股。
    expect(shadow.contaminated).toBe(false);
    expect(shadow.source).toBe("fuyao");
    expect(shadow.degrade).toContain("SHADOW_RUN");
    expect(shadow.degrade).not.toContain("AUCTION_CONTAMINATED");
  });

  it("serializes two concurrent shadow clicks into a single new run", async () => {
    const [a, b] = await Promise.all([shadowRun(userId, DATE2, "b0"), shadowRun(userId, DATE2, "b0")]);
    expect(new Set([a.runId, b.runId]).size).toBe(1);
    expect(a.reused || b.reused).toBe(true);
  });

  it("shadow prefers a Tushare historical auction when the Fuyao window tape has late quotes", async () => {
    const histAt = tushareHistCapturedAt(DATE2);
    const rows = CONTAM_CODES.map((code, i) => ({
      code, date: DATE2, price: 10 + i * 0.01, volume: 1000, amount: 1e7,
      preClose: 10, gap: (10 + i * 0.01) / 10 - 1, turnover: 0.01, volRatio: 1, floatMcap: 1e9, auctionHigh: null, auctionLow: null, auctionVwap: null,
      raw: { ts_code: code, trade_date: "20261126", close: 10 + i * 0.01 }, api: "stk_auction_o" as const,
    }));
    await writeTushareAuctionSnapshot({ date: DATE2, rows, api: "stk_auction_o", capturedAt: histAt, late: false, expected: 22 });
    // Drop the 1-row 09:26:10 immutability snapshot so it is not preferred as a "clean" Fuyao window.
    const otherAt = shAt(DATE2, "09:26:10");
    await getDb().delete(auctionSnapshots).where(and(eq(auctionSnapshots.date, DATE2), eq(auctionSnapshots.stage, "final"), eq(auctionSnapshots.capturedAt, otherAt)));
    await getDb().delete(auctionCaptures).where(and(eq(auctionCaptures.date, DATE2), eq(auctionCaptures.stage, "final"), eq(auctionCaptures.capturedAt, otherAt)));
    // mark the fuyao window tape as late-quoted so the resolver skips it
    const windowAt = shAt(DATE2, "09:26:31");
    const db = getDb();
    const existing = await db.select().from(auctionSnapshots).where(and(eq(auctionSnapshots.date, DATE2), eq(auctionSnapshots.stage, "final"), eq(auctionSnapshots.capturedAt, windowAt)));
    for (const row of existing) {
      await db.delete(auctionSnapshots).where(and(eq(auctionSnapshots.date, DATE2), eq(auctionSnapshots.stage, "final"), eq(auctionSnapshots.capturedAt, windowAt), eq(auctionSnapshots.code, row.code)));
    }
    await insertAuctionSnapshotsAppendOnly(existing.map((r) => ({
      ...r,
      rawJson: JSON.stringify({ thscode: r.code, timestamp: shAt(DATE2, "09:30:33") }),
    })));
    const shadow = await shadowRun(userId, DATE2, "b0");
    expect(shadow.source).toBe("tushare");
    expect(shadow.contaminated).toBe(false);
    expect(shadow.capturedAt).toBe(histAt);
    expect(shadow.picks.length).toBeGreaterThanOrEqual(0);
    expect(shadow.degrade).toContain("SHADOW_RUN");
    expect(shadow.sourceLabel).toMatch(/Tushare/);
  });
});
