import { createHash } from "node:crypto";
import { resolveAuctionVwap } from "./b0-align";
import { shDate, shHMS } from "./time";

export type TushareFail = "HTTP" | "BIZ" | "RATE" | "TIMEOUT" | "NETWORK" | "PARSE" | "NO_TOKEN" | "AUTH" | "PERMISSION";
export type TushareResult<T> =
  | { ok: true; data: T; ms: number; cached: boolean; truncated: boolean }
  | { ok: false; fail: TushareFail; message?: string; ms: number };

export interface TushareCache {
  get(key: string): Promise<{ payload: string; expiresAt: number } | null>;
  set(key: string, payload: string, expiresAt: number): Promise<void>;
}

const lastCall = new Map<string, number>();

export function resetTushareThrottle(): void {
  lastCall.clear();
}

export function classifyTushareFailure(code: number | undefined, message: string): TushareFail {
  if (code === 40203 || /权限|没有接口访问权限|积分不足/.test(message)) return "PERMISSION";
  if (/每分钟|频率|访问过于频繁|too many/i.test(message)) return "RATE";
  if (/token|密钥|无效/.test(message)) return "AUTH";
  return "BIZ";
}

export function redactSecret(message: string, secret: string): string {
  if (!secret) return message;
  return message.split(secret).join("<redacted>");
}

export function tushareCacheKey(api: string, params: Record<string, string | number | undefined>, fields?: string): string {
  const body = Object.keys(params)
    .filter((key) => key !== "token" && params[key] !== undefined)
    .sort()
    .map((key) => `${key}=${params[key]}`)
    .join("&");
  const requested = (fields ?? "").split(",").map((field) => field.trim()).filter(Boolean).sort().join(",");
  return createHash("sha1").update(`${api}?${body}&fields=${requested}`).digest("hex");
}

export function cacheTtlMs(api: string, params: { trade_date?: string; end_date?: string }, asOf: number): number | null {
  const today = shDate(asOf).replaceAll("-", "");
  const stamp = params.trade_date ?? params.end_date;
  const intraday = api === "daily" || api === "stk_auction_o" || api === "stk_auction";
  if (stamp === today && shHMS(asOf) < "15:00:00" && intraday) return null;
  if (stamp && stamp < today) return 7 * 86_400_000;
  return 12 * 3_600_000;
}

export function rowsFromPayload(payload: unknown): { rows: Record<string, unknown>[]; truncated: boolean } {
  const data = payload as { fields?: unknown; items?: unknown } | null;
  const fields = Array.isArray(data?.fields) ? data.fields.map(String) : [];
  const items = Array.isArray(data?.items) ? data.items : [];
  const rows = items.map((item) => {
    const values = Array.isArray(item) ? item : [];
    return Object.fromEntries(fields.map((field, index) => [field, values[index]]));
  });
  return { rows, truncated: rows.length >= 10_000 };
}

export function ymdToDate(value: unknown): string | null {
  const text = String(value ?? "");
  if (/^\d{8}$/.test(text)) return `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  return null;
}

export function dateToYmd(date: string): string {
  return date.replaceAll("-", "");
}

function num(value: unknown): number | undefined {
  if (value == null || value === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Tushare `daily` volume is in lots (手) and amount is in thousand yuan. */
export function fromDailyRow(row: Record<string, unknown>): {
  code: string; date: string; open: number; high: number; low: number; close: number;
  preClose: number | null; volume: number; amount: number | null;
} | null {
  const code = String(row.ts_code ?? "");
  const date = ymdToDate(row.trade_date);
  const open = num(row.open);
  const close = num(row.close);
  if (!/^\d{6}\.(SH|SZ|BJ)$/.test(code) || !date || !open || !close || open <= 0 || close <= 0) return null;
  const volume = num(row.vol);
  const amount = num(row.amount);
  return {
    code, date, open, high: num(row.high) ?? open, low: num(row.low) ?? open, close,
    preClose: num(row.pre_close) ?? null,
    volume: volume == null ? 0 : volume * 100,
    amount: amount == null ? null : amount * 1000,
  };
}

/**
 * `stk_auction_o` publishes the opening-call result after the close.
 * The vendor sample satisfies amount ≈ vol × close, so volume is shares and amount is yuan.
 * `close` is the call-auction price used as the 09:25/09:30 entry.
 */
export function fromAuctionOpenRow(row: Record<string, unknown>): {
  code: string; date: string; price: number; volume: number; amount: number;
  auctionHigh: number | null; auctionLow: number | null; auctionVwap: number | null;
} | null {
  const code = String(row.ts_code ?? "");
  const date = ymdToDate(row.trade_date);
  const price = num(row.close);
  const volume = num(row.vol);
  const amount = num(row.amount);
  if (!/^\d{6}\.(SH|SZ|BJ)$/.test(code) || !date || !price || price <= 0 || !amount || amount <= 0) return null;
  return {
    code, date, price, volume: volume ?? 0, amount,
    auctionHigh: num(row.high) ?? null, auctionLow: num(row.low) ?? null,
    auctionVwap: resolveAuctionVwap(amount, volume ?? 0, price).vwap ?? num(row.vwap) ?? null,
  };
}

/** History for the same-day `stk_auction` interface starts on this date (vendor docs). */
export const STK_AUCTION_HISTORY_START = "2025-01-16";

/**
 * `stk_auction` is the same-day (and since 2025-01-16, historical) call-auction print.
 * Vendor sample satisfies amount ≈ vol × price, so volume is shares and amount is yuan.
 * `turnover_rate` is percent; `float_share` is 万股.
 * `volume_ratio` is 竞价量(股) ÷ 近 5 日日均量(手), i.e. auction volume as a percent of average
 * daily volume. The platform / 1.0 量比 is 竞价量 ÷ (日均量 / 240 minutes). Convert with
 * fromTushareVolumeRatio so both sources share the same scale (exactly × 2.4).
 */
/**
 * (A) 当日量比. stk_auction.volume_ratio × this = 竞价量 ÷ (近 5 日日均量 / 240).
 * This is not (B) 竞价量比 (today auction volume ÷ 5-day average auction volume).
 */
export const TUSHARE_VOLUME_RATIO_TO_AUCTION = 2.4;

export function fromTushareVolumeRatio(vendor: number | null | undefined): number | null {
  if (vendor == null || !Number.isFinite(vendor) || vendor <= 0) return null;
  return vendor * TUSHARE_VOLUME_RATIO_TO_AUCTION;
}

export function fromAuctionIntradayRow(row: Record<string, unknown>): {
  code: string; date: string; price: number; volume: number; amount: number;
  preClose: number | null; gap: number | null; turnover: number | null; volRatio: number | null; floatMcap: number | null;
  auctionVwap: number | null;
} | null {
  const code = String(row.ts_code ?? "");
  const date = ymdToDate(row.trade_date);
  const price = num(row.price) ?? num(row.close);
  const volume = num(row.vol);
  const amount = num(row.amount);
  if (!/^\d{6}\.(SH|SZ|BJ)$/.test(code) || !date || !price || price <= 0 || !amount || amount <= 0) return null;
  const preClose = num(row.pre_close) ?? null;
  const turnoverPct = num(row.turnover_rate);
  const floatShare = num(row.float_share);
  return {
    code, date, price, volume: volume ?? 0, amount,
    preClose,
    gap: preClose && preClose > 0 ? price / preClose - 1 : null,
    turnover: turnoverPct == null ? null : turnoverPct / 100,
    volRatio: fromTushareVolumeRatio(num(row.volume_ratio) ?? null),
    floatMcap: floatShare != null && floatShare > 0 ? floatShare * 10_000 * price : null,
    auctionVwap: resolveAuctionVwap(amount, volume ?? 0, price).vwap,
  };
}

export function fromStockBasicRow(row: Record<string, unknown>): {
  code: string; name: string; industry: string | null; listDate: string | null; delistDate: string | null; listStatus: string;
} | null {
  const code = String(row.ts_code ?? "");
  if (!/^\d{6}\.(SH|SZ|BJ)$/.test(code)) return null;
  return {
    code,
    name: String(row.name ?? code),
    industry: row.industry == null || row.industry === "" ? null : String(row.industry),
    listDate: ymdToDate(row.list_date),
    delistDate: ymdToDate(row.delist_date),
    listStatus: String(row.list_status ?? ""),
  };
}

export function fromTradeCalRow(row: Record<string, unknown>): string | null {
  const open = String(row.is_open ?? "");
  if (open !== "1") return null;
  return ymdToDate(row.cal_date);
}

/** Indicator ratios on this endpoint are percent points. Missing announcement dates are dropped. */
export function fromFinanceRow(row: Record<string, unknown>): {
  code: string; report: string; annDate: string; roe: number | null; yoyProfit: number | null;
  yoyRevenue: number | null; netMargin: number | null; debtRatio: number | null;
} | null {
  const code = String(row.ts_code ?? "");
  const report = ymdToDate(row.end_date);
  const annDate = ymdToDate(row.ann_date);
  if (!/^\d{6}\.(SH|SZ|BJ)$/.test(code) || !report || !annDate) return null;
  const pct = (value: unknown) => {
    const parsed = num(value);
    return parsed == null ? null : parsed / 100;
  };
  return {
    code, report, annDate,
    roe: pct(row.roe),
    yoyProfit: pct(row.netprofit_yoy),
    yoyRevenue: pct(row.or_yoy),
    netMargin: pct(row.netprofit_margin),
    debtRatio: pct(row.debt_to_assets),
  };
}

export async function tushareQuery(opts: {
  token: string;
  api: string;
  params?: Record<string, string | number | undefined>;
  fields?: string;
  fetchImpl?: typeof fetch;
  cache?: TushareCache;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  minIntervalMs?: number;
  retries?: number;
  timeoutMs?: number;
}): Promise<TushareResult<Record<string, unknown>[]>> {
  const started = opts.now?.() ?? Date.now();
  const elapsed = () => (opts.now?.() ?? Date.now()) - started;
  if (!opts.token) return { ok: false, fail: "NO_TOKEN", ms: 0 };
  const params = opts.params ?? {};
  const key = tushareCacheKey(opts.api, params, opts.fields);
  const now = opts.now ?? Date.now;
  const cached = await opts.cache?.get(key);
  if (cached && cached.expiresAt > now()) {
    try {
      const parsed = rowsFromPayload(JSON.parse(cached.payload));
      return { ok: true, data: parsed.rows, ms: elapsed(), cached: true, truncated: parsed.truncated };
    } catch {
      /* A corrupt cache entry falls through to the network. */
    }
  }
  const sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const tag = createHash("sha1").update(opts.token).digest("hex").slice(0, 8);
  const interval = opts.minIntervalMs ?? Number(process.env.TUSHARE_MIN_INTERVAL_MS ?? 500);
  const retries = opts.retries ?? 2;
  let last: TushareResult<Record<string, unknown>[]> = { ok: false, fail: "NETWORK", ms: 0 };
  for (let attempt = 0; attempt <= retries; attempt++) {
    const previous = lastCall.get(tag) ?? 0;
    const wait = previous + interval - now();
    if (wait > 0) await sleep(wait);
    lastCall.set(tag, now());
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 20_000);
    try {
      const response = await (opts.fetchImpl ?? fetch)("https://api.tushare.pro", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ api_name: opts.api, token: opts.token, params, fields: opts.fields ?? "" }),
        signal: controller.signal,
      });
      if (!response.ok) {
        last = { ok: false, fail: "HTTP", message: `HTTP ${response.status}`, ms: elapsed() };
      } else {
        const body = await response.json() as { code?: number; msg?: string; data?: unknown };
        if (body.code !== 0) {
          const message = redactSecret(String(body.msg ?? ""), opts.token);
          const fail = classifyTushareFailure(body.code, message);
          last = { ok: false, fail, message, ms: elapsed() };
          if (fail === "PERMISSION" || fail === "AUTH") return last;
        } else {
          const parsed = rowsFromPayload(body.data);
          const ttl = cacheTtlMs(opts.api, params, now());
          if (ttl && opts.cache) await opts.cache.set(key, JSON.stringify(body.data ?? {}), now() + ttl);
          return { ok: true, data: parsed.rows, ms: elapsed(), cached: false, truncated: parsed.truncated };
        }
      }
    } catch (error) {
      const message = redactSecret(error instanceof Error ? error.message : "network", opts.token);
      last = { ok: false, fail: controller.signal.aborted ? "TIMEOUT" : "NETWORK", message, ms: elapsed() };
    } finally {
      clearTimeout(timer);
    }
    if (last.fail !== "RATE" && last.fail !== "TIMEOUT" && last.fail !== "NETWORK") break;
    if (attempt < retries) await sleep(attempt === 0 ? 1200 : 3000);
  }
  return last;
}
