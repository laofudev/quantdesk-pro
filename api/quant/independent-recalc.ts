/**
 * Independent tick-by-tick recalculation from a trade ledger.
 * Rebuilds per-trade fees / net returns and portfolio NAV / drawdown / Sharpe /
 * turnover / annualized without calling the live backtest runner or any production DB.
 *
 * Chosen golden interval: B0, 2026-01-01 ～ 2026-12-02 (report §2.1).
 * Platform CSV exports (buy_px/sell_px/auction_amount/…) are supported.
 * Sell-side ref amount is never silently invented from buy-side auction amount
 * when claiming parity — missing sell refs are counted and labeled.
 */

import { createHash } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import type { CostParams } from "./cost";
import { buyCost, netReturn, sellCost } from "./cost";
import { annualizedReturn, maxDrawdown, performanceMetrics, type NavPoint, type WeightPoint } from "./metrics";

export const GOLDEN_B0_INTERVAL = {
  strategyFamily: "b0" as const,
  from: "2026-01-01",
  to: "2026-12-02",
  note: "报告选定的 B0 长区间黄金基准；本仓库夹具不含生产逐笔，不编造收益数字。",
};

/** What is still missing before we can claim parity with the platform's long B0 report. */
export const GOLDEN_B0_COMPARISON_MISSING = [
  "仓库内没有提交 B0 长区间生产导出文件（仅可在本机私有路径重算；不把生产导出文件入库）",
  "旧版平台 CSV 可能只有 auction_amount；新版 tradesCsv 含 sell_day_amount（与 settle.ts 卖出日 bar.amount 同源）。导入时无该列才标 sellRefSource=export，否则仍标 missing，不用买入竞价额假装对齐",
  "无成交日对齐需 dailyNavCsv / calendarDates；缺日历时独立净值默认只覆盖有 filled 的日子；有日历时可开 carry_flat",
  "平台现可导出 intervalSummarySnapshot（总收益/回撤/Sharpe/年化等）；有快照≠已与 生产环境长区间对上",
  "未连接生产库，也不会在本模块内编造生产收益数字",
] as const;

/** Default capital when CSV has weight but no notional (matches B0 capital 1e6). */
export const DEFAULT_EXPORT_CAPITAL = 1_000_000;

/** Default per-name notional when a backtest trade export omits both notional and weight. */
export const DEFAULT_EXPORT_NOTIONAL = 100_000;

/** Columns that may carry a true sell-side reference amount (not buy auction). */
export const SELL_REF_COLUMN_CANDIDATES = [
  "sellRefAmount",
  "sell_ref_amount",
  "sellAmount",
  "sell_amount",
  "sellDayAmount",
  "sell_day_amount",
  "sellBarAmount",
  "sell_bar_amount",
  "exitAmount",
  "exit_amount",
  "sellRef",
  "sell_ref",
] as const;

/** `bar` = research/settle sell-day bar.amount; `export` = platform CSV sell column; never invent from buy auction. */
export type SellRefSource = "export" | "missing" | "bar";

export type EmptyDayPolicy = "omit" | "carry_flat";

export interface TradeTick {
  date: string;
  code: string;
  buyPx: number;
  sellPx: number;
  /** Buy notional in CNY. */
  notional: number;
  buyRefAmount: number;
  /**
   * Sell-side reference amount for slippage tiers.
   * null when the export has no usable sell-side column — do not pretend it equals auction_amount.
   */
  sellRefAmount: number | null;
  sellRefSource: SellRefSource;
  /** Portfolio weight that day (0–1). Optional; used for turnover / notional from capital. */
  weight?: number;
  /** Platform gross_ret from export, if present (compare only). */
  platformGrossRet?: number;
  /** Platform net_ret from export, if present (compare only). */
  platformNetRet?: number;
  /** Platform day_nav from this row, if present (platform daily NAV compare only). */
  platformDayNav?: number;
}

export interface ExportedTickLedger {
  interval?: { from?: string; to?: string; strategyFamily?: string };
  source?: string;
  ticks: TradeTick[];
  /** Unique platform day_nav series extracted from rows (filled days only unless empty-day rows exist). */
  platformDaily?: NavPoint[];
  /**
   * Full eligible trading-day calendar (days with final), for carry_flat.
   * Comes from backtest result.calendarDates / dailyNavCsv — not invented.
   */
  calendarDates?: string[];
  /** True when no sell-side ref column was found in the export schema. */
  sellRefColumnAbsent?: boolean;
  capitalUsed?: number;
}

export interface RecalcTrade {
  date: string;
  code: string;
  grossRet: number;
  netRet: number;
  costBuy: number;
  costSell: number;
  notional: number;
  sellRefSource: SellRefSource;
  /** When sell ref was missing, netRet used buy auction as *assumed* sell ref — not parity. */
  sellRefAssumedFromBuyAuction: boolean;
  assumedSellRefAmount: number;
}

export interface DailyNavPoint extends NavPoint {
  /** filled = rebuilt from that day's filled net_ret mean; carry_flat = no filled, NAV held. */
  kind: "filled" | "carry_flat";
  filledCount: number;
}

export interface IndependentRecalcResult {
  trades: RecalcTrade[];
  daily: DailyNavPoint[];
  metrics: ReturnType<typeof performanceMetrics>;
  interval: typeof GOLDEN_B0_INTERVAL;
  summary: {
    filledTrades: number;
    missingSellRefTrades: number;
    sellRefPresentTrades: number;
    filledDays: number;
    carryFlatDays: number;
    emptyDayPolicy: EmptyDayPolicy;
    /** Independent NAV is rebuilt from ticks; carry_flat days are explicit flat holds, not silent 0-P&L claims. */
    emptyDayNote: string;
  };
  platformDaily?: NavPoint[];
}

function asFiniteNumber(value: unknown, field: string): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) throw new Error(`字段 ${field} 不是有效数字`);
  return n;
}

function optionalFinite(value: unknown): number | undefined {
  if (value == null || value === "") return undefined;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function pickSellRef(r: Record<string, unknown>): { amount: number | null; source: SellRefSource; column?: string } {
  for (const key of SELL_REF_COLUMN_CANDIDATES) {
    if (r[key] == null || r[key] === "") continue;
    const n = optionalFinite(r[key]);
    if (n != null && n > 0) return { amount: n, source: "export", column: key };
  }
  return { amount: null, source: "missing" };
}

function parseTick(
  row: unknown,
  index: number,
  warnings: string[],
  opts: { capital: number; sellRefColumnPresentInSchema: boolean },
): TradeTick | null {
  if (!row || typeof row !== "object") throw new Error(`ticks[${index}] 不是对象`);
  const r = row as Record<string, unknown>;
  // Backtest TradeSim / platform CSV rows: only filled with both prices become ticks.
  if (r.status != null) {
    const status = String(r.status);
    if (status !== "filled") {
      warnings.push(`跳过 trades[${index}] status=${status}（非成交）`);
      return null;
    }
    if (r.entryPx == null && r.buyPx == null && r.buy_px == null) {
      warnings.push(`跳过 trades[${index}]：无买入价`);
      return null;
    }
    if (r.exitPx == null && r.sellPx == null && r.sell_px == null) {
      warnings.push(`跳过 trades[${index}]：无卖出价`);
      return null;
    }
  }
  const date = String(r.date ?? "");
  const code = String(r.code ?? "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`ticks[${index}].date 无效`);
  if (!code) throw new Error(`ticks[${index}].code 为空`);

  const weight = optionalFinite(r.weight);
  let notional: number;
  if (r.notional != null && r.notional !== "") {
    notional = asFiniteNumber(r.notional, `ticks[${index}].notional`);
  } else if (weight != null && weight > 0) {
    notional = weight * opts.capital;
  } else {
    notional = DEFAULT_EXPORT_NOTIONAL;
    warnings.push(`ticks[${index}] 缺少 notional/weight，暂用默认 ${DEFAULT_EXPORT_NOTIONAL}`);
  }

  const buyRefRaw = r.buyRefAmount ?? r.buy_ref_amount ?? r.auctionAmount ?? r.auction_amount;
  const buyRefAmount = buyRefRaw != null && buyRefRaw !== ""
    ? asFiniteNumber(buyRefRaw, `ticks[${index}].buyRefAmount`)
    : notional;

  const sell = pickSellRef(r);
  if (sell.source === "missing") {
    if (!opts.sellRefColumnPresentInSchema) {
      // one schema-level warning is enough; per-row counted in summary
    } else {
      warnings.push(`ticks[${index}] ${code} ${date}：卖出侧参照额列存在但值为空`);
    }
  }

  const tick: TradeTick = {
    date,
    code,
    buyPx: asFiniteNumber(r.buyPx ?? r.buy_px ?? r.entryPx, `ticks[${index}].buyPx`),
    sellPx: asFiniteNumber(r.sellPx ?? r.sell_px ?? r.exitPx, `ticks[${index}].sellPx`),
    notional,
    buyRefAmount,
    sellRefAmount: sell.amount,
    sellRefSource: sell.source,
  };
  if (weight != null) tick.weight = weight;
  const platformGross = optionalFinite(r.gross_ret ?? r.grossRet);
  const platformNet = optionalFinite(r.net_ret ?? r.netRet);
  const platformDayNav = optionalFinite(r.day_nav ?? r.dayNav);
  if (platformGross != null) tick.platformGrossRet = platformGross;
  if (platformNet != null) tick.platformNetRet = platformNet;
  if (platformDayNav != null) tick.platformDayNav = platformDayNav;

  if (!(tick.buyPx > 0) || !(tick.sellPx > 0) || !(tick.notional > 0)) {
    throw new Error(`ticks[${index}] 价格或名义金额必须为正`);
  }
  return tick;
}

function schemaHasSellRefColumn(rows: Record<string, unknown>[]): boolean {
  if (!rows.length) return false;
  const keys = new Set(Object.keys(rows[0]!));
  return SELL_REF_COLUMN_CANDIDATES.some((k) => keys.has(k));
}

function extractPlatformDaily(ticks: TradeTick[]): NavPoint[] | undefined {
  const byDate = new Map<string, number>();
  for (const t of ticks) {
    if (t.platformDayNav == null || !(t.platformDayNav > 0)) continue;
    byDate.set(t.date, t.platformDayNav);
  }
  if (!byDate.size) return undefined;
  return [...byDate.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([date, nav]) => ({ date, nav }));
}

/** Minimal CSV parser: header row + comma-separated values; strips BOM; no nested quotes needed for platform exports. */
export function parseCsvRecords(text: string): Record<string, string>[] {
  const raw = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
  if (!raw) return [];
  const lines = raw.split("\n").filter((line) => line.trim().length > 0);
  if (lines.length < 2) return [];
  const headers = splitCsvLine(lines[0]!).map((h) => h.trim());
  const rows: Record<string, string>[] = [];
  for (let i = 1; i < lines.length; i++) {
    const cells = splitCsvLine(lines[i]!);
    const row: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) {
      row[headers[c]!] = (cells[c] ?? "").trim();
    }
    rows.push(row);
  }
  return rows;
}

function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      continue;
    }
    if (ch === ",") {
      out.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  return out;
}

export function parseExportedTickCsv(
  text: string,
  opts?: { capital?: number },
):
  | { ok: true; ledger: ExportedTickLedger; warnings: string[] }
  | { ok: false; error: string; missing: string[] } {
  const capital = opts?.capital ?? DEFAULT_EXPORT_CAPITAL;
  const missing = [...GOLDEN_B0_COMPARISON_MISSING];
  try {
    const records = parseCsvRecords(text);
    if (!records.length) {
      return { ok: false, error: "CSV 无数据行", missing };
    }
    const warnings: string[] = ["识别为回测/平台 CSV 导出；仅导入 status=filled 且含买卖价的行"];
    const sellRefColumnPresentInSchema = schemaHasSellRefColumn(records);
    if (!sellRefColumnPresentInSchema) {
      warnings.push(
        "导出没有卖出侧参照额列（sell_ref_amount / sell_amount / sell_day_amount 等）。"
        + "不会用买入竞价额冒充卖出参照额来宣称对账一致；缺卖出侧成交额的笔会单独计数。",
      );
    }
    const ticks = records
      .map((row, i) => parseTick(row, i, warnings, { capital, sellRefColumnPresentInSchema }))
      .filter((t): t is TradeTick => t != null);
    if (!ticks.length) {
      return { ok: false, error: "CSV 中没有可重算的成交 tick（filled + 买卖价）", missing };
    }
    const missingSell = ticks.filter((t) => t.sellRefSource === "missing").length;
    if (missingSell) {
      warnings.push(`${missingSell}/${ticks.length} 笔缺卖出侧参照额（不静默用竞价额宣称一致）`);
    }
    return {
      ok: true,
      ledger: {
        source: "backtest.csv",
        ticks,
        platformDaily: extractPlatformDaily(ticks),
        sellRefColumnAbsent: !sellRefColumnPresentInSchema,
        capitalUsed: capital,
      },
      warnings,
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "解析 CSV 失败", missing };
  }
}

/**
 * Parse an exported tick ledger JSON or CSV text / object.
 * Accepts:
 * - `{ ticks: [...] }` dedicated tick ledger
 * - `{ trades: [...] }` backtest result shape (entryPx/exitPx/status; filled only)
 * - bare array of either shape
 * - CSV string with buy_px/sell_px/auction_amount/status/weight[/day_nav]
 * Maps common aliases. Missing sell-side ref is labeled, never silently equated to auction for parity claims.
 */
export function parseExportedTickLedger(input: unknown, opts?: { capital?: number }):
  | { ok: true; ledger: ExportedTickLedger; warnings: string[] }
  | { ok: false; error: string; missing: string[] } {
  const missing = [...GOLDEN_B0_COMPARISON_MISSING];
  const capital = opts?.capital ?? DEFAULT_EXPORT_CAPITAL;
  try {
    if (typeof input === "string") {
      const trimmed = input.trim();
      if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
        return parseExportedTickCsv(trimmed, { capital });
      }
      input = JSON.parse(trimmed) as unknown;
    }
    const root = input;
    const warnings: string[] = [];
    let ticksRaw: unknown;
    let interval: ExportedTickLedger["interval"];
    let source: string | undefined;
    let calendarDates: string[] | undefined;
    if (Array.isArray(root)) {
      ticksRaw = root;
      warnings.push("导出是裸数组；建议包一层 { interval, ticks } 或 { trades }");
    } else if (root && typeof root === "object") {
      const obj = root as Record<string, unknown>;
      if (typeof obj.csv === "string") {
        return parseExportedTickCsv(obj.csv, { capital: optionalFinite(obj.capital) ?? capital });
      }
      if (Array.isArray(obj.ticks)) {
        ticksRaw = obj.ticks;
      } else if (Array.isArray(obj.trades)) {
        ticksRaw = obj.trades;
        warnings.push("识别为回测 trades 导出；仅导入 status=filled 且含买卖价的行");
        source = obj.source != null ? String(obj.source) : "backtest.trades";
      } else {
        ticksRaw = undefined;
      }
      if (source == null && obj.source != null) source = String(obj.source);
      if (obj.interval && typeof obj.interval === "object") {
        const iv = obj.interval as Record<string, unknown>;
        interval = {
          from: iv.from != null ? String(iv.from) : undefined,
          to: iv.to != null ? String(iv.to) : undefined,
          strategyFamily: iv.strategyFamily != null ? String(iv.strategyFamily) : undefined,
        };
      } else if (obj.fromDate != null || obj.toDate != null) {
        interval = {
          from: obj.fromDate != null ? String(obj.fromDate) : undefined,
          to: obj.toDate != null ? String(obj.toDate) : undefined,
          strategyFamily: obj.strategyId != null ? String(obj.strategyId) : undefined,
        };
      }
      if (Array.isArray(obj.calendarDates)) {
        calendarDates = obj.calendarDates.map(String);
      } else if (Array.isArray(obj.daily)) {
        // Platform backtest result: daily[] is the eligible (had-final) calendar with day_nav.
        calendarDates = (obj.daily as { date?: unknown }[])
          .map((d) => (d && typeof d === "object" && d.date != null ? String(d.date) : ""))
          .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
        if (calendarDates.length) {
          warnings.push(`从回测 daily[] 提取日历 ${calendarDates.length} 天（有 final 的交易日）`);
        }
      }
      if (optionalFinite(obj.capital) != null) {
        // used below via capital param override
      }
    } else {
      return { ok: false, error: "导出账本必须是 JSON 对象、数组或 CSV 文本", missing };
    }
    if (!Array.isArray(ticksRaw)) {
      return { ok: false, error: "导出账本缺少 ticks 或 trades 数组", missing };
    }
    if (!ticksRaw.length) {
      return { ok: false, error: "ticks/trades 为空，无法重算", missing };
    }
    const rowObjects = ticksRaw.filter((r): r is Record<string, unknown> => !!r && typeof r === "object") as Record<string, unknown>[];
    const sellRefColumnPresentInSchema = schemaHasSellRefColumn(rowObjects);
    if (!sellRefColumnPresentInSchema) {
      warnings.push(
        "导出没有卖出侧参照额字段。不会用买入竞价额冒充卖出参照额来宣称对账一致；缺卖出侧成交额的笔会单独计数。",
      );
    }
    const usedCapital = capital;
    const ticks = ticksRaw
      .map((row, i) => parseTick(row, i, warnings, { capital: usedCapital, sellRefColumnPresentInSchema }))
      .filter((t): t is TradeTick => t != null);
    if (!ticks.length) {
      return { ok: false, error: "导出中没有可重算的成交 tick（filled + 买卖价）", missing };
    }
    const missingSell = ticks.filter((t) => t.sellRefSource === "missing").length;
    if (missingSell) {
      warnings.push(`${missingSell}/${ticks.length} 笔缺卖出侧参照额（不静默用竞价额宣称一致）`);
    }
    if (interval?.from && interval.from !== GOLDEN_B0_INTERVAL.from) {
      warnings.push(`导出区间 from=${interval.from}，与黄金基准 ${GOLDEN_B0_INTERVAL.from} 不一致`);
    }
    if (interval?.to && interval.to !== GOLDEN_B0_INTERVAL.to) {
      warnings.push(`导出区间 to=${interval.to}，与黄金基准 ${GOLDEN_B0_INTERVAL.to} 不一致`);
    }
    if (calendarDates?.length) {
      warnings.push(`导出附带日历 ${calendarDates.length} 天；无成交日按 emptyDayPolicy 处理（默认 omit，可开 carry_flat）`);
    }
    // If trades lack day_nav but daily[] is present, join for platform compare.
    if (root && typeof root === "object" && !Array.isArray(root) && Array.isArray((root as { daily?: unknown }).daily)) {
      const dailyRows = (root as { daily: { date?: unknown; nav?: unknown }[] }).daily;
      const navByDate = new Map<string, number>();
      for (const d of dailyRows) {
        const date = d?.date != null ? String(d.date) : "";
        const nav = optionalFinite(d?.nav);
        if (/^\d{4}-\d{2}-\d{2}$/.test(date) && nav != null && nav > 0) navByDate.set(date, nav);
      }
      for (const t of ticks) {
        if (t.platformDayNav == null) {
          const nav = navByDate.get(t.date);
          if (nav != null) t.platformDayNav = nav;
        }
      }
    }
    const ledger: ExportedTickLedger = {
      interval,
      source,
      ticks,
      platformDaily: extractPlatformDaily(ticks),
      calendarDates,
      sellRefColumnAbsent: !sellRefColumnPresentInSchema,
      capitalUsed: usedCapital,
    };
    return { ok: true, ledger, warnings };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "解析导出账本失败", missing };
  }
}

/** Load ticks from a filesystem export path (.json / .csv / .csv.gz). Does not invent data when absent. */
export function loadExportedTickLedgerFile(path: string, opts?: { capital?: number }):
  | { ok: true; ledger: ExportedTickLedger; warnings: string[]; path: string }
  | { ok: false; error: string; missing: string[]; path: string } {
  if (!existsSync(path)) {
    return {
      ok: false,
      path,
      error: `导出文件不存在：${path}`,
      missing: [...GOLDEN_B0_COMPARISON_MISSING, `缺少文件 ${path}`],
    };
  }
  const buf = readFileSync(path);
  const lower = path.toLowerCase();
  let text: string;
  if (lower.endsWith(".gz")) {
    text = gunzipSync(buf).toString("utf8");
  } else {
    text = buf.toString("utf8");
  }
  const parsed = lower.includes(".csv")
    ? parseExportedTickCsv(text, opts)
    : parseExportedTickLedger(text, opts);
  if (!parsed.ok) return { ...parsed, path };
  return { ok: true, ledger: parsed.ledger, warnings: parsed.warnings, path };
}

/**
 * Rebuild one trade's fees and returns.
 * If sellRefAmount is missing, fees use buyRefAmount as an *assumed* sell ref and
 * sellRefAssumedFromBuyAuction=true — never treat that as platform parity.
 */
export function recalcTradeTick(tick: TradeTick, cost: CostParams): RecalcTrade {
  const sellMissing = tick.sellRefSource === "missing" || tick.sellRefAmount == null;
  const assumedSellRef = sellMissing ? tick.buyRefAmount : tick.sellRefAmount!;
  const costBuy = buyCost(tick.notional, tick.buyRefAmount, cost);
  const sellNotional = tick.notional * tick.sellPx / tick.buyPx;
  const costSell = sellCost(sellNotional, assumedSellRef, cost);
  const grossRet = tick.sellPx / tick.buyPx - 1;
  const netRet = netReturn(tick.buyPx, tick.sellPx, tick.notional, {
    buyRefAmount: tick.buyRefAmount,
    sellRefAmount: assumedSellRef,
  }, cost);
  return {
    date: tick.date,
    code: tick.code,
    grossRet,
    netRet,
    costBuy,
    costSell,
    notional: tick.notional,
    sellRefSource: sellMissing ? "missing" : (tick.sellRefSource === "bar" ? "bar" : "export"),
    sellRefAssumedFromBuyAuction: sellMissing,
    assumedSellRefAmount: assumedSellRef,
  };
}

export interface RecalcOptions {
  /**
   * Trading-day calendar to align with platform days.
   * Without this, independent daily NAV only includes days that have filled ticks
   * (e.g. 190 vs platform 221) — that gap is reported, not invented.
   */
  calendarDates?: string[];
  /**
   * omit (default): drop empty days from independent daily series.
   * carry_flat: keep calendar days with no filled trades by holding previous NAV;
   *   those points are kind=carry_flat and counted separately — not silent "0 return" without note.
   */
  emptyDayPolicy?: EmptyDayPolicy;
}

/**
 * From an ordered list of trade ticks, rebuild day NAV (equal-weight among that day's
 * filled trades) and summary metrics.
 *
 * Empty-day policy (report §对账):
 * - Default omit: independent series only has filled days; do not compare day count to platform 221 without saying so.
 * - carry_flat + calendarDates: no-filled calendar days keep prior NAV (explicit kind=carry_flat).
 *   Platform day_nav (if present on ticks) is attached for compare only; independent NAV is always from ticks.
 */
export function independentRecalcFromTicks(
  ticks: TradeTick[],
  cost: CostParams,
  opts: RecalcOptions = {},
): IndependentRecalcResult {
  const emptyDayPolicy: EmptyDayPolicy = opts.emptyDayPolicy ?? "omit";
  const byDate = new Map<string, TradeTick[]>();
  for (const tick of ticks) {
    const list = byDate.get(tick.date) ?? [];
    list.push(tick);
    byDate.set(tick.date, list);
  }
  const filledDates = [...byDate.keys()].sort();
  const calendar = opts.calendarDates?.length
    ? [...new Set(opts.calendarDates)].sort()
    : emptyDayPolicy === "carry_flat"
      ? filledDates
      : filledDates;

  const trades: RecalcTrade[] = [];
  const daily: DailyNavPoint[] = [];
  const weightDays: WeightPoint[][] = [];
  let nav = 1;
  let carryFlatDays = 0;

  for (const date of calendar) {
    const dayTicks = byDate.get(date);
    if (!dayTicks?.length) {
      if (emptyDayPolicy === "omit") continue;
      // carry_flat: hold NAV; explicitly not a claimed realized 0 from fills.
      carryFlatDays += 1;
      daily.push({ date, nav, kind: "carry_flat", filledCount: 0 });
      weightDays.push([]);
      continue;
    }
    const dayTrades = dayTicks.map((t) => recalcTradeTick(t, cost));
    trades.push(...dayTrades);
    const dayRet = dayTrades.reduce((sum, t) => sum + t.netRet, 0) / dayTrades.length;
    nav *= 1 + dayRet;
    daily.push({ date, nav, kind: "filled", filledCount: dayTrades.length });
    weightDays.push(dayTicks.map((t) => ({
      code: t.code,
      weight: t.weight ?? (1 / dayTicks.length),
    })));
  }

  const missingSellRefTrades = trades.filter((t) => t.sellRefAssumedFromBuyAuction).length;
  const filledDays = daily.filter((d) => d.kind === "filled").length;
  const emptyDayNote = emptyDayPolicy === "carry_flat"
    ? `无成交日采用 carry_flat：日历中无 filled 的日子保持前一日净值（kind=carry_flat，共 ${carryFlatDays} 天），不把它说成「当天算过 0 收益成交」。独立净值仍只由逐笔净收益累乘；平台 day_nav 仅作对照。`
    : `无成交日采用 omit：独立日净值序列只含有 filled 的日子（${filledDays} 天）。若平台 days 更大（例如 221），差额来自无 filled 日仍记净值；要用 carry_flat 需传入 calendarDates。`;

  const filled = trades.map((t) => t.netRet);
  return {
    trades,
    daily,
    metrics: performanceMetrics(daily, filled, weightDays),
    interval: GOLDEN_B0_INTERVAL,
    summary: {
      filledTrades: trades.length,
      missingSellRefTrades,
      sellRefPresentTrades: trades.length - missingSellRefTrades,
      filledDays,
      carryFlatDays,
      emptyDayPolicy,
      emptyDayNote,
    },
    platformDaily: extractPlatformDaily(ticks),
  };
}

/** Parse export → independent recalc. Ready for a real production export when one exists. */
export function independentRecalcFromExportedLedger(
  input: unknown,
  cost: CostParams,
  opts?: RecalcOptions & { capital?: number },
):
  | { ok: true; result: IndependentRecalcResult; warnings: string[]; missingForProductionCompare: readonly string[] }
  | { ok: false; error: string; missingForProductionCompare: readonly string[] } {
  const parsed = parseExportedTickLedger(input, { capital: opts?.capital });
  if (!parsed.ok) {
    return { ok: false, error: parsed.error, missingForProductionCompare: parsed.missing };
  }
  const calendarDates = opts?.calendarDates ?? parsed.ledger.calendarDates;
  const warnings = [...parsed.warnings];
  if (parsed.ledger.sellRefColumnAbsent) {
    warnings.push(
      `缺卖出侧参照额 ${parsed.ledger.ticks.filter((t) => t.sellRefSource === "missing").length}/${parsed.ledger.ticks.length} 笔：`
      + "重算时临时用买入竞价额估卖出滑点，结果标 sellRefAssumedFromBuyAuction，不能当作与平台一致。",
    );
  }
  const result = independentRecalcFromTicks(parsed.ledger.ticks, cost, {
    calendarDates,
    emptyDayPolicy: opts?.emptyDayPolicy,
  });
  warnings.push(result.summary.emptyDayNote);
  return {
    ok: true,
    result: { ...result, platformDaily: parsed.ledger.platformDaily ?? result.platformDaily },
    warnings,
    missingForProductionCompare: GOLDEN_B0_COMPARISON_MISSING,
  };
}

/** Cross-check: NAV path maxDD / annualized should match metric helpers on the same points. */
export function assertNavConsistency(daily: NavPoint[]): { maxDD: number | null; annualized: number | null } {
  return {
    maxDD: maxDrawdown(daily).maxDD,
    annualized: annualizedReturn(daily),
  };
}

/** Content hash helper for comparing assumed vs explicit sell-ref scenarios in tests/reports. */
export function hashTickLedger(ticks: TradeTick[]): string {
  return createHash("sha256").update(JSON.stringify(ticks.map((t) => ({
    date: t.date, code: t.code, buyPx: t.buyPx, sellPx: t.sellPx,
    notional: t.notional, buyRefAmount: t.buyRefAmount, sellRefAmount: t.sellRefAmount,
  })))).digest("hex").slice(0, 16);
}
