import { createHash } from "node:crypto";
import { desc, eq, gte } from "drizzle-orm";
import { getDb } from "../queries/connection";
import { providerMetrics } from "@db/schema";
import { boardOf, normalizeCode, type Board } from "./board";
import { extractIndustryRaw } from "./industry";
import { extractQuoteAt } from "./auction-window";
import { auctionVwapFromPrint } from "./b0-align";
import { fromTushareVolumeRatio } from "./tushare";
import { msToDate } from "./time";

export type FyFail = "HTTP" | "BIZ" | "RATE" | "TIMEOUT" | "NETWORK" | "PARSE" | "NO_KEY" | "AUTH" | "STALE" | "UNSETTLED";
export type FyResult<T> = { ok: true; data: T; ms: number; requestId?: string } | { ok: false; fail: FyFail; status?: number; bizCode?: number; message?: string; ms: number };
export interface FuyaoCtx { apiKey: string; keyTag: string }
export function fuyaoContext(apiKey: string): FuyaoCtx { return { apiKey, keyTag: createHash("sha1").update(apiKey).digest("hex").slice(0, 6) }; }
export function num(v: unknown): number | undefined { if (v === null || v === undefined || v === "") return undefined; const n = Number(v); return Number.isFinite(n) ? n : undefined; }
export function pickItems(data: unknown): unknown[] { const d = data as { item?: unknown; items?: unknown } | undefined; return Array.isArray(d?.item) ? d.item : Array.isArray(d?.items) ? d.items : []; }
export function pickTotal(data: unknown): number | undefined { const d = data as { total?: unknown; pagination?: { total?: unknown } } | undefined; return num(d?.total) ?? num(d?.pagination?.total); }

interface Bucket { tokens: number; rate: number; updated: number; penalizedAt: number; tail: Promise<void> }
/**
 * Fuyao answers with `x-ratelimit-limit: 15`. 60 universe chunks at 8 req/s with 4 workers tripped it on 2026-12-01,
 * so stay well under: 4 req/s, burst 4. A rate-limit halves the rate; it doubles back every 15 s without one.
 */
export const FY_BASE_RATE = 4;
const buckets = new Map<string, Bucket>();
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function acquire(tag: string): Promise<void> {
  const now = Date.now(); const b = buckets.get(tag) ?? { tokens: FY_BASE_RATE, rate: FY_BASE_RATE, updated: now, penalizedAt: 0, tail: Promise.resolve() };
  buckets.set(tag, b);
  const run = async () => {
    if (b.rate < FY_BASE_RATE && Date.now() - b.penalizedAt > 15_000) { b.rate = Math.min(FY_BASE_RATE, b.rate * 2); b.penalizedAt = Date.now(); }
    b.tokens = Math.min(FY_BASE_RATE, b.tokens + (Date.now() - b.updated) / 1000 * b.rate); b.updated = Date.now();
    if (b.tokens < 1) await wait(Math.ceil((1 - b.tokens) / b.rate * 1000));
    b.tokens = Math.min(FY_BASE_RATE, b.tokens + (Date.now() - b.updated) / 1000 * b.rate) - 1; b.updated = Date.now();
  };
  b.tail = b.tail.then(run, run); return b.tail;
}
function penalize(tag: string) { const b = buckets.get(tag); if (b) { b.rate = Math.max(0.5, b.rate / 2); b.penalizedAt = Date.now(); } }
export function resetFuyaoThrottle() { buckets.clear(); }

export async function fyGet<T>(ctx: FuyaoCtx, path: string, params: Record<string, string | number | undefined> = {}, opts: { timeoutMs?: number; retries?: number } = {}): Promise<FyResult<T>> {
  const started = Date.now();
  if (!ctx.apiKey) return { ok: false, fail: "NO_KEY", ms: 0 };
  let last: FyResult<T> = { ok: false, fail: "NETWORK", ms: 0 };
  const retries = opts.retries ?? 2;
  for (let attempt = 0; attempt <= retries; attempt++) {
    await acquire(ctx.keyTag);
    const url = new URL(`https://fuyao.aicubes.cn${path}`);
    for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, String(v));
    const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 12_000);
    let rateLimited = false;
    try {
      const response = await fetch(url, { headers: { "X-api-key": ctx.apiKey }, signal: controller.signal });
      const ms = Date.now() - started;
      if (response.status === 429) { rateLimited = true; penalize(ctx.keyTag); last = { ok: false, fail: "RATE", status: 429, ms }; }
      else if (!response.ok) last = { ok: false, fail: "HTTP", status: response.status, ms };
      else {
        const body = await response.json() as { code?: number; message?: string; request_id?: string; data?: T };
        if (body.code !== 0) {
          const auth = body.code === 2001 || body.code === 2003;
          rateLimited = body.code === 4001;
          last = { ok: false, fail: auth ? "AUTH" : rateLimited ? "RATE" : "BIZ", bizCode: body.code, message: body.message, ms };
          if (rateLimited) penalize(ctx.keyTag);
        } else {
          void getDb().insert(providerMetrics).values({ at: Date.now(), path, ms, ok: true, rateLimited: false }).catch(() => undefined);
          return { ok: true, data: body.data as T, ms, requestId: body.request_id };
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "Network error";
      last = { ok: false, fail: controller.signal.aborted ? "TIMEOUT" : "NETWORK", message: message.replaceAll(ctx.apiKey, "<redacted>"), ms: Date.now() - started };
    } finally { clearTimeout(timer); }
    void getDb().insert(providerMetrics).values({ at: Date.now(), path, ms: Date.now() - started, ok: false, rateLimited }).catch(() => undefined);
    const retryable = last.fail === "RATE" || last.fail === "TIMEOUT" || last.fail === "NETWORK";
    if (!retryable || attempt === retries) break;
    await wait((attempt === 0 ? 1200 : 3000) * (0.9 + Math.random() * 0.2));
  }
  return last;
}

export interface Security { code: string; name: string; exchange?: string; board: Board; industryRaw?: string; listDate?: string }
function isoDate(value: unknown): string | undefined {
  const text = String(value ?? "");
  if (/^\d{8}$/.test(text)) return `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  return undefined;
}
export interface AuctionRow { code: string; name?: string; stage: "live" | "final"; gap?: number; price?: number; volume?: number; amount?: number; volRatio?: number; turnover?: number; floatMcap?: number; preClose?: number; raw: Record<string, unknown> }
export interface DailyBar { date: string; open: number; high: number; low: number; close: number; preClose?: number; volume: number; amount?: number }
export async function getTradingDays(ctx: FuyaoCtx) {
  const r = await fyGet<unknown>(ctx, "/api/a-share/calendar/trading-days");
  if (!r.ok) return r;
  const dates = pickItems(r.data).map((x) => String((x as Record<string, unknown>).date ?? "")).filter((x) => /^\d{8}$/.test(x)).map((x) => `${x.slice(0, 4)}-${x.slice(4, 6)}-${x.slice(6, 8)}`).sort();
  return { ...r, data: dates };
}
export async function getTickerUniverse(ctx: FuyaoCtx): Promise<FyResult<Security[]>> {
  const r = await fyGet<unknown>(ctx, "/api/meta/tickers/list", { asset_type: "a-share", limit: 6000 }, { timeoutMs: 20_000 });
  if (!r.ok) return r;
  const rows = pickItems(r.data).map((v) => v as Record<string, unknown>).map((x) => ({ code: normalizeCode(String(x.thscode ?? x.ticker ?? "")), name: String(x.name ?? ""), exchange: x.exchange ? String(x.exchange) : undefined, board: boardOf(String(x.thscode ?? x.ticker ?? "")), industryRaw: extractIndustryRaw(x), listDate: isoDate(x.list_date) })).filter((x) => /^\d{6}\.(SH|SZ|BJ)$/.test(x.code));
  return { ...r, data: rows };
}
/**
 * Fuyao reports `auction_volume` in lots (手) on the live endpoint even though the docs sample looks like shares.
 * Daily bars from both vendors are stored in shares, so normalise here: when amount ≈ volume × 100 × price the
 * value is lots, otherwise it is already shares.
 */
export function auctionVolumeShares(volume: number | undefined, amount: number | undefined, price: number | undefined): number | undefined {
  if (volume === undefined) return undefined;
  if (!amount || !price || volume <= 0) return volume;
  const ratio = amount / (volume * price);
  return ratio > 30 && ratio < 300 ? volume * 100 : volume;
}

export type AuctionParse = { ok: true; rows: AuctionRow[]; phase?: string; dataStatus?: string; quoteAt?: number } | { ok: false; phase?: string; dataStatus?: string; message: string; unsettled?: boolean };
const positive = (v: unknown): number | undefined => { const n = num(v); return n !== undefined && n > 0 ? n : undefined; };
/**
 * Map one Fuyao auction row onto our fields. Real responses on 2026-12-01 09:29–09:31 (Asia/Shanghai) showed:
 * - `auction_volume_ratio` is 0.0 for every code while the session is running (it is only filled after the close),
 *   so 0 means "not computed", not "no volume".
 * - Shanghai rows usually omit `auction_volume` and often carry `auction_amount: 0.0` even though
 *   `auction_turnover_pct` and `float_market_cap` are present (amount ≈ turnover_pct / 100 × float_market_cap,
 *   which matches the reported amount within 2% on Shenzhen rows that have both).
 * - `open_price` equals the 09:25 match price, and `pre_close_price` is always present.
 */
export function mapAuctionRow(x: Record<string, unknown>, stage: "live" | "final"): AuctionRow {
  const pct = num(x.auction_pct);
  const price = positive(x.auction_price) ?? positive(x.open_price);
  const preClose = positive(x.pre_close_price) ?? (price !== undefined && pct !== undefined && pct > -100 ? price / (1 + pct / 100) : undefined);
  const floatMcap = positive(x.float_market_cap);
  const turnoverPct = positive(x.auction_turnover_pct);
  const rawVolume = positive(x.auction_volume);
  let amount = positive(x.auction_amount);
  const derived: string[] = [];
  if (amount === undefined && turnoverPct !== undefined && floatMcap !== undefined) { amount = turnoverPct / 100 * floatMcap; derived.push("amount<-turnover×mcap"); }
  let volume = auctionVolumeShares(rawVolume, amount, price);
  if (amount === undefined && volume !== undefined && price !== undefined) { amount = volume * price; derived.push("amount<-volume×price"); }
  if (volume === undefined && amount !== undefined && price !== undefined) { volume = amount / price; derived.push("volume<-amount/price"); }
  let turnover = turnoverPct !== undefined ? turnoverPct / 100 : undefined;
  if (turnover === undefined && amount !== undefined && floatMcap !== undefined) { turnover = amount / floatMcap; derived.push("turnover<-amount/mcap"); }
  // 竞价量比 = 竞价量 ÷ (近 5 日每分钟均量)。Without bars, approximate it from the auction share of yesterday's volume (240 trading minutes).
  let volRatio = positive(x.auction_volume_ratio);
  const yesterdayPct = positive(x.auction_yesterday_ratio_pct);
  if (volRatio === undefined && yesterdayPct !== undefined) { volRatio = yesterdayPct / 100 * 240; derived.push("volRatio<-yesterday%×2.4"); }
  const gap = pct !== undefined ? pct / 100 : price !== undefined && preClose ? price / preClose - 1 : undefined;
  return { code: normalizeCode(String(x.thscode ?? "")), name: x.name ? String(x.name) : undefined, stage, gap, price, volume, amount, volRatio, turnover, floatMcap, preClose, raw: derived.length ? { ...x, _derived: derived } : x };
}
/** A row has really traded in the 09:25 match only when it has a price, a previous close and a positive amount. */
export function hasAuctionTrade(row: Pick<AuctionRow, "price" | "preClose" | "amount">): boolean { return !!row.price && !!row.preClose && !!row.amount; }

function auctionPrint(raw: Record<string, unknown> | null, columns?: { auctionHigh?: number | null; auctionLow?: number | null; auctionVwap?: number | null }) {
  const high = num(raw?.high) ?? num(raw?.auction_high);
  const low = num(raw?.low) ?? num(raw?.auction_low);
  const vwap = num(raw?.vwap) ?? num(raw?.auction_vwap);
  return {
    auctionHigh: columns?.auctionHigh ?? high ?? null,
    auctionLow: columns?.auctionLow ?? low ?? null,
    auctionVwap: columns?.auctionVwap ?? vwap ?? null,
  };
}

/** Re-map a stored snapshot row from its raw vendor JSON with the current parser. Tushare / non-Fuyao rows keep their columns. */
export function remapStoredAuction(row: { code: string; name: string | null; gap: number | null; price: number | null; volume: number | null; amount: number | null; volRatio: number | null; turnover: number | null; floatMcap: number | null; preClose: number | null; capturedAt: number; late: boolean; rawJson: string | null; src?: string | null; auctionHigh?: number | null; auctionLow?: number | null; auctionVwap?: number | null }): {
  code: string; name: string | null; gap: number | null; price: number | null; volume: number | null; amount: number | null; volRatio: number | null; turnover: number | null; floatMcap: number | null; preClose: number | null; capturedAt: number; late: boolean;
  auctionHigh: number | null; auctionLow: number | null; auctionVwap: number | null;
} {
  const print = { auctionHigh: row.auctionHigh, auctionLow: row.auctionLow, auctionVwap: row.auctionVwap };
  const base = { code: row.code, name: row.name, gap: row.gap, price: row.price, volume: row.volume, amount: row.amount, volRatio: row.volRatio, turnover: row.turnover, floatMcap: row.floatMcap, preClose: row.preClose, capturedAt: row.capturedAt, late: row.late, ...auctionPrint(null, print) };
  const stampVwap = <T extends { amount: number | null; volume: number | null; price: number | null; auctionVwap: number | null }>(mapped: T): T => {
    const computed = auctionVwapFromPrint(mapped.amount, mapped.volume, mapped.price);
    return computed != null ? { ...mapped, auctionVwap: computed } : mapped;
  };
  if (!row.rawJson) return stampVwap(base);
  let raw: Record<string, unknown>;
  try { raw = JSON.parse(row.rawJson) as Record<string, unknown>; } catch { return stampVwap(base); }
  if (!raw || typeof raw !== "object") return stampVwap(base);
  const recovered = auctionPrint(raw, print);
  // Tushare rows use ts_code, not thscode. Re-scale vendor volume_ratio onto the 1.0 当日量比 (A)
  // (already-written snapshots stored the raw percent-of-daily figure).
  if (!raw.thscode) {
    const scaled = fromTushareVolumeRatio(num(raw.volume_ratio));
    return stampVwap(scaled != null ? { ...base, ...recovered, volRatio: scaled } : { ...base, ...recovered });
  }
  const m = mapAuctionRow(raw, "final");
  return stampVwap({ ...base, ...recovered, name: m.name ?? row.name, gap: m.gap ?? null, price: m.price ?? null, volume: m.volume ?? null, amount: m.amount ?? null, volRatio: m.volRatio ?? null, turnover: m.turnover ?? null, floatMcap: m.floatMcap ?? null, preClose: m.preClose ?? null });
}

/**
 * Right after 09:25:00 the vendor can answer `data_status` other than not_ready while amounts are still empty.
 * A final batch where fewer than half of the rows have traded is treated as not settled yet and retried.
 */
export const MIN_SETTLED_SHARE = 0.5;
export function settledShare(rows: Pick<AuctionRow, "price" | "preClose" | "amount">[]): number { return rows.length ? rows.filter(hasAuctionTrade).length / rows.length : 0; }
/** `data_status = not_ready` means the vendor is still serving the previous session's auction; those rows must never be stored under today's date. */
export function parseAuctionSnapshot(data: unknown, stage: "live" | "final"): AuctionParse {
  const meta = (data ?? {}) as { auction_phase?: unknown; data_status?: unknown };
  const phase = meta.auction_phase == null ? undefined : String(meta.auction_phase);
  const dataStatus = meta.data_status == null ? undefined : String(meta.data_status);
  if (dataStatus === "not_ready") return { ok: false, phase, dataStatus, message: `竞价数据未就绪（auction_phase=${phase ?? "?"}，data_status=not_ready），返回的是上一交易日的数据，已丢弃` };
  const quoteAt = extractQuoteAt(data) ?? undefined;
  const rows = pickItems(data).map((v) => mapAuctionRow(v as Record<string, unknown>, stage)).filter((x) => x.code);
  if (quoteAt) {
    for (const row of rows) {
      const raw = (row.raw && typeof row.raw === "object") ? row.raw as Record<string, unknown> : {};
      row.raw = { ...raw, _quoteAt: quoteAt };
    }
  }
  if (stage === "final" && rows.length >= 20) {
    const share = settledShare(rows);
    if (share < MIN_SETTLED_SHARE) return { ok: false, phase, dataStatus, unsettled: true, message: `final 竞价尚未结算（auction_phase=${phase ?? "?"}，data_status=${dataStatus ?? "?"}，有成交 ${(share * 100).toFixed(0)}%），稍后重试` };
  }
  return { ok: true, rows, phase, dataStatus, quoteAt };
}
export async function getAuctionSnapshot(ctx: FuyaoCtx, codes: string[], stage: "live" | "final"): Promise<FyResult<AuctionRow[]>> {
  const r = await fyGet<unknown>(ctx, "/api/a-share/auction/snapshot", { thscodes: codes.join(","), stage }, { timeoutMs: 20_000 });
  if (!r.ok) return r;
  const parsed = parseAuctionSnapshot(r.data, stage);
  if (!parsed.ok) return { ok: false, fail: parsed.unsettled ? "UNSETTLED" : "STALE", message: parsed.message, ms: r.ms };
  return { ...r, data: parsed.rows };
}
export async function getDailyBars(ctx: FuyaoCtx, code: string, start: number, end: number, adjust: "forward" | "none" = "none"): Promise<FyResult<DailyBar[]>> {
  const r = await fyGet<unknown>(ctx, "/api/a-share/prices/historical", { thscode: normalizeCode(code), interval: "1d", start, end, adjust }, { timeoutMs: 20_000 });
  if (!r.ok) return r;
  const rows = pickItems(r.data).map((v) => v as Record<string, unknown>).map((x) => { const ms = num(x.date_ms) ?? 0; const d = msToDate(ms); return { date: d, open: num(x.open_price) ?? 0, high: num(x.high_price) ?? 0, low: num(x.low_price) ?? 0, close: num(x.close_price) ?? 0, preClose: num(x.prev_price), volume: num(x.volume) ?? 0, amount: num(x.turnover) }; }).filter((x) => x.open > 0 && x.close > 0);
  return { ...r, data: rows };
}
export const FY_CHUNK = 100;
export function chunkCodes(codes: string[], size = FY_CHUNK): string[][] { const chunks: string[][] = []; for (let i = 0; i < codes.length; i += size) chunks.push(codes.slice(i, i + size)); return chunks; }
export interface BatchResult<T> { rows: T[]; failedChunks: string[][]; stale?: string; unsettled?: string; okChunks: number; totalChunks: number }
/** Runs `fn` over the chunks with a small worker pool. A STALE or UNSETTLED answer aborts the round: the whole snapshot is not usable yet. */
export async function batchChunks<T>(chunks: string[][], fn: (chunk: string[]) => Promise<FyResult<T[]>>, concurrency = 2): Promise<BatchResult<T>> {
  const rows: T[] = []; const failedChunks: string[][] = []; let cursor = 0; let stale: string | undefined; let unsettled: string | undefined; let okChunks = 0;
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, async () => {
    while (cursor < chunks.length && !stale && !unsettled) {
      const chunk = chunks[cursor++]!; const r = await fn(chunk);
      if (r.ok) { rows.push(...r.data); okChunks++; } else { failedChunks.push(chunk); if (r.fail === "STALE") stale = r.message ?? "STALE"; if (r.fail === "UNSETTLED") unsettled = r.message ?? "UNSETTLED"; }
    }
  }));
  // A stale/unsettled answer means this round is not today's settled auction; keep nothing from it.
  if (stale || unsettled) return { rows: [] as T[], failedChunks: chunks, stale, unsettled, okChunks: 0, totalChunks: chunks.length };
  // Chunks never started because of an abort elsewhere count as failed.
  for (let i = cursor; i < chunks.length; i++) failedChunks.push(chunks[i]!);
  return { rows, failedChunks, stale, unsettled, okChunks, totalChunks: chunks.length };
}
export async function batchByCodes<T>(codes: string[], fn: (chunk: string[]) => Promise<FyResult<T[]>>, concurrency = 2) {
  return batchChunks(chunkCodes(codes), fn, concurrency);
}
export async function recentProviderStats() {
  const since = Date.now() - 24 * 3600_000;
  const rows = await getDb().select().from(providerMetrics).where(gte(providerMetrics.at, since)).orderBy(desc(providerMetrics.at)).limit(5000);
  const values = rows.map((r) => r.ms).sort((a, b) => a - b); const q = (p: number) => values.length ? values[Math.min(values.length - 1, Math.floor(values.length * p))]! : null;
  return { calls: rows.length, p50: q(0.5), p95: q(0.95), errorRate: rows.length ? rows.filter((r) => !r.ok).length / rows.length : null, rateLimited: rows.filter((r) => r.rateLimited).length };
}
export async function hasCalendar(date: string) { const rows = await getDb().select().from(tradingDays).where(eq(tradingDays.date, date)).limit(1); return rows.length > 0; }
import { tradingDays } from "@db/schema";
