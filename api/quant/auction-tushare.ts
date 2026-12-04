import { and, eq, sql } from "drizzle-orm";
import { auctionCaptures, auctionSnapshots, providerCache, securities } from "@db/schema";
import { getDb } from "../queries/connection";
import { captureElapsedMs, insertAuctionSnapshotsAppendOnly } from "./auction-persist";
import { extractQuoteAt, officialWindowVerdict, preferCompleteAuctionTape, selectOfficialWindowCapture } from "./auction-window";
import { shAt, shHMS } from "./time";
import { TUSHARE_OFFICIAL_DEADLINE, TUSHARE_OFFICIAL_POLL_START, tushareAuctionIsComplete, waitUntilHms } from "./data-source";
import { planBarWrites } from "./bars";
import { dateToYmd, fromAuctionIntradayRow, fromAuctionOpenRow, fromDailyRow, STK_AUCTION_HISTORY_START, tushareQuery, type TushareCache } from "./tushare";
import type { StoreAuction } from "./store";

export const TUSHARE_HIST_HMS = "09:25:00";
export const STK_AUCTION_LIVE_START = "09:25:30";
export const STK_AUCTION_LIVE_END = "09:28:30";


/** Poll stk_auction until it is complete or the official cutoff, exiting early if the clock is frozen. */
export async function collectOfficialTushareTape(opts: {
  token: string;
  date: string;
  expected: number;
  pollStart?: string;
  deadlineHms?: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<{ ok: true; complete: boolean; api: "stk_auction_o" | "stk_auction"; rows: TushareAuctionRow[] } | { ok: false; complete: false; message: string }> {
  const now = opts.now ?? Date.now;
  const deadlineHms = opts.deadlineHms ?? TUSHARE_OFFICIAL_DEADLINE;
  const pollStart = opts.pollStart ?? TUSHARE_OFFICIAL_POLL_START;
  await waitUntilHms(pollStart, deadlineHms, { now, sleep: opts.sleep, intervalMs: 500 });
  let last: { ok: true; api: "stk_auction_o" | "stk_auction"; rows: TushareAuctionRow[] } | null = null;
  let lastClock = now();
  for (;;) {
    const auction = await fetchTushareOpeningAuction(opts.token, opts.date);
    if (auction.ok) {
      last = auction;
      if (tushareAuctionIsComplete(auction.rows.length, opts.expected) && shHMS(now()) >= pollStart) {
        return { ok: true, complete: true, api: auction.api, rows: auction.rows };
      }
    }
    if (shHMS(now()) >= deadlineHms) break;
    await (opts.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms))))(2000);
    const t = now();
    if (t <= lastClock) break;
    lastClock = t;
  }
  if (last) return { ok: true, complete: tushareAuctionIsComplete(last.rows.length, opts.expected), api: last.api, rows: last.rows };
  return { ok: false, complete: false, message: "Tushare 集合竞价在截止前没有返回数据" };
}

export function tushareHistCapturedAt(date: string): number {
  return shAt(date, TUSHARE_HIST_HMS);
}

export function isTushareHistStamp(date: string, capturedAt: number): boolean {
  return capturedAt === tushareHistCapturedAt(date);
}

export interface TushareAuctionRow {
  code: string;
  date: string;
  price: number;
  volume: number;
  amount: number;
  preClose: number | null;
  gap: number | null;
  turnover: number | null;
  volRatio: number | null;
  floatMcap: number | null;
  auctionHigh: number | null;
  auctionLow: number | null;
  auctionVwap: number | null;
  raw: Record<string, unknown>;
  api: "stk_auction_o" | "stk_auction";
}

export function fillMissingAuctionRows(base: StoreAuction[], fill: StoreAuction[]): { rows: StoreAuction[]; filled: number; filledAmount: number } {
  const out = base.map((r) => ({ ...r }));
  const byCode = new Map(out.map((r) => [r.code, r]));
  let filled = 0;
  let filledAmount = 0;
  for (const row of fill) {
    const current = byCode.get(row.code);
    if (!current) {
      out.push({ ...row });
      byCode.set(row.code, row);
      filled++;
      continue;
    }
    const amountMissing = current.amount == null || current.amount <= 0;
    const priceMissing = current.price == null || current.price <= 0;
    if (amountMissing || priceMissing) {
      // A zero-amount Fuyao row is not a settled 09:25 trade (SH often stores amount 0). Take Tushare price/gap too.
      if ((priceMissing || amountMissing) && row.price != null && row.price > 0) current.price = row.price;
      if (amountMissing && row.amount != null && row.amount > 0) { current.amount = row.amount; filledAmount++; }
      if ((current.volume == null || current.volume <= 0) && row.volume != null && row.volume > 0) current.volume = row.volume;
      if ((current.preClose == null || amountMissing) && row.preClose != null) current.preClose = row.preClose;
      if ((current.gap == null || amountMissing) && row.gap != null) current.gap = row.gap;
      if ((current.turnover == null || amountMissing) && row.turnover != null) current.turnover = row.turnover;
      if ((current.volRatio == null || current.volRatio <= 0) && row.volRatio != null) current.volRatio = row.volRatio;
      if (current.floatMcap == null && row.floatMcap != null) current.floatMcap = row.floatMcap;
      if (current.auctionHigh == null && row.auctionHigh != null) current.auctionHigh = row.auctionHigh;
      if (current.auctionLow == null && row.auctionLow != null) current.auctionLow = row.auctionLow;
      if (current.auctionVwap == null && row.auctionVwap != null) current.auctionVwap = row.auctionVwap;
      filled++;
    }
  }
  return { rows: out, filled, filledAmount };
}

function defaultCache(): TushareCache {
  const db = getDb();
  return {
    async get(key) {
      const [row] = await db.select().from(providerCache).where(eq(providerCache.cacheKey, key)).limit(1);
      return row ? { payload: row.payload, expiresAt: row.expiresAt } : null;
    },
    async set(key, payload, expiresAt) {
      await db.insert(providerCache).values({ cacheKey: key, provider: "tushare", apiName: "query", payload, storedAt: Date.now(), expiresAt }).onDuplicateKeyUpdate({ set: { payload, storedAt: Date.now(), expiresAt } });
    },
  };
}

export async function fetchTushareOpeningAuction(token: string, date: string, cache: TushareCache = defaultCache()): Promise<{
  ok: true; api: "stk_auction_o" | "stk_auction"; rows: TushareAuctionRow[];
} | { ok: false; fail?: string; message: string; permission?: boolean }> {
  const ymd = dateToYmd(date);
  const open = await tushareQuery({ token, api: "stk_auction_o", params: { trade_date: ymd }, fields: "ts_code,trade_date,close,open,high,low,vol,amount,vwap", cache });
  if (!open.ok) {
    return { ok: false, fail: open.fail, message: open.message ?? "stk_auction_o 失败", permission: open.fail === "PERMISSION" };
  }
  if (open.data.length) {
    const preClose = await preCloseMap(token, date, cache);
    const rows: TushareAuctionRow[] = [];
    for (const raw of open.data) {
      const mapped = fromAuctionOpenRow(raw);
      if (!mapped) continue;
      const previous = preClose.get(mapped.code) ?? null;
      const gap = previous && previous > 0 ? mapped.price / previous - 1 : null;
      rows.push({
        ...mapped, preClose: previous, gap, turnover: null, volRatio: null, floatMcap: null, raw, api: "stk_auction_o",
        auctionHigh: mapped.auctionHigh, auctionLow: mapped.auctionLow, auctionVwap: mapped.auctionVwap,
      });
    }
    return { ok: true, api: "stk_auction_o", rows };
  }
  if (date < STK_AUCTION_HISTORY_START) {
    return { ok: true, api: "stk_auction_o", rows: [] };
  }
  const live = await tushareQuery({ token, api: "stk_auction", params: { trade_date: ymd }, fields: "ts_code,trade_date,vol,price,amount,pre_close,turnover_rate,volume_ratio,float_share", cache });
  if (!live.ok) {
    return { ok: false, fail: live.fail, message: live.message ?? "stk_auction 失败", permission: live.fail === "PERMISSION" };
  }
  const rows: TushareAuctionRow[] = [];
  for (const raw of live.data) {
    const mapped = fromAuctionIntradayRow(raw);
    if (!mapped) continue;
    rows.push({ ...mapped, raw, api: "stk_auction", auctionHigh: null, auctionLow: null, auctionVwap: mapped.auctionVwap });
  }
  return { ok: true, api: "stk_auction", rows };
}

async function preCloseMap(token: string, date: string, cache: TushareCache): Promise<Map<string, number | null>> {
  const daily = await tushareQuery({ token, api: "daily", params: { trade_date: dateToYmd(date) }, fields: "ts_code,trade_date,open,high,low,close,pre_close,vol,amount", cache });
  const map = new Map<string, number | null>();
  if (!daily.ok) return map;
  const planned = planBarWrites(daily.data.map(fromDailyRow).filter((row): row is NonNullable<typeof row> => !!row).map((row) => ({ ...row, complete: true as const })), Date.now());
  for (const row of planned.upserts) map.set(row.code, row.preClose ?? null);
  return map;
}

export async function writeTushareAuctionSnapshot(opts: {
  date: string;
  rows: TushareAuctionRow[];
  api: "stk_auction_o" | "stk_auction";
  capturedAt: number;
  late: boolean;
  expected?: number;
  startedAt?: number;
}): Promise<{ written: number; capturedAt: number; got: number }> {
  const db = getDb();
  const names = new Map((await db.select({ code: securities.code, name: securities.name }).from(securities)).map((s) => [s.code, s.name]));
  const capturedAt = opts.capturedAt;
  const started = opts.startedAt ?? Date.now();
  const payload = opts.rows.map((r) => ({
    date: opts.date,
    stage: "final" as const,
    capturedAt,
    code: r.code,
    name: names.get(r.code) ?? r.code,
    gap: r.gap,
    price: r.price,
    volume: r.volume,
    amount: r.amount,
    volRatio: r.volRatio,
    turnover: r.turnover,
    floatMcap: r.floatMcap,
    preClose: r.preClose,
    auctionHigh: r.auctionHigh,
    auctionLow: r.auctionLow,
    auctionVwap: r.auctionVwap,
    late: opts.late,
    src: "tushare" as const,
    rawJson: JSON.stringify({ ...r.raw, _api: r.api, _phase: "open_auction", _pit: "09:25", _startedAt: started }),
  }));
  await insertAuctionSnapshotsAppendOnly(payload);
  const got = payload.length;
  const expected = opts.expected ?? got;
  // Count of rows with a computed auction gap (pre-close known). Equal to `got` is normal, not an error.
  const nonNullGap = payload.filter((r) => r.gap != null).length;
  await db.insert(auctionCaptures).values({
    date: opts.date, stage: "final", capturedAt, expected, got, nonNullGap,
    status: got ? "ok" : "failed", late: opts.late, ms: captureElapsedMs(opts.startedAt ?? started),
  }).onDuplicateKeyUpdate({ set: { date: sql`${auctionCaptures.date}` } });
  return { written: got, capturedAt, got };
}

export function tushareRowsToStore(rows: TushareAuctionRow[], capturedAt: number, late: boolean, names?: Map<string, string>): StoreAuction[] {
  return rows.map((r) => ({
    code: r.code, name: names?.get(r.code) ?? r.code, gap: r.gap, price: r.price, volume: r.volume,
    amount: r.amount, volRatio: r.volRatio, turnover: r.turnover, floatMcap: r.floatMcap, preClose: r.preClose,
    auctionHigh: r.auctionHigh, auctionLow: r.auctionLow, auctionVwap: r.auctionVwap,
    capturedAt, late,
  }));
}

export function canPullLiveStkAuction(hms: string): boolean {
  return hms >= STK_AUCTION_LIVE_START && hms < STK_AUCTION_LIVE_END;
}

/** After 09:28:30 (or 09:30), stk_auction may still have today's print, but it must not drive the official run. */
export function canUseStkAuctionForOfficial(hms: string): boolean {
  return canPullLiveStkAuction(hms);
}

export function describeTushareTape(api: "stk_auction_o" | "stk_auction" | string | undefined): string {
  if (api === "stk_auction") return "Tushare 当日集合竞价（stk_auction），时点按当日 09:25";
  return "Tushare 历史开盘竞价（stk_auction_o，盘后公布，时点按当日 09:25）";
}

export function captureApiFromRaw(rawJson: string | null): string | undefined {
  if (!rawJson) return undefined;
  try {
    const raw = JSON.parse(rawJson) as { _api?: string };
    return typeof raw._api === "string" ? raw._api : undefined;
  } catch { return undefined; }
}

export { officialWindowVerdict };

export interface PreferredTape {
  capturedAt: number;
  src: string;
  api?: string;
  got: number;
  expected: number;
  reason: string;
}

async function sampleQuoteAt(date: string, capturedAt: number): Promise<number | undefined> {
  const samples = await getDb().select({ rawJson: auctionSnapshots.rawJson }).from(auctionSnapshots).where(and(eq(auctionSnapshots.date, date), eq(auctionSnapshots.stage, "final"), eq(auctionSnapshots.capturedAt, capturedAt))).limit(8);
  for (const row of samples) {
    const q = extractQuoteAt(row.rawJson);
    if (q != null) return q;
  }
  return undefined;
}

async function tapeHasLateQuotes(date: string, capturedAt: number): Promise<boolean> {
  const samples = await getDb().select({ rawJson: auctionSnapshots.rawJson }).from(auctionSnapshots).where(and(eq(auctionSnapshots.date, date), eq(auctionSnapshots.stage, "final"), eq(auctionSnapshots.capturedAt, capturedAt))).limit(40);
  let late = 0; let known = 0;
  for (const row of samples) {
    const q = extractQuoteAt(row.rawJson);
    if (q == null) continue;
    known++;
    if (shHMS(q) > "09:25:59") late++;
  }
  return known >= 5 && late / known >= 0.3;
}

export async function resolvePreferredFinalCapture(date: string, opts: { asOf: number; allowLate?: boolean; preferCapturedAt?: number }): Promise<PreferredTape | null> {
  const db = getDb();
  const visibility = opts.allowLate
    ? eq(auctionSnapshots.date, date)
    : and(eq(auctionSnapshots.date, date), eq(auctionSnapshots.late, false));
  const groups = await db.select({
    capturedAt: auctionSnapshots.capturedAt,
    src: auctionSnapshots.src,
    late: auctionSnapshots.late,
    got: sql<number>`count(*)`,
  }).from(auctionSnapshots).where(and(visibility, eq(auctionSnapshots.stage, "final"))).groupBy(auctionSnapshots.capturedAt, auctionSnapshots.src, auctionSnapshots.late);
  const visible = groups.filter((g) => Number(g.capturedAt) <= opts.asOf && (opts.allowLate || !g.late));
  if (!visible.length) return null;
  const headers = await db.select().from(auctionCaptures).where(and(eq(auctionCaptures.date, date), eq(auctionCaptures.stage, "final")));
  const headerOf = (at: number) => headers.find((h) => Number(h.capturedAt) === at);
  const sampleApi = async (at: number) => {
    const [row] = await db.select({ rawJson: auctionSnapshots.rawJson, src: auctionSnapshots.src }).from(auctionSnapshots).where(and(eq(auctionSnapshots.date, date), eq(auctionSnapshots.stage, "final"), eq(auctionSnapshots.capturedAt, at))).limit(1);
    return { src: row?.src ?? "fuyao", api: captureApiFromRaw(row?.rawJson ?? null) };
  };

  if (opts.preferCapturedAt != null) {
    const hit = visible.find((g) => Number(g.capturedAt) === opts.preferCapturedAt);
    if (hit) {
      const meta = await sampleApi(Number(hit.capturedAt));
      const header = headerOf(Number(hit.capturedAt));
      return { capturedAt: Number(hit.capturedAt), src: hit.src, api: meta.api, got: Number(hit.got), expected: header?.expected ?? Number(hit.got), reason: "explicit" };
    }
  }

  const windowed = [];
  for (const g of visible) {
    if (g.src === "tushare" && isTushareHistStamp(date, Number(g.capturedAt))) {
      // Historical Tushare is stamped 09:25:00 and is eligible as a research tape even without a start-ms.
      windowed.push({ capturedAt: Number(g.capturedAt), got: Number(g.got), expected: headerOf(Number(g.capturedAt))?.expected ?? Number(g.got), late: g.late, traded: Number(g.got), src: g.src });
      continue;
    }
    const header = headerOf(Number(g.capturedAt));
    const quoteAt = await sampleQuoteAt(date, Number(g.capturedAt));
    const verdict = officialWindowVerdict({ capturedAt: Number(g.capturedAt), late: g.late, ms: header?.ms ?? (isTushareHistStamp(date, Number(g.capturedAt)) ? 0 : null), quoteAt }, shHMS);
    if (verdict.eligible) windowed.push({ capturedAt: Number(g.capturedAt), got: Number(g.got), expected: header?.expected ?? Number(g.got), late: g.late, traded: Number(g.got), src: g.src });
  }

  const fuyao = windowed.filter((t) => t.src !== "tushare");
  const tushare = windowed.filter((t) => t.src === "tushare");
  const cleanFuyao = [];
  for (const tape of fuyao) {
    if (await tapeHasLateQuotes(date, tape.capturedAt)) continue;
    cleanFuyao.push(tape);
  }
  const pickedFuyao = selectOfficialWindowCapture(cleanFuyao);
  const hist = tushare.find((t) => isTushareHistStamp(date, t.capturedAt)) ?? selectOfficialWindowCapture(tushare) ?? (tushare.length ? [...tushare].sort((a, b) => b.got - a.got)[0] : undefined);
  if (pickedFuyao && hist && preferCompleteAuctionTape(pickedFuyao, hist)) {
    const meta = await sampleApi(hist.capturedAt);
    return { capturedAt: hist.capturedAt, src: "tushare", api: meta.api, got: hist.got, expected: hist.expected, reason: "tushare-more-complete" };
  }
  if (pickedFuyao) {
    const meta = await sampleApi(pickedFuyao.capturedAt);
    return { capturedAt: pickedFuyao.capturedAt, src: "fuyao", api: meta.api, got: pickedFuyao.got, expected: pickedFuyao.expected, reason: "fuyao-official-window" };
  }
  if (hist) {
    const meta = await sampleApi(hist.capturedAt);
    return { capturedAt: hist.capturedAt, src: "tushare", api: meta.api, got: hist.got, expected: hist.expected, reason: cleanFuyao.length || fuyao.length ? "tushare-fallback" : "tushare-only" };
  }
  return null;
}
