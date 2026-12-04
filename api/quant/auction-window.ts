import { createHash } from "node:crypto";

export function auctionWindow(hms: string, stage: "live" | "final"): string {
  if (stage === "final") return hms < "09:30:00" ? "final-official" : "final-late";
  if (hms < "09:20:00") return "live-0915";
  if (hms < "09:24:30") return "live-0920";
  if (hms < "09:25:00") return "live-0924";
  return "live-after";
}

function fixed(value: number | null | undefined, digits: number): string {
  return value == null || !Number.isFinite(value) ? "" : value.toFixed(digits);
}

export function auctionSemanticHash(rows: {
  code: string;
  price?: number | null;
  gap?: number | null;
  amount?: number | null;
}[]): string {
  const body = [...rows]
    .sort((a, b) => a.code.localeCompare(b.code))
    .map((row) => `${row.code}|${fixed(row.price, 4)}|${fixed(row.gap, 6)}|${fixed(row.amount, 0)}`)
    .join("\n");
  return createHash("sha1").update(body).digest("hex").slice(0, 16);
}

/** Official final window: [09:25:00, 09:30:00). Late (after 09:30) captures must not drive decisions, shadow or backtests. */
export const OFFICIAL_FINAL_START = "09:25:00";
export const OFFICIAL_FINAL_END = "09:30:00";

export function isOfficialFinalWindow(hms: string, late = false): boolean {
  return !late && hms >= OFFICIAL_FINAL_START && hms < OFFICIAL_FINAL_END;
}

export function shouldStartPipelineAfterCapture(input: { stage: "live" | "final"; late: boolean }): boolean {
  return input.stage === "final" && !input.late;
}

export interface RankedCapture {
  capturedAt: number;
  got: number;
  expected: number;
  late: boolean;
  /** Rows with amount > 0 in this snapshot. */
  traded?: number;
}

/** A snapshot is amount-sparse when fewer than 30% of stored rows have a positive auction amount. */
export function isAmountSparse(capture: { got: number; traded?: number }): boolean {
  if (capture.traded == null || capture.got <= 0) return false;
  return capture.traded / capture.got < 0.3;
}

/**
 * Pick the official-window final snapshot that should drive shadow / backtest / afternoon reruns.
 * Never considers late captures. Among in-window captures, prefer a non-sparse amount book;
 * then higher row count; then more traded rows; then the later capture (more settled).
 */
export function selectOfficialWindowCapture<T extends RankedCapture>(windowed: T[]): T | null {
  if (!windowed.length) return null;
  return [...windowed].sort((a, b) => {
    const sparseA = isAmountSparse(a);
    const sparseB = isAmountSparse(b);
    if (sparseA !== sparseB) return sparseA ? 1 : -1;
    if (b.got !== a.got) return b.got - a.got;
    const tradedA = a.traded ?? 0;
    const tradedB = b.traded ?? 0;
    if (tradedB !== tradedA) return tradedB - tradedA;
    return b.capturedAt - a.capturedAt;
  })[0] ?? null;
}

/** Vendor quote must still be the 09:25 match, not the 09:30 open. */

/** Coverage below this is partial. A more complete Tushare tape should win for shadow / afternoon reruns. */
export const MIN_COMPLETE_COVERAGE = 0.98;

/**
 * Shadow and backtest share the official rule: a Tushare tape at ≥98% is the book,
 * even when the Fuyao window also cleared 98%. Fuyao remains the fallback below that.
 */
export function preferCompleteAuctionTape(
  fuyao: { got: number; expected: number } | null | undefined,
  tushare: { got: number; expected: number } | null | undefined,
): boolean {
  if (!fuyao || !tushare || tushare.got <= 0) return false;
  const fCov = fuyao.expected > 0 ? fuyao.got / fuyao.expected : 0;
  const tCov = tushare.expected > 0 ? tushare.got / tushare.expected : 0;
  if (tCov >= MIN_COMPLETE_COVERAGE) return true;
  if (tushare.got <= fuyao.got && tCov <= fCov) return false;
  return fCov < MIN_COMPLETE_COVERAGE;
}

export const OFFICIAL_QUOTE_END = "09:25:59";
/** Only treat capture duration as a start-time hint when it fits inside the final retry window. */
export const TRUSTED_CAPTURE_MS = 6 * 60_000;
export const SHADOW_SELECTOR_VERSION = "5";
export const SHADOW_DEDUPE_MS = 15_000;

export function inferCaptureStartedAt(capturedAt: number, ms?: number | null): number {
  if (ms == null || !Number.isFinite(ms) || ms < 0 || ms > TRUSTED_CAPTURE_MS) return capturedAt;
  return capturedAt - ms;
}

/** Pull a vendor/quote epoch (ms) out of a Fuyao envelope or a stored raw_json row. */
export function extractQuoteAt(raw: unknown): number | null {
  if (raw == null) return null;
  let value: unknown = raw;
  if (typeof raw === "string") {
    try { value = JSON.parse(raw); } catch { return null; }
  }
  if (!value || typeof value !== "object") return null;
  const rec = value as Record<string, unknown>;
  const candidates = [rec._quoteAt, rec.timestamp, rec.quoteAt, rec.time, rec.ts];
  for (const candidate of candidates) {
    const n = Number(candidate);
    if (!Number.isFinite(n) || n <= 0) continue;
    if (n > 1e12) return n;
    if (n > 1e9) return n * 1000;
  }
  return null;
}

export interface CaptureTiming {
  capturedAt: number;
  late?: unknown;
  ms?: number | null;
  quoteAt?: number | null;
}

export interface OfficialWindowVerdict {
  eligible: boolean;
  reason: string;
  startedAt: number;
  startedHms: string;
  writeHms: string;
  quoteHms: string | null;
}

/**
 * Official-window eligibility for shadow/backtest.
 * A capture that started at or after 09:30 is late even if a legacy row has late=false,
 * or if `capturedAt` was stamped with a vendor quote near 09:25. Quote time, when known,
 * must be ≤ 09:25:59 (09:30:33 is already the open, not the 09:25 match).
 * A 09:25-started job may finish writing slightly after 09:30; that is still eligible
 * when we can infer the earlier start or the quote is still 09:25.
 */
export function officialWindowVerdict(input: CaptureTiming, hmsOf: (ts: number) => string): OfficialWindowVerdict {
  const writeHms = hmsOf(input.capturedAt);
  const startedAt = inferCaptureStartedAt(input.capturedAt, input.ms);
  const startedHms = hmsOf(startedAt);
  const quoteHms = input.quoteAt != null ? hmsOf(input.quoteAt) : null;
  const lateFlag = input.late === true || input.late === 1 || input.late === "1" || input.late === "true";
  if (startedHms >= OFFICIAL_FINAL_END) {
    return { eligible: false, reason: `采集开始于 ${startedHms}，已过 09:30（无视遗留 late 标记）`, startedAt, startedHms, writeHms, quoteHms };
  }
  if (startedAt === input.capturedAt && writeHms >= OFFICIAL_FINAL_END) {
    return { eligible: false, reason: `写入于 ${writeHms}，且无法证明 09:30 前开始`, startedAt, startedHms, writeHms, quoteHms };
  }
  if (lateFlag && writeHms >= OFFICIAL_FINAL_END && startedHms >= OFFICIAL_FINAL_END) {
    return { eligible: false, reason: `late=true 且时点 ${writeHms}`, startedAt, startedHms, writeHms, quoteHms };
  }
  if (startedHms < OFFICIAL_FINAL_START) {
    return { eligible: false, reason: `采集开始于 ${startedHms}，早于 09:25`, startedAt, startedHms, writeHms, quoteHms };
  }
  if (quoteHms && quoteHms > OFFICIAL_QUOTE_END) {
    return { eligible: false, reason: `行情时点 ${quoteHms} 晚于 09:25 竞价（已是开盘后数据）`, startedAt, startedHms, writeHms, quoteHms };
  }
  return { eligible: true, reason: "official-window", startedAt, startedHms, writeHms, quoteHms };
}

export function isOfficialWindowCapture(input: CaptureTiming, hmsOf: (ts: number) => string): boolean {
  return officialWindowVerdict(input, hmsOf).eligible;
}

export const CONTAMINATION_ABS_GAP = 0.03;
export const CONTAMINATION_MIN_CODES = 8;
export const CONTAMINATION_MIN_SHARE = 0.05;

export interface GapRow { code: string; gap: number | null }

/**
 * Final 09:25 match should stay close to the 09:25 LIVE/locked auction.
 * A large, widespread gap change (e.g. +10.07% at 09:25:25 vs +3.54% later)
 * means the "official window" tape has been overwritten or is already open/intraday.
 */
export function detectGapContamination(finalRows: GapRow[], liveRows: GapRow[], opts?: { absGap?: number; minCodes?: number; minShare?: number }): {
  contaminated: boolean;
  compared: number;
  diverged: number;
  examples: { code: string; liveGap: number; finalGap: number }[];
} {
  const absGap = opts?.absGap ?? CONTAMINATION_ABS_GAP;
  const minCodes = opts?.minCodes ?? CONTAMINATION_MIN_CODES;
  const minShare = opts?.minShare ?? CONTAMINATION_MIN_SHARE;
  const live = new Map(liveRows.filter((r) => r.gap != null && Number.isFinite(r.gap)).map((r) => [r.code, r.gap as number]));
  const examples: { code: string; liveGap: number; finalGap: number }[] = [];
  let compared = 0;
  let diverged = 0;
  for (const row of finalRows) {
    if (row.gap == null || !Number.isFinite(row.gap)) continue;
    const before = live.get(row.code);
    if (before == null) continue;
    compared++;
    if (Math.abs(row.gap - before) > absGap) {
      diverged++;
      if (examples.length < 8) examples.push({ code: row.code, liveGap: before, finalGap: row.gap });
    }
  }
  const contaminated = diverged >= minCodes || (compared > 0 && diverged / compared >= minShare && diverged >= 3);
  return { contaminated, compared, diverged, examples };
}

/** A window capture that has the exact got/expected of a later late capture is probably the late tape sitting under an earlier header. */
export function sameFootprintAsLateCapture(windowGot: number, windowExpected: number, lateCaptures: { got: number; expected: number; capturedAt: number }[], windowCapturedAt: number): boolean {
  // A complete 100% tape is not distinctive (official and a late recapture can both be 5927/5927).
  // An incomplete count that exactly matches a later late capture (e.g. 5584/5927) is a contamination signal.
  if (windowGot <= 0 || (windowExpected > 0 && windowGot >= windowExpected)) return false;
  return lateCaptures.some((c) => c.capturedAt !== windowCapturedAt && c.got === windowGot && c.expected === windowExpected && c.got > 0);
}
