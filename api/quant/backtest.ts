import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { backtests, providerCapabilities } from "@db/schema";
import { C_RANKING_PINS, POSITION_MODES, type PickDTO, type PositionMode, type StrategyConfig, type StrategyId } from "@contracts/quant";
import { comparisonCsv, exposureForMode, summarizeMode, type BreakerStatus, type ModeDay } from "./breaker";
import { getDb } from "../queries/connection";
import { performanceMetrics, type WeightPoint } from "./metrics";
import { effectiveConfig } from "./services";
import { createStore, pitGuard, type DataStore, type StoreBar } from "./store";
import { decide } from "./strategy";
import { settlePosition, type PriceBar } from "./settle";
import { evaluateOpenFill, isStName, listedTradingDays } from "./tradability";
import { addCalendarDays } from "./bars";
import {
  buildIntervalSummarySnapshot,
  metricsFromBacktestResult,
  serializeIntervalSummarySnapshot,
} from "./interval-summary-snapshot";
import { shAt } from "./time";

/** B0 1.4.0. Extra per-pick facts kept in backtest decision records. Additive: code/score/weight are unchanged. */
export function decisionExtras(target: PickDTO) {
  const t0 = target.explain?.t0Parts;
  return {
    rank: target.rank, volRatio: target.volRatio ?? null, turnover: target.turnover ?? null, amount: target.amount ?? null, gap: target.gap ?? null,
    t0: t0?.t0 ?? null, t0Catalyst: t0?.catalyst ?? null, t0Safety: t0?.safety ?? null, t0Confirm: t0?.confirm ?? null,
  };
}

export interface DecisionRecord { date: string; targets: ({ code: string; score: number; weight: number } & Partial<ReturnType<typeof decisionExtras>>)[] }

const csvNum = (v: number | null | undefined) => (v == null || !Number.isFinite(v) ? "" : String(v));
/** Backtest export: one row per pick per day, now with 量比 and 换手 and the T0 sub-scores. */
export function decisionsCsv(decisions: DecisionRecord[]): string {
  const header = "date,rank,code,score,weight,量比(vol_ratio),换手(turnover),竞价额(amount),竞价涨幅(gap),t0,t0_catalyst,t0_safety,t0_confirm";
  const lines = decisions.flatMap((day) => day.targets.map((t, i) => [day.date, t.rank ?? i + 1, t.code, csvNum(t.score), csvNum(t.weight), csvNum(t.volRatio), csvNum(t.turnover), csvNum(t.amount), csvNum(t.gap), csvNum(t.t0), csvNum(t.t0Catalyst), csvNum(t.t0Safety), csvNum(t.t0Confirm)].join(",")));
  return [header, ...lines].join("\n");
}

export interface TradeSim {
  code: string;
  date: string;
  status: "filled" | "noBuy" | "nodata" | "deferred" | "stuck";
  entryPx: number | null;
  exitPx: number | null;
  exitDate: string | null;
  grossRet: number | null;
  netRet: number | null;
  fillRatio: number;
  approximate: boolean;
  reason?: string;
  /** Portfolio weight that day (0–1), when known. */
  weight?: number | null;
  /** Buy notional in CNY. */
  notional?: number | null;
  /** Buy-side auction / entry reference amount (settle buyRef). */
  auctionAmount?: number | null;
  /**
   * Sell-day bar.amount used as sell-side slippage ref (same source as settle.ts).
   * Only set when settle used the sell-day bar; null when missing / not settled.
   * Independent recalc reads this as sell_day_amount — never invent from auctionAmount for parity.
   */
  sellDayAmount?: number | null;
  /** Portfolio day_nav on the buy date (joined from daily series for export). */
  dayNav?: number | null;
}

/** Tick ledger CSV for independent recalc: includes sell_day_amount when settle had sell-day bar.amount. */
export function tradesCsv(
  trades: TradeSim[],
  daily: { date: string; nav: number }[],
): string {
  const navByDate = new Map(daily.map((d) => [d.date, d.nav]));
  const header = "date,code,status,weight,notional,auction_amount,buy_px,sell_px,sell_day_amount,exit_date,gross_ret,net_ret,fill_ratio,approximate,day_nav";
  const lines = trades.map((t) => {
    const dayNav = t.dayNav ?? navByDate.get(t.date) ?? null;
    return [
      t.date,
      t.code,
      t.status,
      csvNum(t.weight),
      csvNum(t.notional),
      csvNum(t.auctionAmount),
      csvNum(t.entryPx),
      csvNum(t.exitPx),
      // Empty cell when missing — independent recalc must mark sellRefSource=missing, not assume auction.
      csvNum(t.sellDayAmount),
      t.exitDate ?? "",
      csvNum(t.grossRet),
      csvNum(t.netRet),
      csvNum(t.fillRatio),
      t.approximate ? "1" : "0",
      csvNum(dayNav),
    ].join(",");
  });
  return [header, ...lines].join("\n");
}

/** Full daily NAV calendar (including days with final but no fills) for carry_flat alignment. */
export function dailyNavCsv(daily: { date: string; nav: number; nTargets?: number }[]): string {
  const header = "date,day_nav,n_targets";
  const lines = daily.map((d) => [d.date, csvNum(d.nav), csvNum(d.nTargets ?? null)].join(","));
  return [header, ...lines].join("\n");
}

export {
  buildIntervalSummarySnapshot,
  metricsFromBacktestResult,
  serializeIntervalSummarySnapshot,
} from "./interval-summary-snapshot";

export function resolveEntry(
  auction: { price?: number | null; amount?: number | null; preClose?: number | null } | null,
  bar: Pick<StoreBar, "open" | "amount" | "preClose"> | null,
): { price: number; amount: number | null; preClose: number | null; approximate: boolean } | null {
  if (auction?.price && auction.price > 0) {
    return { price: auction.price, amount: auction.amount ?? null, preClose: auction.preClose ?? bar?.preClose ?? null, approximate: false };
  }
  if (bar && bar.open > 0) return { price: bar.open, amount: bar.amount, preClose: bar.preClose, approximate: true };
  return null;
}

export async function simulateTrade(
  code: string,
  date: string,
  notional: number,
  store: DataStore,
  config: StrategyConfig,
  name = code,
  listDate?: string | null,
  weight?: number | null,
): Promise<TradeSim> {
  const blank = (status: TradeSim["status"], extra: Partial<TradeSim> = {}): TradeSim => ({
    code, date, status, entryPx: null, exitPx: null, exitDate: null, grossRet: null, netRet: null, fillRatio: 0, approximate: false,
    weight: weight ?? null, notional, auctionAmount: null, sellDayAmount: null, ...extra,
  });
  const calendar = await store.tradingDays(listDate && listDate > "1990-01-01" ? listDate : date, addCalendarDays(date, 30));
  const after = calendar.filter((day) => day > date).slice(0, 12);
  if (!after.length) return blank("nodata", { reason: "NO_EXIT_CALENDAR" });
  const auctionRows = await store.auction(date, { asOf: shAt(date, "23:59:59"), stage: "final", allowLate: false });
  const auction = auctionRows.find((row) => row.code === code) ?? null;
  const sameDay = await store.bar(code, date);
  const entry = resolveEntry(auction, sameDay);
  if (!entry) return blank("nodata", { reason: "NO_ENTRY" });
  const historicalName = await store.nameOn(code, date);
  const fill = evaluateOpenFill({
    code, name: historicalName ?? auction?.name ?? name, preClose: entry.preClose, open: entry.price, auctionAmount: entry.amount,
    listedTradingDays: listedTradingDays(listDate, date, calendar.includes(date) ? calendar : [date, ...calendar]),
    notional, config,
  });
  if (fill.status === "unfilled") {
    return blank("noBuy", {
      entryPx: entry.price, approximate: entry.approximate, reason: fill.reason, fillRatio: 0,
      auctionAmount: entry.amount ?? null,
    });
  }
  const bars = new Map<string, PriceBar>();
  for (const day of after) {
    const bar = await store.bar(code, day);
    if (bar) bars.set(day, { ...bar, complete: true });
  }
  const buyRef = entry.amount ?? fill.notional;
  const settled = settlePosition({
    code, isST: isStName(historicalName ?? auction?.name ?? name), buyPx: fill.buyPx, shares: fill.shares, auctionAmount: buyRef,
    cost: config.cost, tradingDaysAfter: after, bars, asOfDate: after.at(-1) ?? date, sessionComplete: true,
  });
  const status = settled.status === "settled" ? "filled" : settled.status === "nodata" ? "nodata" : settled.status === "stuck" ? "stuck" : "deferred";
  return {
    code, date, status, entryPx: fill.buyPx, exitPx: settled.sellPx, exitDate: settled.sellDate,
    grossRet: settled.grossRet, netRet: settled.netRet, fillRatio: fill.fillRatio, approximate: entry.approximate, reason: settled.reason,
    weight: weight ?? null,
    notional: fill.notional,
    auctionAmount: buyRef,
    // Only export sell-day bar amount when settle actually used the bar (not auction fallback).
    sellDayAmount: settled.sellRefFromBar ? settled.sellRefAmount : null,
  };
}

function portfolioReturn(trades: TradeSim[]): { ret: number; filled: number; wins: number } {
  const filled = trades.filter((trade) => trade.status === "filled" && trade.netRet != null);
  const accounted = trades.filter((trade) => trade.status === "filled" || trade.status === "noBuy");
  const ret = accounted.length ? accounted.reduce((sum, trade) => sum + (trade.netRet ?? 0), 0) / accounted.length : 0;
  return { ret, filled: filled.length, wins: filled.filter((trade) => (trade.netRet ?? 0) > 0).length };
}

export async function executeBacktest(userId: number, runId: string, strategyId: StrategyId, from: string, to: string, topK: 4 | 8 | 12, positionMode?: PositionMode, compareModes = false, officialCPins = false) {
  const store = createStore();
  const base = await effectiveConfig(userId, strategyId);
  // Backtest is never "official"; to reproduce the live 09:26 C path, apply C_RANKING_PINS on the saved config.
  const config = {
    ...base,
    topK,
    ...(positionMode ? { positionMode } : {}),
    ...(officialCPins && strategyId === "b0" ? { ...C_RANKING_PINS } : {}),
  };
  try {
    await getDb().update(backtests).set({ status: "running", progress: 0 }).where(eq(backtests.runId, runId));
    const [auctionCap] = await getDb().select().from(providerCapabilities).where(and(eq(providerCapabilities.userId, userId), eq(providerCapabilities.provider, "tushare"), eq(providerCapabilities.capability, "auction"))).limit(1);
    const dates = await store.calendarRange(from, to);
    const universe = new Map((await store.universe()).map((row) => [row.code, row]));
    const trades: TradeSim[] = [];
    const daily: { date: string; nav: number; nTargets: number; regime?: string; breaker?: string; exposure?: number }[] = [];
    const weightDays: WeightPoint[][] = [];
    let nav = 1;
    let approximateDays = 0;
    let noAuctionDays = 0;
    /** Calendar days without final — recorded explicitly; never given a silent 0 return. */
    const skippedNoFinalDates: string[] = [];
    const decisions = [];
    const compareDays: { date: string; regime: string; breaker: BreakerStatus; regimeExposure: number; full: { ret: number; filled: number; wins: number }; ladder: { ret: number; filled: number; wins: number } }[] = [];
    const simulateBook = async (date: string, names: { code: string; name: string }[], notional: number) => {
      if (!names.length || !(notional > 0)) return { ret: 0, filled: 0, wins: 0, trades: [] as TradeSim[] };
      const dayTrades = await Promise.all(names.map((pick) => simulateTrade(pick.code, date, notional, store, config, pick.name, universe.get(pick.code)?.listDate)));
      return { ...portfolioReturn(dayTrades), trades: dayTrades };
    };
    for (let i = 0; i < dates.length; i++) {
      const date = dates[i]!;
      const capturedAt = await store.latestCapture(date, "final", shAt(date, "23:59:59"), true);
      if (!capturedAt) {
        noAuctionDays += 1;
        skippedNoFinalDates.push(date);
        continue;
      }
      const decision = await decide(pitGuard(store, capturedAt, date), date, capturedAt, strategyId, config, false, true);
      const dayTrades = await Promise.all(decision.targets.map((pick) => pick.weight > 0
        ? simulateTrade(pick.code, date, config.capital * pick.weight, store, config, pick.name, universe.get(pick.code)?.listDate, pick.weight)
        : Promise.resolve<TradeSim>({
          code: pick.code, date, status: "noBuy", entryPx: null, exitPx: null, exitDate: null,
          grossRet: null, netRet: null, fillRatio: 0, approximate: false, reason: "NO_ENTRY_BREAKER",
          weight: pick.weight, notional: 0, auctionAmount: null, sellDayAmount: null,
        })));
      trades.push(...dayTrades);
      if (dayTrades.some((trade) => trade.approximate)) approximateDays += 1;
      const booked = portfolioReturn(dayTrades).ret;
      if (dayTrades.some((trade) => trade.status === "filled" || trade.status === "noBuy")) nav *= 1 + booked;
      const regime = decision.b0Diag?.breaker?.regime ?? decision.b0Diag?.regime?.internal;
      const breaker = decision.b0Diag?.breaker?.status;
      daily.push({ date, nav, nTargets: decision.targets.length, regime, breaker, exposure: decision.exposure });
      weightDays.push(decision.targets.map((pick) => ({ code: pick.code, weight: pick.weight })));
      decisions.push({ date, targets: decision.targets.map((target) => ({ code: target.code, score: target.score, weight: target.weight, ...decisionExtras(target) })), breaker, regime, exposure: decision.exposure });
      if (compareModes && strategyId === "b0") {
        const names = decision.targets.map((pick) => ({ code: pick.code, name: pick.name }));
        const regimeExposure = decision.b0Diag?.breaker?.regimeExposure ?? 1;
        const status = (breaker ?? "NORMAL") as BreakerStatus;
        const full = await simulateBook(date, names, names.length ? config.capital / names.length : 0);
        const ladder = regimeExposure === 0 ? { ret: 0, filled: 0, wins: 0, trades: [] as TradeSim[] }
          : Math.abs(regimeExposure - 1) < 1e-9 ? full
            : await simulateBook(date, names, names.length ? config.capital * regimeExposure / names.length : 0);
        compareDays.push({ date, regime: regime ?? "未知", breaker: status, regimeExposure, full, ladder });
      }
      if (i % 5 === 0) await getDb().update(backtests).set({ progress: (i + 1) / dates.length }).where(eq(backtests.runId, runId));
    }
    // Stamp day_nav onto trades for JSON consumers / independent recalc.
    const navByDate = new Map(daily.map((d) => [d.date, d.nav]));
    for (const trade of trades) trade.dayNav = navByDate.get(trade.date) ?? null;
    const comparison = compareDays.length ? (() => {
      const modes = POSITION_MODES.map((mode) => summarizeMode(mode, compareDays.map((day): ModeDay => {
        const exposure = exposureForMode(mode, day.breaker, day.regimeExposure);
        const source = exposure === 0 ? { ret: 0, filled: 0, wins: 0 } : mode === "regime_exposure" ? day.ladder : day.full;
        return { date: day.date, regime: day.regime, breaker: day.breaker, ret: source.ret, filled: source.filled, wins: source.wins };
      })));
      return { modes, csv: comparisonCsv(modes) };
    })() : null;
    const filled = trades.filter((trade) => trade.status === "filled" && trade.netRet != null).map((trade) => trade.netRet!);
    const perf = performanceMetrics(daily, filled, weightDays);
    const warnings = [
      "决策只用当日 09:25 之前已经可见的完整日线；买入价优先用集合竞价价。",
      "当天有竞价快照、但入选股票缺竞价价时，买入价改用当日开盘价并标成近似；不用当日最高、最低或收盘价充当买价。",
      "未成交按现金处理，不计入胜率；缺失行情的日期不记成 0 收益。",
      "证券池保留退市记录，但名称在首次同步之前无法还原当时是否为 ST。",
      "涨跌停、整手、佣金、印花税、过户费和滑点按当前策略成本模型计算。",
    ];
    if (auctionCap && !auctionCap.ok) warnings.unshift("当前 Tushare 令牌没有集合竞价权限，历史竞价只来自系统每天 09:25 自己采集的快照。权限开通后点同步即可回填，不需要改代码。");
    if (noAuctionDays) warnings.unshift(daily.length
      ? `${noAuctionDays} 个交易日没有 09:25 竞价快照，没有参与回测。`
      : `区间内 ${noAuctionDays} 个交易日都没有 09:25 竞价快照，所以没有可回测的交易日。B0 和 Q1 按竞价额、换手和量比筛选，不能拿开盘价代替；开通 Tushare 集合竞价权限后同步历史，或等每天 09:25 自动采集积累后再回测。`);
    if (approximateDays) warnings.unshift(`${approximateDays} 个交易日里有入选股票缺少竞价价，这些股票的买入价改用了当日开盘价并标成近似。`);
    if (comparison) warnings.push("五种仓位用同一批选股和同一套成本。上面的净值是这次表单选中的模式，默认 skip_both。对比表和 CSV 列出五种。");
    if (officialCPins && strategyId === "b0") warnings.unshift("本次按现行正式 C 钉死回测（合成开、粗行业加成关、竞价小额关），与正式 09:26 排序开关一致；不写 official 账本。");
    else if (strategyId === "b0") warnings.unshift("本次跟保存的影子/回测开关（默认九档权重分）。若要复现正式 09:26，请勾选「按现行正式 C 钉死回测」。");
    /** Eligible trading days that had final snapshots (for carry_flat / independent recalc calendar). */
    const calendarDates = daily.map((d) => d.date);
    const metrics = {
      days: daily.length, trades: filled.length, noAuctionDays,
      nodata: trades.filter((trade) => trade.status === "nodata").length,
      noBuy: trades.filter((trade) => trade.status === "noBuy").length,
      deferred: trades.filter((trade) => trade.status === "deferred" || trade.status === "stuck").length,
      winRateTrade: perf.winRate, avgNetTrade: perf.avgNet, totalReturn: perf.totalReturn,
      maxDD: perf.maxDD, sharpe: perf.sharpe, annualized: perf.annualized, turnover: perf.turnover,
    };
    const intervalSummarySnapshot = buildIntervalSummarySnapshot({
      strategyFamily: strategyId,
      from,
      to,
      emptyDayPolicy: "platform_nav",
      metrics: metricsFromBacktestResult({
        metrics,
        trades,
        skippedNoFinalDates,
      }),
      extraNotes: [
        `noAuctionDays=${noAuctionDays}（无 final 的交易日未参与回测）`,
        "productionParityClaim=false：导出快照不等于已与 生产环境长区间对上",
      ],
    });
    const result = {
      runId, strategyId, from, to, config, officialCPins: officialCPins && strategyId === "b0", warnings, daily, trades, decisions, comparison,
      decisionsCsv: decisionsCsv(decisions),
      tradesCsv: tradesCsv(trades, daily),
      dailyNavCsv: dailyNavCsv(daily),
      intervalSummarySnapshot,
      intervalSummarySnapshotJson: serializeIntervalSummarySnapshot(intervalSummarySnapshot),
      calendarDates,
      skippedNoFinalDates,
      metrics,
    };
    await getDb().update(backtests).set({ status: "done", progress: 1, result: JSON.stringify(result), finishedAt: Date.now() }).where(eq(backtests.runId, runId));
  } catch (error) {
    await getDb().update(backtests).set({ status: "failed", error: error instanceof Error ? error.message : "回测失败", finishedAt: Date.now() }).where(eq(backtests.runId, runId));
  }
}

export async function queueBacktest(userId: number, strategyId: StrategyId, from: string, to: string, topK: 4 | 8 | 12, positionMode?: PositionMode, compareModes = false, officialCPins = false) {
  const runId = randomUUID();
  const config = { strategyId, from, to, topK, positionMode: positionMode ?? null, compareModes, officialCPins: officialCPins && strategyId === "b0" };
  await getDb().insert(backtests).values({ runId, userId, strategyId, fromDate: from, toDate: to, status: "queued", progress: 0, config: JSON.stringify(config), createdAt: Date.now() });
  void executeBacktest(userId, runId, strategyId, from, to, topK, positionMode, compareModes, officialCPins && strategyId === "b0");
  return { runId, status: "queued" as const };
}

export async function ownedBacktest(userId: number, runId: string) {
  const [row] = await getDb().select().from(backtests).where(and(eq(backtests.userId, userId), eq(backtests.runId, runId))).limit(1);
  return row;
}
