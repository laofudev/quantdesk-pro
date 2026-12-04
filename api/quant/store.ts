import { and, asc, desc, eq, gte, inArray, lt, lte, ne } from "drizzle-orm";
import { announcements, auctionSnapshots, dailyBars, dailyBasics, finance, limitEvents, nameHistory, securities, tradingDays } from "@db/schema";
import { getDb } from "../queries/connection";
import { meanOfPositive } from "./b0-align";
import { addCalendarDays } from "./bars";
import { resolvePreferredFinalCapture } from "./auction-tushare";
import { remapStoredAuction } from "./fuyao";

export class LookaheadError extends Error { constructor(message: string) { super(message); this.name = "LookaheadError"; } }
export class CalendarGapError extends Error {}
export interface StoreBar { date: string; open: number; high: number; low: number; close: number; preClose: number | null; volume: number; amount: number | null }
export interface StoreAuction {
  code: string; name: string | null; gap: number | null; price: number | null; volume: number | null; amount: number | null;
  /** (A) 当日量比. Not (B) 竞价量比. */
  volRatio: number | null; turnover: number | null; floatMcap: number | null; preClose: number | null; capturedAt: number; late: boolean;
  auctionHigh?: number | null; auctionLow?: number | null; auctionVwap?: number | null;
  /** (B) 今日竞价量 ÷ 近 5 日均竞价量. Filled at decision time, not stored as a column. */
  auctionVolRatio5d?: number | null;
}
export interface StoreFinance { report: string; annDate: string; roe: number | null; yoyProfit: number | null; yoyRevenue: number | null; netMargin: number | null; debtRatio: number | null }
export interface StoreValuation { date: string; pe: number | null; pb: number | null; totalMcap: number | null }
/** T-1 session. turnover is a fraction. amount is yuan from daily bars. pe/peTtm stay null when Tushare left them empty. */
export interface PriorDayFact { date: string; turnover: number | null; amount: number | null; pe: number | null; peTtm: number | null; pb: number | null; totalMcap: number | null; basicsPresent: boolean; amountSession?: "prev" | "earlier" | "missing" }
export interface StoreLimitContext { prevTradingDay: string | null; prevLimitUp: Set<string>; streak: Map<string, number>; available: boolean }
export interface StoreAnnouncement { title: string; annDate: string; source: string }
export interface DataStore {
  isTradingDay(date: string): Promise<boolean>;
  calendarRange(from: string, to: string): Promise<string[]>;
  tradingDays(from: string, to: string): Promise<string[]>;
  nextTradingDay(date: string): Promise<string | null>;
  universe(): Promise<(typeof securities.$inferSelect)[]>;
  bars(code: string, opts: { endExclusive: string; n: number }): Promise<StoreBar[]>;
  bar(code: string, date: string): Promise<StoreBar | null>;
  auction(date: string, opts: { asOf: number; stage: "live" | "final"; allowLate?: boolean; capturedAt?: number }): Promise<StoreAuction[]>;
  latestCapture(date: string, stage: "live" | "final", asOf: number, allowLate?: boolean): Promise<number | null>;
  financeFor(codes: string[], asOfDate: string): Promise<Map<string, StoreFinance>>;
  valuationsFor?(codes: string[], asOfDate: string): Promise<Map<string, StoreValuation>>;
  /** Exactly the previous trading day. Official, shadow and backtest all read this, not a later close. */
  priorDayFacts?(codes: string[], asOfDate: string): Promise<{ date: string | null; rows: Map<string, PriorDayFact> }>;
  limitContext?(asOfDate: string): Promise<StoreLimitContext>;
  announcementsFor?(codes: string[], asOfDate: string, asOfMs: number): Promise<Map<string, StoreAnnouncement[]>>;
  nameOn(code: string, date: string): Promise<string | null>;
  /** Mean daily volume (shares) over the last `n` complete raw bars before `endExclusive`, one query for many codes. */
  avgDailyVolume?(codes: string[], opts: { endExclusive: string; n: number }): Promise<Map<string, number>>;
  /** Mean opening-auction volume over up to `n` prior sessions. Used only for (B) 竞价量比. */
  avgAuctionVolume?(codes: string[], opts: { endExclusive: string; n: number }): Promise<Map<string, number>>;
}
export function createStore(): DataStore {
  const db = getDb();
  return {
    async isTradingDay(date) { return !!(await db.select({ date: tradingDays.date }).from(tradingDays).where(eq(tradingDays.date, date)).limit(1))[0]; },
    async calendarRange(from, to) {
      const rows = await db.select().from(tradingDays).where(and(lte(tradingDays.date, to), ne(tradingDays.date, ""))).orderBy(asc(tradingDays.date));
      const filtered = rows.map((r) => r.date).filter((d) => d >= from && d <= to);
      if (!filtered.length) throw new CalendarGapError("所选区间没有可用交易日历，请先同步");
      return filtered;
    },
    async tradingDays(from, to) {
      const rows = await db.select({ date: tradingDays.date }).from(tradingDays).where(and(gte(tradingDays.date, from), lte(tradingDays.date, to))).orderBy(asc(tradingDays.date));
      return rows.map((row) => row.date);
    },
    async nextTradingDay(date) { const rows = (await db.select().from(tradingDays).orderBy(asc(tradingDays.date))).map((r) => r.date); return rows.find((d) => d > date) ?? null; },
    async universe() { return db.select().from(securities); },
    async bars(code, opts) {
      const rows = await db.select().from(dailyBars).where(and(eq(dailyBars.code, code), lt(dailyBars.date, opts.endExclusive), eq(dailyBars.adjust, "raw"), eq(dailyBars.complete, true))).orderBy(desc(dailyBars.date)).limit(opts.n);
      return rows.reverse().map((r) => ({ date: r.date, open: r.open, high: r.high, low: r.low, close: r.close, preClose: r.preClose, volume: r.volume, amount: r.amount }));
    },
    async bar(code, date) {
      const rows = await db.select().from(dailyBars).where(and(eq(dailyBars.code, code), eq(dailyBars.date, date), eq(dailyBars.adjust, "raw"), eq(dailyBars.complete, true))).limit(1);
      const r = rows[0]; return r ? { date: r.date, open: r.open, high: r.high, low: r.low, close: r.close, preClose: r.preClose, volume: r.volume, amount: r.amount } : null;
    },
    async financeFor(codes, asOfDate) {
      const out = new Map<string, StoreFinance>();
      if (!codes.length) return out;
      const rows = await db.select().from(finance).where(and(inArray(finance.code, codes), lt(finance.annDate, asOfDate)));
      for (const row of rows) {
        const current = out.get(row.code);
        if (!current || row.report > current.report || (row.report === current.report && row.annDate > current.annDate)) {
          out.set(row.code, { report: row.report, annDate: row.annDate, roe: row.roe, yoyProfit: row.yoyProfit, yoyRevenue: row.yoyRevenue, netMargin: row.netMargin, debtRatio: row.debtRatio });
        }
      }
      return out;
    },
    async avgDailyVolume(codes, opts) {
      const out = new Map<string, number>();
      if (!codes.length) return out;
      const days = (await db.select({ date: tradingDays.date }).from(tradingDays).where(lt(tradingDays.date, opts.endExclusive)).orderBy(desc(tradingDays.date)).limit(opts.n)).map((r) => r.date);
      if (!days.length) return out;
      for (let i = 0; i < codes.length; i += 1000) {
        const rows = await db.select({ code: dailyBars.code, volume: dailyBars.volume }).from(dailyBars).where(and(inArray(dailyBars.code, codes.slice(i, i + 1000)), inArray(dailyBars.date, days), eq(dailyBars.adjust, "raw"), eq(dailyBars.complete, true)));
        const acc = new Map<string, { sum: number; n: number }>();
        for (const r of rows) { if (!(r.volume > 0)) continue; const a = acc.get(r.code) ?? { sum: 0, n: 0 }; a.sum += r.volume; a.n++; acc.set(r.code, a); }
        for (const [code, a] of acc) if (a.n >= Math.min(3, opts.n)) out.set(code, a.sum / a.n);
      }
      return out;
    },
    async avgAuctionVolume(codes, opts) {
      const out = new Map<string, number>();
      if (!codes.length) return out;
      const days = (await db.select({ date: tradingDays.date }).from(tradingDays).where(lt(tradingDays.date, opts.endExclusive)).orderBy(desc(tradingDays.date)).limit(opts.n)).map((r) => r.date);
      if (!days.length) return out;
      for (let i = 0; i < codes.length; i += 500) {
        const rows = await db.select({
          code: auctionSnapshots.code, date: auctionSnapshots.date, volume: auctionSnapshots.volume, capturedAt: auctionSnapshots.capturedAt,
        }).from(auctionSnapshots).where(and(inArray(auctionSnapshots.code, codes.slice(i, i + 500)), inArray(auctionSnapshots.date, days), eq(auctionSnapshots.stage, "final")));
        const best = new Map<string, Map<string, { at: number; volume: number }>>();
        for (const row of rows) {
          if (!(row.volume != null && row.volume > 0)) continue;
          const byDate = best.get(row.code) ?? new Map<string, { at: number; volume: number }>();
          const current = byDate.get(row.date);
          if (!current || row.capturedAt >= current.at) byDate.set(row.date, { at: row.capturedAt, volume: row.volume });
          best.set(row.code, byDate);
        }
        for (const [code, byDate] of best) {
          // Days with no positive final print are absent from byDate, not averaged in as zero.
          const avg = meanOfPositive([...byDate.values()].map((item) => item.volume), Math.min(3, opts.n));
          if (avg == null) continue;
          out.set(code, avg);
        }
      }
      return out;
    },

    async valuationsFor(codes, asOfDate) {
      const out = new Map<string, StoreValuation>();
      if (!codes.length) return out;
      for (let i = 0; i < codes.length; i += 1000) {
        const rows = await db.select().from(dailyBasics).where(and(inArray(dailyBasics.code, codes.slice(i, i + 1000)), lt(dailyBasics.date, asOfDate)));
        for (const row of rows) {
          const cur = out.get(row.code);
          if (!cur || row.date > cur.date) out.set(row.code, { date: row.date, pe: row.peTtm ?? row.pe, pb: row.pb, totalMcap: row.totalMv });
        }
      }
      return out;
    },
    async priorDayFacts(codes, asOfDate) {
      const empty = { date: null as string | null, rows: new Map<string, PriorDayFact>() };
      const [prev] = await db.select({ date: tradingDays.date }).from(tradingDays).where(lt(tradingDays.date, asOfDate)).orderBy(desc(tradingDays.date)).limit(1);
      if (!prev) return empty;
      const rows = new Map<string, PriorDayFact>();
      const ensure = (code: string) => {
        const current = rows.get(code);
        if (current) return current;
        const created: PriorDayFact = { date: prev.date, turnover: null, amount: null, pe: null, peTtm: null, pb: null, totalMcap: null, basicsPresent: false, amountSession: "missing" };
        rows.set(code, created);
        return created;
      };
      for (let i = 0; i < codes.length; i += 1000) {
        const chunk = codes.slice(i, i + 1000);
        if (!chunk.length) continue;
        const basics = await db.select().from(dailyBasics).where(and(inArray(dailyBasics.code, chunk), eq(dailyBasics.date, prev.date)));
        for (const row of basics) {
          const fact = ensure(row.code);
          fact.basicsPresent = true;
          fact.pe = row.pe;
          fact.peTtm = row.peTtm;
          fact.pb = row.pb;
          fact.totalMcap = row.totalMv;
          fact.turnover = row.turnoverRate;
        }
        const lookback = addCalendarDays(prev.date, -7);
        const bars = await db.select({ code: dailyBars.code, date: dailyBars.date, amount: dailyBars.amount }).from(dailyBars).where(and(inArray(dailyBars.code, chunk), gte(dailyBars.date, lookback), lte(dailyBars.date, prev.date), eq(dailyBars.adjust, "raw")));
        const exact = new Map<string, number>();
        const earlier = new Map<string, { date: string; amount: number }>();
        for (const bar of bars) {
          if (bar.amount == null || !(bar.amount > 0)) continue;
          if (bar.date === prev.date) {
            exact.set(bar.code, bar.amount);
            continue;
          }
          const prevHit = earlier.get(bar.code);
          if (!prevHit || bar.date > prevHit.date) earlier.set(bar.code, { date: bar.date, amount: bar.amount });
        }
        for (const code of chunk) {
          const fact = ensure(code);
          const today = exact.get(code);
          if (today != null) {
            fact.amount = today;
            fact.amountSession = "prev";
            continue;
          }
          const older = earlier.get(code);
          if (older) {
            fact.amount = older.amount;
            fact.amountSession = "earlier";
          }
        }
      }
      return { date: prev.date, rows };
    },
    async limitContext(asOfDate) {
      const empty: StoreLimitContext = { prevTradingDay: null, prevLimitUp: new Set(), streak: new Map(), available: false };
      const [prev] = await db.select({ date: tradingDays.date }).from(tradingDays).where(lt(tradingDays.date, asOfDate)).orderBy(desc(tradingDays.date)).limit(1);
      if (!prev) return empty;
      const rows = await db.select().from(limitEvents).where(eq(limitEvents.date, prev.date));
      const prevLimitUp = new Set<string>();
      const streak = new Map<string, number>();
      for (const row of rows) {
        if (row.kind === "U") {
          prevLimitUp.add(row.code);
          streak.set(row.code, row.limitTimes && row.limitTimes > 0 ? row.limitTimes : 1);
        }
      }
      return { prevTradingDay: prev.date, prevLimitUp, streak, available: rows.length > 0 };
    },
    async announcementsFor(codes, asOfDate, asOfMs) {
      const out = new Map<string, StoreAnnouncement[]>();
      if (!codes.length) return out;
      const fromDate = new Date(Date.parse(`${asOfDate}T12:00:00+08:00`) - 14 * 86_400_000).toLocaleString("sv-SE", { timeZone: "Asia/Shanghai" }).slice(0, 10);
      for (let i = 0; i < codes.length; i += 1000) {
        const rows = await db.select().from(announcements).where(and(inArray(announcements.code, codes.slice(i, i + 1000)), gte(announcements.annDate, fromDate), lte(announcements.annDate, asOfDate)));
        for (const row of rows) {
          const sameDay = row.annDate === asOfDate;
          if (sameDay && row.fetchedAt > asOfMs) continue;
          const list = out.get(row.code) ?? [];
          list.push({ title: row.title, annDate: row.annDate, source: row.source });
          out.set(row.code, list);
        }
      }
      return out;
    },
    async nameOn(code, date) {
      const [row] = await db.select().from(nameHistory).where(and(eq(nameHistory.code, code), lte(nameHistory.validFrom, date))).orderBy(desc(nameHistory.validFrom)).limit(1);
      return row?.name ?? null;
    },
    async latestCapture(date, stage, asOf, allowLate = false) {
      if (stage === "final") {
        const tape = await resolvePreferredFinalCapture(date, { asOf, allowLate });
        return tape?.capturedAt ?? null;
      }
      const visibility = allowLate ? lte(auctionSnapshots.capturedAt, asOf) : and(lte(auctionSnapshots.capturedAt, asOf), eq(auctionSnapshots.late, false));
      const rows = await db.select({ capturedAt: auctionSnapshots.capturedAt }).from(auctionSnapshots).where(and(eq(auctionSnapshots.date, date), eq(auctionSnapshots.stage, stage), visibility)).orderBy(desc(auctionSnapshots.capturedAt)).limit(1);
      return rows[0]?.capturedAt ?? null;
    },
    async auction(date, opts) {
      if (opts.stage === "final") {
        const capturedAt = opts.capturedAt ?? (await resolvePreferredFinalCapture(date, { asOf: opts.asOf, allowLate: opts.allowLate, preferCapturedAt: opts.capturedAt }))?.capturedAt;
        if (!capturedAt || capturedAt > opts.asOf) return [];
        const rows = await db.select().from(auctionSnapshots).where(and(eq(auctionSnapshots.date, date), eq(auctionSnapshots.stage, "final"), eq(auctionSnapshots.capturedAt, capturedAt)));
        return rows.filter((r) => r.capturedAt <= opts.asOf && (opts.allowLate || !r.late)).map(remapStoredAuction);
      }
      const visibility = opts.allowLate ? lte(auctionSnapshots.capturedAt, opts.asOf) : and(lte(auctionSnapshots.capturedAt, opts.asOf), eq(auctionSnapshots.late, false));
      const captures = await db.select({ capturedAt: auctionSnapshots.capturedAt }).from(auctionSnapshots).where(and(eq(auctionSnapshots.date, date), eq(auctionSnapshots.stage, opts.stage), visibility)).orderBy(desc(auctionSnapshots.capturedAt)).limit(1);
      const capturedAt = captures[0]?.capturedAt;
      if (!capturedAt) return [];
      const rows = await db.select().from(auctionSnapshots).where(and(eq(auctionSnapshots.date, date), eq(auctionSnapshots.stage, opts.stage), eq(auctionSnapshots.capturedAt, capturedAt), visibility));
      return rows.map((r) => ({ code: r.code, name: r.name, gap: r.gap, price: r.price, volume: r.volume, amount: r.amount, volRatio: r.volRatio, turnover: r.turnover, floatMcap: r.floatMcap, preClose: r.preClose, capturedAt: r.capturedAt, late: r.late, auctionHigh: r.auctionHigh, auctionLow: r.auctionLow, auctionVwap: r.auctionVwap }));
    },
  };
}
export function pitGuard(store: DataStore, decisionAsOf: number, decisionDate: string): DataStore {
  return {
    ...store,
    bars(code, opts) { if (opts.endExclusive > decisionDate) throw new LookaheadError(`日线读取越过决策日 ${decisionDate}`); return store.bars(code, opts); },
    avgDailyVolume: store.avgDailyVolume ? (codes, opts) => { if (opts.endExclusive > decisionDate) throw new LookaheadError(`日线读取越过决策日 ${decisionDate}`); return store.avgDailyVolume!(codes, opts); } : undefined,
    avgAuctionVolume: store.avgAuctionVolume ? (codes, opts) => { if (opts.endExclusive > decisionDate) throw new LookaheadError(`竞价量读取越过决策日 ${decisionDate}`); return store.avgAuctionVolume!(codes, opts); } : undefined,
    financeFor(codes, asOfDate) { if (asOfDate > decisionDate) throw new LookaheadError(`财务读取越过决策日 ${decisionDate}`); return store.financeFor(codes, asOfDate); },
    valuationsFor: store.valuationsFor ? (codes, asOfDate) => { if (asOfDate > decisionDate) throw new LookaheadError(`估值读取越过决策日 ${decisionDate}`); return store.valuationsFor!(codes, asOfDate); } : undefined,
    priorDayFacts: store.priorDayFacts ? (codes, asOfDate) => { if (asOfDate > decisionDate) throw new LookaheadError(`昨收读取越过决策日 ${decisionDate}`); return store.priorDayFacts!(codes, asOfDate); } : undefined,
    limitContext: store.limitContext ? (asOfDate) => { if (asOfDate > decisionDate) throw new LookaheadError(`涨跌停读取越过决策日 ${decisionDate}`); return store.limitContext!(asOfDate); } : undefined,
    announcementsFor: store.announcementsFor ? (codes, asOfDate, asOfMs) => { if (asOfDate > decisionDate || asOfMs > decisionAsOf) throw new LookaheadError(`公告读取越过决策时点`); return store.announcementsFor!(codes, asOfDate, asOfMs); } : undefined,
    auction(date, opts) { if (opts.asOf > decisionAsOf) throw new LookaheadError("竞价读取越过决策时点"); return store.auction(date, opts); },
    latestCapture(date, stage, asOf, allowLate = false) { if (asOf > decisionAsOf) throw new LookaheadError("快照读取越过决策时点"); return store.latestCapture(date, stage, asOf, allowLate); },
  };
}
