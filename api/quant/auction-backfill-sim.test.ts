import { existsSync, readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { auctionCaptures, auctionSnapshots } from "@db/schema";
import { MYSQL_SIGNED_INT_MAX } from "./auction-persist";
import { fetchTushareOpeningAuction, tushareHistCapturedAt, writeTushareAuctionSnapshot } from "./auction-tushare";
import type { TushareCache } from "./tushare";
import { getDb } from "../queries/connection";

const enabled = process.env.DAY_SIM === "1" && !!process.env.DATABASE_URL;
const suite = enabled ? describe : describe.skip;
const DATE = "2026-05-25";
const SECRET_FILE = "/workspace/secrets/quantdesk.env";

function loadTushareToken(): string | null {
  if (!existsSync(SECRET_FILE)) return null;
  const text = readFileSync(SECRET_FILE, "utf8");
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqAt = trimmed.indexOf("=");
    if (eqAt < 0) continue;
    const key = trimmed.slice(0, eqAt).trim();
    if (key !== "TUSHARE_TOKEN") continue;
    let value = trimmed.slice(eqAt + 1).trim();
    if ((value.startsWith("\"") && value.endsWith("\"")) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    return value || null;
  }
  return null;
}

function memoryCache(): TushareCache {
  const map = new Map<string, { payload: string; expiresAt: number }>();
  return {
    async get(key) { return map.get(key) ?? null; },
    async set(key, payload, expiresAt) { map.set(key, { payload, expiresAt }); },
  };
}

suite("historical Tushare auction capture rows fit auction_captures", () => {
  const capturedAt = tushareHistCapturedAt(DATE);

  beforeAll(async () => {
    const db = getDb();
    await db.delete(auctionSnapshots).where(and(eq(auctionSnapshots.date, DATE), eq(auctionSnapshots.capturedAt, capturedAt), eq(auctionSnapshots.src, "tushare")));
    await db.delete(auctionCaptures).where(and(eq(auctionCaptures.date, DATE), eq(auctionCaptures.capturedAt, capturedAt)));
  });

  afterAll(async () => {
    const db = getDb();
    await db.delete(auctionSnapshots).where(and(eq(auctionSnapshots.date, DATE), eq(auctionSnapshots.capturedAt, capturedAt), eq(auctionSnapshots.src, "tushare")));
    await db.delete(auctionCaptures).where(and(eq(auctionCaptures.date, DATE), eq(auctionCaptures.capturedAt, capturedAt)));
  });

  it("writes a historical stamp with fetch-duration ms and late=false (not now - capturedAt)", { timeout: 30_000 }, async () => {
    const startedAt = Date.now() - 1_643;
    const rows = [
      { code: "000001.SZ", date: DATE, price: 11.52, volume: 1_256_800, amount: 14_463_000, preClose: 11.4, gap: 11.52 / 11.4 - 1, turnover: null, volRatio: null, floatMcap: null, auctionHigh: null, auctionLow: null, auctionVwap: null, raw: { ts_code: "000001.SZ", trade_date: "20260525", close: 11.52, vol: 1_256_800, amount: 14_463_000 }, api: "stk_auction_o" as const },
      { code: "600000.SH", date: DATE, price: 10.2, volume: 800_000, amount: 8_160_000, preClose: 10, gap: 0.02, turnover: null, volRatio: null, floatMcap: null, auctionHigh: null, auctionLow: null, auctionVwap: null, raw: { ts_code: "600000.SH", trade_date: "20260525", close: 10.2, vol: 800_000, amount: 8_160_000 }, api: "stk_auction_o" as const },
    ];
    const written = await writeTushareAuctionSnapshot({ date: DATE, rows, api: "stk_auction_o", capturedAt, late: false, startedAt });
    expect(written.got).toBe(2);
    const db = getDb();
    const [cap] = await db.select().from(auctionCaptures).where(and(eq(auctionCaptures.date, DATE), eq(auctionCaptures.capturedAt, capturedAt))).limit(1);
    expect(cap).toBeTruthy();
    expect(cap!.late).toBe(false);
    expect(cap!.status).toBe("ok");
    expect(cap!.expected).toBe(2);
    expect(cap!.got).toBe(2);
    expect(cap!.nonNullGap).toBe(2); // every row has preClose; this is not a missing-gap count
    expect(cap!.ms).toBeGreaterThanOrEqual(1_643);
    expect(cap!.ms).toBeLessThan(30_000);
    const snaps = await db.select().from(auctionSnapshots).where(and(eq(auctionSnapshots.date, DATE), eq(auctionSnapshots.capturedAt, capturedAt)));
    expect(snaps).toHaveLength(2);
    expect(snaps.every((s) => s.src === "tushare" && s.late === false && s.price != null)).toBe(true);
  });

  it("inserts a real stk_auction_o day from Tushare without overflowing ms", { timeout: 120_000 }, async () => {
    const db = getDb();
    await db.delete(auctionSnapshots).where(and(eq(auctionSnapshots.date, DATE), eq(auctionSnapshots.capturedAt, capturedAt), eq(auctionSnapshots.src, "tushare")));
    await db.delete(auctionCaptures).where(and(eq(auctionCaptures.date, DATE), eq(auctionCaptures.capturedAt, capturedAt)));
    const token = loadTushareToken();
    expect(token, "Tushare token file must exist for this write test").toBeTruthy();
    const dayStarted = Date.now();
    const auction = await fetchTushareOpeningAuction(token!, DATE, memoryCache());
    expect(auction.ok, auction.ok ? "ok" : auction.message).toBe(true);
    if (!auction.ok) return;
    expect(auction.api).toBe("stk_auction_o");
    expect(auction.rows.length).toBeGreaterThan(1000);
    const sample = auction.rows.find((r) => r.price > 0 && r.amount > 0);
    expect(sample).toBeTruthy();
    expect(sample!.code).toMatch(/^\d{6}\.(SH|SZ|BJ)$/);
    const written = await writeTushareAuctionSnapshot({ date: DATE, rows: auction.rows, api: auction.api, capturedAt, late: false, startedAt: dayStarted });
    expect(written.got).toBe(auction.rows.length);
    const [cap] = await db.select().from(auctionCaptures).where(and(eq(auctionCaptures.date, DATE), eq(auctionCaptures.capturedAt, capturedAt))).limit(1);
    expect(cap!.late).toBe(false);
    expect(cap!.got).toBe(auction.rows.length);
    expect(cap!.ms).toBeGreaterThanOrEqual(0);
    expect(cap!.ms).toBeLessThanOrEqual(MYSQL_SIGNED_INT_MAX);
    expect(cap!.ms).toBeLessThan(10 * 60 * 1000);
    expect(cap!.nonNullGap).toBeGreaterThan(0);
    expect(cap!.nonNullGap).toBeLessThanOrEqual(cap!.got);
    const [row] = await db.select().from(auctionSnapshots).where(and(eq(auctionSnapshots.date, DATE), eq(auctionSnapshots.capturedAt, capturedAt), eq(auctionSnapshots.code, sample!.code))).limit(1);
    expect(row).toBeTruthy();
    expect(row!.src).toBe("tushare");
    expect(row!.late).toBe(false);
    expect(Number(row!.price)).toBeGreaterThan(0);
    expect(Number(row!.amount)).toBeGreaterThan(0);
  });
});
