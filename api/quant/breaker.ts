import type { PositionMode } from "@contracts/quant";
import { POSITION_MODES } from "@contracts/quant";
import { annualizedReturn, maxDrawdown } from "./metrics";

export type BreakerStatus = "RISK_OFF" | "RISK_REDUCE" | "NORMAL";

export interface BreakerInput {
  /** Auction trimmed mean, in percent. -0.63 means -0.63%. */
  tm: number;
  /** Share of names whose auction gap is negative. 0.716 means 71.6%. */
  downRatio: number;
  /** Internal regime key. 大跌 is 竞价极端偏弱. 下跌 and 大跌 both count as weak. */
  regime: string;
}

export interface MarketBreaker extends BreakerInput {
  status: BreakerStatus;
  reason: string;
}

const MODES = new Set<string>(POSITION_MODES);

export function downRatio(gaps: number[]): number {
  if (!gaps.length) return 0;
  return gaps.filter((gap) => gap < 0).length / gaps.length;
}

/**
 * Live Alpha-X breaker. RISK_OFF is checked before RISK_REDUCE.
 * 竞价极端偏弱 is internal 大跌. 偏弱 is 下跌, and 大跌 also counts as weak.
 */
function normalizeBreakerStatus(value: string | null | undefined): BreakerStatus | null {
  if (value === "RISK_OFF" || value === "RISK_REDUCE" || value === "NORMAL") return value;
  return null;
}

/**
 * Same TM and down share as the regime source. When the public regime payload includes
 * circuit_breaker_status, that status wins over the local thresholds.
 */
export function alignBreaker(input: BreakerInput & { platformStatus?: string | null; platformReason?: string | null }): MarketBreaker {
  const computed = marketBreaker({ tm: input.tm, downRatio: input.downRatio, regime: input.regime });
  const status = normalizeBreakerStatus(input.platformStatus);
  if (!status) return computed;
  if (status === computed.status) return { ...computed, reason: input.platformReason || computed.reason };
  return { ...computed, status, reason: input.platformReason || `平台 circuit_breaker_status=${status}。本地计算为 ${computed.status}（${computed.reason}）` };
}

export function marketBreaker(input: BreakerInput): MarketBreaker {
  const { tm, downRatio: ratio, regime } = input;
  const pct = `${tm.toFixed(2)}%`;
  const down = `${(ratio * 100).toFixed(1)}%`;
  if (tm <= -1.5) return { ...input, status: "RISK_OFF", reason: `TM ${pct} ≤ -1.5%，避险` };
  if (tm <= -0.8 && ratio >= 0.7) return { ...input, status: "RISK_OFF", reason: `TM ${pct} ≤ -0.8% 且下跌占比 ${down} ≥ 70%，避险` };
  if (regime === "大跌" && tm <= -1) return { ...input, status: "RISK_OFF", reason: `大跌（竞价极端偏弱）且 TM ${pct} ≤ -1.0%，避险` };
  if (tm <= -0.5 && ratio >= 0.6) return { ...input, status: "RISK_REDUCE", reason: `TM ${pct} ≤ -0.5% 且下跌占比 ${down} ≥ 60%，收缩` };
  if ((regime === "下跌" || regime === "大跌") && tm <= -0.3) return { ...input, status: "RISK_REDUCE", reason: `${regime}（偏弱）且 TM ${pct} ≤ -0.3%，收缩` };
  return { ...input, status: "NORMAL", reason: `TM ${pct}，下跌占比 ${down}，环境 ${regime}，未触发避险或收缩` };
}

export function isPositionMode(value: string | null | undefined): value is PositionMode {
  return !!value && MODES.has(value);
}

/** Saved config wins. Env applies only when the saved config has no mode. Otherwise skip_both, so a deploy stops buying on breaker days. */
export function resolvePositionMode(config: { positionMode?: string | null }, envValue?: string | null): PositionMode {
  if (isPositionMode(config.positionMode)) return config.positionMode;
  if (isPositionMode(envValue)) return envValue;
  return "skip_both";
}

export function skippedEntryNote(status: BreakerStatus): string {
  return `熔断: ${status}, 不开仓`;
}

/** regimeExposure is the existing 0 / 0.3 / 0.6 / 1 ladder. skip_* does not use it. */
export function exposureForMode(mode: PositionMode, breaker: BreakerStatus, regimeExposure: number): number {
  if (mode === "skip_reduce") return breaker === "RISK_REDUCE" ? 0 : 1;
  if (mode === "skip_off") return breaker === "RISK_OFF" ? 0 : 1;
  if (mode === "skip_both") return breaker === "NORMAL" ? 1 : 0;
  if (mode === "regime_exposure") return Math.max(0, Math.min(1, regimeExposure));
  return 1;
}

export function noEntryReason(weight: number): "NO_ENTRY_BREAKER" | null {
  return weight > 0 ? null : "NO_ENTRY_BREAKER";
}

export interface ModeDay {
  date: string;
  regime: string;
  breaker: BreakerStatus;
  ret: number;
  filled: number;
  wins: number;
}

export interface SliceStat { key: string; days: number; avgNet: number; winRate: number | null }

export interface ModeSummary {
  mode: PositionMode;
  cumulative: number | null;
  annualized: number | null;
  maxDrawdown: number | null;
  winRate: number | null;
  tradeDays: number;
  byRegime: SliceStat[];
  byBreaker: SliceStat[];
}

function sliceStats(days: ModeDay[], keyOf: (day: ModeDay) => string): SliceStat[] {
  const groups = new Map<string, ModeDay[]>();
  for (const day of days) {
    const key = keyOf(day);
    const list = groups.get(key) ?? [];
    list.push(day);
    groups.set(key, list);
  }
  return [...groups].map(([key, rows]) => ({
    key,
    days: rows.length,
    avgNet: rows.reduce((sum, row) => sum + row.ret, 0) / rows.length,
    winRate: rows.length ? rows.filter((row) => row.ret > 0).length / rows.length : null,
  }));
}

export function summarizeMode(mode: PositionMode, days: ModeDay[]): ModeSummary {
  let nav = 1;
  const points = days.map((day) => {
    nav *= 1 + day.ret;
    return { date: day.date, nav };
  });
  const filled = days.reduce((sum, day) => sum + day.filled, 0);
  const wins = days.reduce((sum, day) => sum + day.wins, 0);
  return {
    mode,
    cumulative: points.length ? points[points.length - 1]!.nav - 1 : null,
    annualized: annualizedReturn(points),
    maxDrawdown: maxDrawdown(points).maxDD,
    winRate: filled ? wins / filled : null,
    tradeDays: days.filter((day) => day.filled > 0).length,
    byRegime: sliceStats(days, (day) => day.regime),
    byBreaker: sliceStats(days, (day) => day.breaker),
  };
}

export function comparisonCsv(modes: ModeSummary[]): string {
  const lines = ["mode,cumulative,annualized,maxDrawdown,winRate,tradeDays"];
  for (const mode of modes) {
    lines.push([mode.mode, num(mode.cumulative), num(mode.annualized), num(mode.maxDrawdown), num(mode.winRate), String(mode.tradeDays)].join(","));
  }
  lines.push("section,key,days,avgNet,winRate");
  for (const mode of modes) {
    for (const row of mode.byRegime) lines.push(["regime", `${mode.mode}:${row.key}`, String(row.days), num(row.avgNet), num(row.winRate)].join(","));
    for (const row of mode.byBreaker) lines.push(["breaker", `${mode.mode}:${row.key}`, String(row.days), num(row.avgNet), num(row.winRate)].join(","));
  }
  return lines.join("\n");
}

function num(value: number | null): string {
  return value == null || !Number.isFinite(value) ? "" : String(value);
}
