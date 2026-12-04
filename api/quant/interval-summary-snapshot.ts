/**
 * Interval summary snapshot for reconciliation (report §对账 · 黄金基准补充).
 *
 * Exports platform-side totals (return / maxDD / Sharpe / annualized / day counts /
 * sell-ref gaps) as a durable JSON artifact — not verbal numbers.
 *
 * Does NOT claim parity with production production long-interval P&L.
 * Does NOT load or commit local production export files.
 */

import { createHash } from "node:crypto";
import type { IndependentRecalcResult } from "./independent-recalc";
import { GOLDEN_B0_COMPARISON_MISSING } from "./independent-recalc";

export const INTERVAL_SUMMARY_SCHEMA = "quantdesk.interval_summary.v1" as const;

export type SnapshotEvidence = "ok" | "insufficient" | "mismatch";

/** Fields required for a minimal golden / interval summary snapshot. */
export interface IntervalSummaryMetrics {
  totalReturn: number | null;
  maxDD: number | null;
  sharpe: number | null;
  annualized: number | null;
  /** Eligible sample days (e.g. days with final) used in the NAV series. */
  sampleDays: number;
  /** Trading days skipped because no final auction snapshot. */
  skippedNoFinalDays: number;
  /** Filled trade count (not day count). */
  filledTrades: number;
  /** Trades / ticks lacking sell-side reference amount. */
  sellRefMissingCount: number;
  /** Optional: approximate-entry trades (open as buy). */
  approximateTrades?: number | null;
}

export interface IntervalSummarySnapshot {
  schema: typeof INTERVAL_SUMMARY_SCHEMA;
  /** Content hash of canonical metric payload (same inputs → same hash). */
  content_hash: string;
  strategyFamily: string;
  from: string;
  to: string;
  generatedAt: string;
  emptyDayPolicy: "omit" | "carry_flat" | "platform_nav";
  metrics: IntervalSummaryMetrics;
  /** Explicit disclaimer — never claim production parity from this artifact alone. */
  productionParityClaim: false;
  notes: string[];
}

export interface SnapshotReconcileField {
  field: keyof IntervalSummaryMetrics;
  snapshot: number | null;
  independent: number | null;
  ok: boolean;
  note: string;
}

export interface SnapshotReconcileResult {
  evidence: SnapshotEvidence;
  matched: boolean;
  fields: SnapshotReconcileField[];
  notes: string[];
  /** Always lists what is still missing before production long-interval claims. */
  missingForProductionCompare: readonly string[];
  productionParityClaim: false;
}

const REL_EPS = 1e-9;
const ABS_EPS = 1e-12;

function stableStringify(value: unknown): string {
  if (value === null || typeof value === "undefined") return "null";
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}

function nearlyEqual(a: number | null, b: number | null): boolean {
  if (a == null && b == null) return true;
  if (a == null || b == null) return false;
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  const diff = Math.abs(a - b);
  const scale = Math.max(1, Math.abs(a), Math.abs(b));
  return diff <= ABS_EPS || diff / scale <= REL_EPS;
}

export function hashIntervalSummaryMetrics(metrics: IntervalSummaryMetrics): string {
  return createHash("sha256").update(stableStringify(metrics)).digest("hex").slice(0, 16);
}

export function buildIntervalSummarySnapshot(input: {
  strategyFamily: string;
  from: string;
  to: string;
  metrics: IntervalSummaryMetrics;
  emptyDayPolicy?: IntervalSummarySnapshot["emptyDayPolicy"];
  generatedAt?: string;
  extraNotes?: string[];
}): IntervalSummarySnapshot {
  const metrics: IntervalSummaryMetrics = {
    totalReturn: input.metrics.totalReturn,
    maxDD: input.metrics.maxDD,
    sharpe: input.metrics.sharpe,
    annualized: input.metrics.annualized,
    sampleDays: input.metrics.sampleDays,
    skippedNoFinalDays: input.metrics.skippedNoFinalDays,
    filledTrades: input.metrics.filledTrades,
    sellRefMissingCount: input.metrics.sellRefMissingCount,
    approximateTrades: input.metrics.approximateTrades ?? null,
  };
  const notes = [
    "区间汇总快照：平台侧总收益／回撤／Sharpe／年化与样本计数的可复现导出。",
    "同一输入两次导出 content_hash 应一致。",
    "有快照 ≠ 已与生产环境 长区间对上；生产导出文件不入库。",
    ...(input.extraNotes ?? []),
  ];
  return {
    schema: INTERVAL_SUMMARY_SCHEMA,
    content_hash: hashIntervalSummaryMetrics(metrics),
    strategyFamily: input.strategyFamily,
    from: input.from,
    to: input.to,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    emptyDayPolicy: input.emptyDayPolicy ?? "platform_nav",
    metrics,
    productionParityClaim: false,
    notes,
  };
}

export function serializeIntervalSummarySnapshot(snapshot: IntervalSummarySnapshot): string {
  // Deterministic key order for download bytes (hash already covers metrics).
  return `${JSON.stringify(snapshot, null, 2)}\n`;
}

export function parseIntervalSummarySnapshot(raw: unknown):
  | { ok: true; snapshot: IntervalSummarySnapshot }
  | { ok: false; error: string; evidence: "insufficient" } {
  let value = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw) as unknown;
    } catch {
      return { ok: false, error: "区间汇总快照 JSON 无法解析", evidence: "insufficient" };
    }
  }
  if (!value || typeof value !== "object") {
    return { ok: false, error: "区间汇总快照为空或非对象", evidence: "insufficient" };
  }
  const obj = value as Partial<IntervalSummarySnapshot>;
  if (obj.schema !== INTERVAL_SUMMARY_SCHEMA) {
    return { ok: false, error: `未知 schema=${String(obj.schema)}`, evidence: "insufficient" };
  }
  if (!obj.metrics || typeof obj.metrics !== "object") {
    return { ok: false, error: "缺 metrics", evidence: "insufficient" };
  }
  const m = obj.metrics;
  const metrics: IntervalSummaryMetrics = {
    totalReturn: m.totalReturn ?? null,
    maxDD: m.maxDD ?? null,
    sharpe: m.sharpe ?? null,
    annualized: m.annualized ?? null,
    sampleDays: Number(m.sampleDays) || 0,
    skippedNoFinalDays: Number(m.skippedNoFinalDays) || 0,
    filledTrades: Number(m.filledTrades) || 0,
    sellRefMissingCount: Number(m.sellRefMissingCount) || 0,
    approximateTrades: m.approximateTrades ?? null,
  };
  const expectedHash = hashIntervalSummaryMetrics(metrics);
  if (obj.content_hash && obj.content_hash !== expectedHash) {
    return {
      ok: false,
      error: `content_hash 不匹配：文件=${obj.content_hash} 重算=${expectedHash}`,
      evidence: "insufficient",
    };
  }
  return {
    ok: true,
    snapshot: {
      schema: INTERVAL_SUMMARY_SCHEMA,
      content_hash: obj.content_hash || expectedHash,
      strategyFamily: String(obj.strategyFamily ?? "unknown"),
      from: String(obj.from ?? ""),
      to: String(obj.to ?? ""),
      generatedAt: String(obj.generatedAt ?? ""),
      emptyDayPolicy: (obj.emptyDayPolicy as IntervalSummarySnapshot["emptyDayPolicy"]) ?? "platform_nav",
      metrics,
      productionParityClaim: false,
      notes: Array.isArray(obj.notes) ? obj.notes.map(String) : [],
    },
  };
}

function fieldCompare(
  field: keyof IntervalSummaryMetrics,
  snapshot: number | null | undefined,
  independent: number | null | undefined,
  integer = false,
): SnapshotReconcileField {
  const s = snapshot == null ? null : Number(snapshot);
  const i = independent == null ? null : Number(independent);
  if (s == null || i == null || !Number.isFinite(s) || !Number.isFinite(i)) {
    return {
      field,
      snapshot: s,
      independent: i,
      ok: false,
      note: `证据不足：字段 ${field} 任一侧为 null／非数，不编造对齐`,
    };
  }
  const ok = integer ? Math.round(s) === Math.round(i) : nearlyEqual(s, i);
  return {
    field,
    snapshot: s,
    independent: i,
    ok,
    note: ok ? `${field} 一致` : `${field} 不一致：snapshot=${s} vs independent=${i}`,
  };
}

/**
 * Compare a platform interval snapshot to an independent recalc result.
 * Never invents missing sides; never sets productionParityClaim.
 */
export function reconcileIntervalSummarySnapshot(
  snapshotRaw: unknown,
  independent: IndependentRecalcResult | null | undefined,
): SnapshotReconcileResult {
  const missingForProductionCompare = GOLDEN_B0_COMPARISON_MISSING;
  const parsed = parseIntervalSummarySnapshot(snapshotRaw);
  if (!parsed.ok) {
    return {
      evidence: "insufficient",
      matched: false,
      fields: [],
      notes: [parsed.error, "无法核对：快照不可用"],
      missingForProductionCompare,
      productionParityClaim: false,
    };
  }
  if (!independent) {
    return {
      evidence: "insufficient",
      matched: false,
      fields: [],
      notes: ["证据不足：无独立重算结果，不能宣称对齐"],
      missingForProductionCompare,
      productionParityClaim: false,
    };
  }

  const snap = parsed.snapshot.metrics;
  const ind = independent.metrics;
  const fields: SnapshotReconcileField[] = [
    fieldCompare("totalReturn", snap.totalReturn, ind.totalReturn),
    fieldCompare("maxDD", snap.maxDD, ind.maxDD),
    fieldCompare("sharpe", snap.sharpe, ind.sharpe),
    fieldCompare("annualized", snap.annualized, ind.annualized),
    fieldCompare("sampleDays", snap.sampleDays, independent.daily.length, true),
    fieldCompare("filledTrades", snap.filledTrades, independent.summary.filledTrades, true),
    fieldCompare("sellRefMissingCount", snap.sellRefMissingCount, independent.summary.missingSellRefTrades, true),
  ];

  const notes = [
    ...parsed.snapshot.notes,
    independent.summary.emptyDayNote,
    "本核对只比较已导出快照与本次独立重算；不代表生产环境 长区间已对齐。",
  ];

  // skippedNoFinalDays lives only on platform side — independent may not know it.
  if (snap.skippedNoFinalDays > 0) {
    notes.push(`平台跳过无 final 日=${snap.skippedNoFinalDays}（独立重算不编造这些日的收益）`);
  }

  const comparable = fields.filter((f) => f.snapshot != null && f.independent != null);
  if (!comparable.length) {
    return {
      evidence: "insufficient",
      matched: false,
      fields,
      notes: [...notes, "没有可比较的有限字段"],
      missingForProductionCompare,
      productionParityClaim: false,
    };
  }
  const mismatched = comparable.filter((f) => !f.ok);
  if (mismatched.length) {
    return {
      evidence: "mismatch",
      matched: false,
      fields,
      notes: [...notes, ...mismatched.map((f) => f.note)],
      missingForProductionCompare,
      productionParityClaim: false,
    };
  }
  return {
    evidence: "ok",
    matched: true,
    fields,
    notes: [...notes, "快照与本次独立重算在可比字段上一致（仍非生产对账证明）"],
    missingForProductionCompare,
    productionParityClaim: false,
  };
}

/** Build snapshot metrics from a completed backtest-style result bag. */
export function metricsFromBacktestResult(result: {
  metrics: {
    days: number;
    trades: number;
    totalReturn: number | null;
    maxDD: number | null;
    sharpe: number | null;
    annualized?: number | null;
  };
  trades?: Array<{ status?: string; sellDayAmount?: number | null; approximate?: boolean }>;
  skippedNoFinalDates?: string[];
}): IntervalSummaryMetrics {
  const filled = (result.trades ?? []).filter((t) => t.status === "filled");
  const sellRefMissingCount = filled.filter(
    (t) => t.sellDayAmount == null || !Number.isFinite(Number(t.sellDayAmount)),
  ).length;
  const approximateTrades = filled.filter((t) => t.approximate).length;
  return {
    totalReturn: result.metrics.totalReturn,
    maxDD: result.metrics.maxDD,
    sharpe: result.metrics.sharpe,
    annualized: result.metrics.annualized ?? null,
    sampleDays: result.metrics.days,
    skippedNoFinalDays: result.skippedNoFinalDates?.length ?? 0,
    filledTrades: result.metrics.trades,
    sellRefMissingCount,
    approximateTrades,
  };
}
