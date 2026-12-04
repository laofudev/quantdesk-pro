import type { DataStore, StoreAuction, StoreBar, PriorDayFact } from "../store";
import { shAt } from "../time";

/** Test-only deterministic in-memory DataStore. No database, no network. */
export const FIXTURE_DATE = "2026-12-02";
export const FIXTURE_ASOF = shAt(FIXTURE_DATE, "09:26:00");

function rng(seed: number) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 2 ** 32; };
}
const INDUSTRIES = ["电力设备", "元器件", "铅锌", "影视音像", "软件服务", "半导体", "化工原料", "汽车配件", "医疗保健", "通信设备", "石油开采", "银行"];

export function buildMemStore(opts: { n?: number; seed?: number; auctionAmount?: number } = {}): DataStore {
  const n = opts.n ?? 160; const rand = rng(opts.seed ?? 20261202);
  const days: string[] = [];
  for (let i = 0; i < 260; i++) { const d = new Date(Date.UTC(2026, 11, 1) - i * 86400_000); if (d.getUTCDay() % 6 !== 0) days.unshift(d.toISOString().slice(0, 10)); }
  const prior = days.filter((d) => d < FIXTURE_DATE);
  const secs = Array.from({ length: n }, (_, i) => {
    const code = `${i % 3 === 0 ? "60" : i % 3 === 1 ? "00" : "30"}${String(1000 + i).padStart(4, "0")}.${i % 3 === 0 ? "SH" : "SZ"}`;
    return { code, name: `测试${i}`, exchange: i % 3 === 0 ? "SSE" : "SZSE", board: i % 3 === 0 ? "SH_MAIN" : i % 3 === 1 ? "SZ_MAIN" : "CHINEXT", industry: INDUSTRIES[i % INDUSTRIES.length]!, listDate: "2015-01-01", delistDate: null, updatedAt: 0 };
  });
  const bars = new Map<string, StoreBar[]>();
  const auction: StoreAuction[] = [];
  const priorFacts = new Map<string, PriorDayFact>();
  secs.forEach((s) => {
    let px = 5 + rand() * 60; const list: StoreBar[] = [];
    for (const d of prior.slice(-250)) {
      const ch = (rand() - 0.48) * 0.05; const open = px; const close = px * (1 + ch);
      const amount = (8 + rand() * 120) * 1e6;
      list.push({ date: d, open, high: Math.max(open, close) * 1.01, low: Math.min(open, close) * 0.99, close, preClose: px, volume: amount / close, amount });
      px = close;
    }
    bars.set(s.code, list);
    const last = list.at(-1)!; const gap = (rand() - 0.35) * 0.08; const price = Math.round(last.close * (1 + gap) * 100) / 100;
    const aAmount = opts.auctionAmount ?? Math.round((3 + rand() * 70) * 1e6);
    auction.push({ code: s.code, name: s.name, gap: price / last.close - 1, price, volume: Math.round(aAmount / price), amount: aAmount, volRatio: 0.6 + rand() * 5, turnover: 0.0005 + rand() * 0.01, floatMcap: (2 + rand() * 80) * 1e9, preClose: last.close, capturedAt: FIXTURE_ASOF, late: false });
    priorFacts.set(s.code, { date: last.date, turnover: 0.001 + rand() * 0.05, amount: (6 + rand() * 90) * 1e6, pe: 8 + rand() * 40, peTtm: 8 + rand() * 40, pb: 0.8 + rand() * 4, totalMcap: (3 + rand() * 90) * 1e9, basicsPresent: true });
  });
  const clone = () => auction.map((r) => ({ ...r }));
  return {
    isTradingDay: async (d) => days.includes(d),
    calendarRange: async (a, b) => days.filter((d) => d >= a && d <= b),
    tradingDays: async (a, b) => days.filter((d) => d >= a && d <= b),
    nextTradingDay: async (d) => days.find((x) => x > d) ?? null,
    universe: async () => secs as never,
    bars: async (code, o) => (bars.get(code) ?? []).filter((b) => b.date < o.endExclusive).slice(-o.n),
    bar: async (code, d) => (bars.get(code) ?? []).find((b) => b.date === d) ?? null,
    auction: async () => clone(),
    latestCapture: async () => FIXTURE_ASOF,
    financeFor: async () => new Map(),
    valuationsFor: async () => new Map(),
    priorDayFacts: async (codes) => ({ date: prior.at(-1)!, rows: new Map(codes.flatMap((c) => priorFacts.has(c) ? [[c, priorFacts.get(c)!] as const] : [])) }),
    limitContext: async () => ({ prevTradingDay: prior.at(-1)!, prevLimitUp: new Set(), streak: new Map(), available: true }),
    announcementsFor: async () => new Map(),
    nameOn: async (code) => secs.find((s) => s.code === code)?.name ?? null,
    avgDailyVolume: async (codes) => new Map(codes.map((c) => [c, 1e6] as const)),
    avgAuctionVolume: async (codes) => new Map(codes.map((c) => [c, 2e4] as const)),
  };
}
