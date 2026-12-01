/**
 * 指标推导层：把扶摇原始数据换算成引擎需要的标准指标
 *
 * 扶摇快照/竞价/K 线没有直接给出「量比」「换手率」「60 日涨幅」，
 * 本模块统一推导，避免各处口径不一致。
 */
import type { KlineBar, Quote } from "@/lib/types";

/** A 股每日交易分钟数（9:30-11:30 + 13:00-15:00 = 240 分钟） */
const TRADING_MINUTES = 240;

/** 已开盘的累计分钟数（用于量比的时间折算） */
export function elapsedTradingMinutes(now = new Date()): number {
  const d = new Date(now.getTime() + 8 * 3600 * 1000);
  const h = d.getUTCHours();
  const m = d.getUTCMinutes();
  const mins = h * 60 + m;
  if (mins <= 555) return 0;          // 09:15 前
  if (mins <= 570) return mins - 555; // 集合竞价
  if (mins <= 690) return 15 + (mins - 570); // 上午 09:30-11:30
  if (mins <= 780) return 120;        // 午休
  if (mins <= 900) return 120 + (mins - 780); // 下午 13:00-15:00
  return TRADING_MINUTES;
}

/**
 * 量比 = 当日每分钟平均成交量 ÷ 过去 5 日每分钟平均成交量
 * 早盘按已开盘分钟数折算（与同花顺口径一致）。
 */
export function deriveVolumeRatio(
  currentVolume: number,
  kline: KlineBar[] | undefined,
  now = new Date()
): number {
  if (!kline || kline.length < 5 || currentVolume <= 0) return 0;
  const recent = kline.slice(-5);
  const avgVol = recent.reduce((s, b) => s + b.volume, 0) / recent.length;
  if (avgVol <= 0) return 0;
  const elapsed = Math.max(elapsedTradingMinutes(now), 1);
  const currentPerMin = currentVolume / elapsed;
  const avgPerMin = avgVol / TRADING_MINUTES;
  if (avgPerMin <= 0) return 0;
  return currentPerMin / avgPerMin;
}

/** 近 N 日涨幅 %（基于收盘价） */
export function derivePeriodReturn(kline: KlineBar[] | undefined, days: number): number | undefined {
  if (!kline || kline.length < days) return undefined;
  const base = kline[kline.length - days].close;
  if (base <= 0) return undefined;
  const last = kline[kline.length - 1].close;
  return (last / base - 1) * 100;
}

/** 换手率 %（成交额 / 流通市值） */
export function deriveTurnover(amount: number, floatMcap: number | undefined): number {
  if (!floatMcap || floatMcap <= 0) return 0;
  return (amount / floatMcap) * 100;
}

/** 振幅 %（最高 - 最低）/ 昨收 */
export function deriveAmplitude(high: number, low: number, preClose: number): number {
  if (preClose <= 0) return 0;
  return ((high - low) / preClose) * 100;
}

/**
 * 资金强度代理（替代原 Tushare 主力净流入，纯扶摇口径）：
 * - volumeExpansion：近 3 日均额 ÷ 前 2 日均额（量能扩张倍数）
 * - grabRankPct：竞价抢筹金额全市场分位（0~1，越小越强）
 * - streak：连板高度
 */
export interface CapitalProxy {
  volumeExpansion?: number;
  grabRankPct?: number;
  streak?: number;
}

/** 由 K 线推导近 3 日 / 前 2 日成交额扩张倍数 */
export function deriveVolumeExpansion(kline: KlineBar[] | undefined): number | undefined {
  if (!kline || kline.length < 5) return undefined;
  const tail = kline.slice(-5);
  const recent3 = tail.slice(-3);
  const prev2 = tail.slice(0, 2);
  const avg = (arr: KlineBar[]) => arr.reduce((s, b) => s + (b.amount ?? 0), 0) / arr.length;
  const a3 = avg(recent3);
  const a2 = avg(prev2);
  if (a2 <= 0) return undefined;
  return a3 / a2;
}

/** 竞价抢筹金额分位（0~1，越小越靠前） */
export function rankPctByAmount(amounts: Map<string, number>): Map<string, number> {
  const out = new Map<string, number>();
  const ranked = Array.from(amounts.entries())
    .filter(([, v]) => v > 0)
    .sort((a, b) => b[1] - a[1]);
  ranked.forEach(([code], i) => out.set(code, (i + 1) / ranked.length));
  return out;
}

/** 供 UI 展示的快照辅助指标 */
export function snapshotMetrics(q: Quote): { turnover: number; amplitude: number } {
  return {
    turnover: q.turnover,
    amplitude: q.amplitude,
  };
}
