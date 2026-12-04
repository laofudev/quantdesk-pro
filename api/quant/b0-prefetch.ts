import { createHash } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { announcements, dailyBasics, limitEvents, providerCache, providerCapabilities } from "@db/schema";
import { getDb } from "../queries/connection";
import { addCalendarDays } from "./bars";
import { titleFromStructuredAnnouncement } from "./b0";
import { readCredential } from "./credentials";
import { createStore } from "./store";
import { dateToYmd, tushareQuery, ymdToDate, type TushareCache } from "./tushare";
import { shDate } from "./time";

function mysqlTushareCache(): TushareCache {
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

async function setCapability(userId: number, capability: string, ok: boolean, detail: string) {
  await getDb().insert(providerCapabilities).values({ userId, provider: "tushare", capability, ok, detail: detail.slice(0, 240), checkedAt: Date.now() }).onDuplicateKeyUpdate({ set: { ok, detail: detail.slice(0, 240), checkedAt: Date.now() } });
}

function num(value: unknown): number | null {
  if (value == null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function titleKey(title: string): string {
  return createHash("sha1").update(title).digest("hex").slice(0, 40);
}

export function fromDailyBasicRow(row: Record<string, unknown>): { code: string; date: string; pe: number | null; peTtm: number | null; pb: number | null; totalMv: number | null; turnoverRate: number | null } | null {
  const code = String(row.ts_code ?? "");
  const date = ymdToDate(row.trade_date);
  if (!/^\d{6}\.(SH|SZ|BJ)$/.test(code) || !date) return null;
  const totalMvWan = num(row.total_mv);
  const turnoverPct = num(row.turnover_rate);
  return {
    code, date, pe: num(row.pe), peTtm: num(row.pe_ttm), pb: num(row.pb),
    totalMv: totalMvWan != null && totalMvWan > 0 ? totalMvWan * 10_000 : null,
    turnoverRate: turnoverPct != null && turnoverPct >= 0 ? turnoverPct / 100 : null,
  };
}

export function fromLimitListRow(row: Record<string, unknown>): { code: string; date: string; kind: string; limitTimes: number | null } | null {
  const code = String(row.ts_code ?? "");
  const date = ymdToDate(row.trade_date);
  const kind = String(row.limit ?? "").toUpperCase();
  if (!/^\d{6}\.(SH|SZ|BJ)$/.test(code) || !date || !/^[UDZ]$/.test(kind)) return null;
  return { code, date, kind, limitTimes: num(row.limit_times) };
}

async function countOnDate(table: "basics" | "limits", date: string): Promise<number> {
  const db = getDb();
  if (table === "basics") {
    const [row] = await db.select({ n: sql<number>`count(*)` }).from(dailyBasics).where(eq(dailyBasics.date, date));
    return Number(row?.n ?? 0);
  }
  const [row] = await db.select({ n: sql<number>`count(*)` }).from(limitEvents).where(eq(limitEvents.date, date));
  return Number(row?.n ?? 0);
}

export async function syncDailyBasics(token: string, dates: string[], cache: TushareCache, force = false): Promise<{ dates: number; rows: number; denied: boolean; message?: string }> {
  const db = getDb();
  let rows = 0;
  let used = 0;
  for (const date of dates) {
    if (!force && (await countOnDate("basics", date)) >= 1000) continue;
    const result = await tushareQuery({ token, api: "daily_basic", params: { trade_date: dateToYmd(date) }, fields: "ts_code,trade_date,pe,pe_ttm,pb,total_mv,turnover_rate", cache });
    if (!result.ok) {
      if (result.fail === "PERMISSION") return { dates: used, rows, denied: true, message: result.message };
      return { dates: used, rows, denied: false, message: `${date} ${result.message ?? result.fail}` };
    }
    const parsed = result.data.map(fromDailyBasicRow).filter((row): row is NonNullable<typeof row> => !!row);
    const fetchedAt = Date.now();
    for (let i = 0; i < parsed.length; i += 400) {
      const chunk = parsed.slice(i, i + 400).map((row) => ({ ...row, src: "tushare", fetchedAt }));
      if (chunk.length) {
        await db.insert(dailyBasics).values(chunk).onDuplicateKeyUpdate({
          set: { pe: sql`VALUES(pe)`, peTtm: sql`VALUES(pe_ttm)`, pb: sql`VALUES(pb)`, totalMv: sql`VALUES(total_mv)`, turnoverRate: sql`VALUES(turnover_rate)`, fetchedAt },
        });
      }
    }
    rows += parsed.length;
    used++;
  }
  return { dates: used, rows, denied: false };
}

export async function syncLimitEvents(token: string, dates: string[], cache: TushareCache, force = false): Promise<{ dates: number; rows: number; denied: boolean; message?: string }> {
  const db = getDb();
  let rows = 0;
  let used = 0;
  for (const date of dates) {
    if (!force && (await countOnDate("limits", date)) > 0) continue;
    const result = await tushareQuery({ token, api: "limit_list_d", params: { trade_date: dateToYmd(date) }, fields: "ts_code,trade_date,limit,limit_times", cache });
    if (!result.ok) {
      if (result.fail === "PERMISSION") return { dates: used, rows, denied: true, message: result.message };
      return { dates: used, rows, denied: false, message: `${date} ${result.message ?? result.fail}` };
    }
    const parsed = result.data.map(fromLimitListRow).filter((row): row is NonNullable<typeof row> => !!row);
    const fetchedAt = Date.now();
    for (let i = 0; i < parsed.length; i += 400) {
      const chunk = parsed.slice(i, i + 400).map((row) => ({ ...row, src: "tushare", fetchedAt }));
      if (chunk.length) {
        await db.insert(limitEvents).values(chunk).onDuplicateKeyUpdate({
          set: { limitTimes: sql`VALUES(limit_times)`, fetchedAt },
        });
      }
    }
    rows += parsed.length;
    used++;
  }
  return { dates: used, rows, denied: false };
}

async function upsertAnnouncements(rows: { code: string; annDate: string; source: string; title: string }[]) {
  const db = getDb();
  const fetchedAt = Date.now();
  const values = rows
    .filter((row) => /^\d{6}\.(SH|SZ|BJ)$/.test(row.code) && row.title && row.annDate)
    .map((row) => ({ ...row, title: row.title.slice(0, 180), titleKey: titleKey(row.title), fetchedAt }));
  for (let i = 0; i < values.length; i += 400) {
    const chunk = values.slice(i, i + 400);
    if (chunk.length) {
      await db.insert(announcements).values(chunk).onDuplicateKeyUpdate({ set: { title: sql`VALUES(title)` } });
    }
  }
  return values.length;
}

export async function syncStructuredAnnouncements(token: string, from: string, to: string, cache: TushareCache): Promise<{ rows: number; denied: boolean; message?: string; sources: string[] }> {
  const sources: string[] = [];
  let rows = 0;
  const repurchase = await tushareQuery({ token, api: "repurchase", params: { start_date: dateToYmd(from), end_date: dateToYmd(to) }, fields: "ts_code,ann_date,proc", cache });
  if (!repurchase.ok) {
    if (repurchase.fail === "PERMISSION") return { rows, denied: true, message: repurchase.message, sources };
    return { rows, denied: false, message: `回购 ${repurchase.message ?? repurchase.fail}`, sources };
  }
  sources.push("repurchase");
  rows += await upsertAnnouncements(repurchase.data.map((row) => ({
    code: String(row.ts_code ?? ""),
    annDate: ymdToDate(row.ann_date) ?? "",
    source: "repurchase",
    title: titleFromStructuredAnnouncement("repurchase", { proc: row.proc == null ? null : String(row.proc) }) ?? "回购",
  })));

  const holders = await tushareQuery({ token, api: "stk_holdertrade", params: { start_date: dateToYmd(from), end_date: dateToYmd(to) }, fields: "ts_code,ann_date,in_de", cache });
  if (!holders.ok) {
    if (holders.fail === "PERMISSION") return { rows, denied: true, message: holders.message, sources };
    return { rows, denied: false, message: `增减持 ${holders.message ?? holders.fail}`, sources };
  }
  sources.push("holdertrade");
  const holderRows: { code: string; annDate: string; source: string; title: string }[] = [];
  for (const row of holders.data) {
    const title = titleFromStructuredAnnouncement("holdertrade", { inDe: row.in_de == null ? null : String(row.in_de) });
    const annDate = ymdToDate(row.ann_date);
    if (!title || !annDate) continue;
    holderRows.push({ code: String(row.ts_code ?? ""), annDate, source: "holdertrade", title });
  }
  rows += await upsertAnnouncements(holderRows);

  const days: string[] = [];
  for (let d = from; d <= to; d = addCalendarDays(d, 1)) days.push(d);
  let forecastOk = false;
  for (const day of days) {
    const forecast = await tushareQuery({ token, api: "forecast", params: { ann_date: dateToYmd(day) }, fields: "ts_code,ann_date,type", cache });
    if (!forecast.ok) {
      if (forecast.fail === "PERMISSION") return { rows, denied: true, message: forecast.message, sources };
      continue;
    }
    forecastOk = true;
    const mapped: { code: string; annDate: string; source: string; title: string }[] = [];
    for (const row of forecast.data) {
      const title = titleFromStructuredAnnouncement("forecast", { type: row.type == null ? null : String(row.type) });
      const annDate = ymdToDate(row.ann_date) ?? day;
      if (!title) continue;
      mapped.push({ code: String(row.ts_code ?? ""), annDate, source: "forecast", title });
    }
    rows += await upsertAnnouncements(mapped);
  }
  if (forecastOk) sources.push("forecast");
  return { rows, denied: false, sources };
}

export interface B0PrefetchResult {
  ok: boolean;
  basics: number;
  limits: number;
  announcements: number;
  message: string;
}

export async function prefetchB0Aux(userId: number, opts?: { tradingLookback?: number; announcementLookbackDays?: number; forceToday?: boolean; token?: string }): Promise<B0PrefetchResult> {
  const token = opts?.token ?? await readCredential(userId, true, "tushare");
  if (!token) return { ok: true, basics: 0, limits: 0, announcements: 0, message: "未配置或未授权后台 Tushare，B0 估值/涨跌停/公告将按中性处理" };
  const cache = mysqlTushareCache();
  const today = shDate(Date.now());
  const store = createStore();
  let tradingDays: string[] = [];
  try {
    tradingDays = (await store.tradingDays(addCalendarDays(today, -((opts?.tradingLookback ?? 20) + 10)), addCalendarDays(today, opts?.forceToday ? 0 : -1))).slice(-(opts?.tradingLookback ?? 20));
  } catch {
    tradingDays = [];
  }
  if (opts?.forceToday && !tradingDays.includes(today)) {
    try { if (await store.isTradingDay(today)) tradingDays = [...tradingDays, today]; } catch { /* calendar may be empty */ }
  }
  const basics = await syncDailyBasics(token, tradingDays, cache, !!opts?.forceToday && tradingDays.includes(today));
  if (basics.denied) {
    await setCapability(userId, "daily_basic", false, basics.message ?? "daily_basic 无权限");
    return { ok: true, basics: basics.rows, limits: 0, announcements: 0, message: basics.message ?? "估值接口无权限" };
  }
  if (basics.message && !basics.rows) return { ok: false, basics: 0, limits: 0, announcements: 0, message: basics.message };
  await setCapability(userId, "daily_basic", true, `${basics.rows} 行 / ${basics.dates} 日`);

  const forceLimits = !!opts?.forceToday && tradingDays.includes(today);
  const limits = await syncLimitEvents(token, tradingDays, cache, forceLimits);
  if (limits.denied) {
    await setCapability(userId, "limit_list", false, limits.message ?? "limit_list_d 无权限");
  } else if (limits.message && !limits.rows && tradingDays.length) {
    await setCapability(userId, "limit_list", false, limits.message);
  } else {
    await setCapability(userId, "limit_list", true, `${limits.rows} 行 / ${limits.dates} 日`);
  }

  const annFrom = addCalendarDays(today, -(opts?.announcementLookbackDays ?? 14));
  const anns = await syncStructuredAnnouncements(token, annFrom, today, cache);
  if (anns.denied) await setCapability(userId, "announcements", false, anns.message ?? "公告接口无权限");
  else await setCapability(userId, "announcements", true, `${anns.rows} 条（${anns.sources.join("、") || "无来源"}；无全文公告，不含立案）`);

  const parts = [`估值 ${basics.rows} 行`, `涨跌停 ${limits.rows} 行`, `结构化公告 ${anns.rows} 条`];
  if (limits.message && limits.denied) parts.push(`涨跌停：${limits.message}`);
  if (anns.message) parts.push(anns.message);
  return { ok: !basics.message || basics.rows > 0, basics: basics.rows, limits: limits.rows, announcements: anns.rows, message: parts.join("，") };
}

