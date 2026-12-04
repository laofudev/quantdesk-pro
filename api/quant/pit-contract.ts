/**
 * Minimal Point-In-Time (PIT) data contract (report § Stage 2).
 *
 * Every research/training record needs:
 *   event_time, available_time, ingested_at, source, revision, dataset_version
 *
 * Queries must filter available_time <= decision_time.
 * Missing available_time → evidence insufficient / 不可验证 — never invent or backfill
 * with the latest warehouse value.
 *
 * Does not migrate production tables. Pure types + checks only.
 */

import { LookaheadError } from "./store";

export type PitEvidenceStatus = "ok" | "insufficient";

/** Six required provenance fields. `available_time` may be null → unverifiable. */
export interface PitRecord {
  /** When the economic/event fact occurred (epoch ms). */
  event_time: number;
  /**
   * When the fact first became usable for a decision (epoch ms).
   * null = cannot restore historical availability → 不可验证.
   */
  available_time: number | null;
  /** When our system ingested the row (epoch ms); null if unknown. */
  ingested_at: number | null;
  source: string;
  revision: string | number;
  dataset_version: string;
}

export type PitVisibilityOk = { ok: true; evidence: "ok"; record: PitRecord };
export type PitVisibilityBlocked = {
  ok: false;
  kind: "lookahead";
  evidence: "insufficient";
  reason: string;
  record: PitRecord;
};
export type PitVisibilityUnverifiable = {
  ok: false;
  kind: "unverifiable";
  evidence: "insufficient";
  reason: string;
  /** Partial fields when known; never silently filled available_time. */
  partial: Partial<PitRecord> & { dataset_version?: string; source?: string };
};
export type PitVisibility = PitVisibilityOk | PitVisibilityBlocked | PitVisibilityUnverifiable;

const REQUIRED_KEYS = [
  "event_time",
  "available_time",
  "ingested_at",
  "source",
  "revision",
  "dataset_version",
] as const;

export type PitFieldKey = (typeof REQUIRED_KEYS)[number];

/** True when all six keys exist on the object (available_time may still be null). */
export function hasPitFieldShape(value: unknown): value is PitRecord {
  if (!value || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  for (const key of REQUIRED_KEYS) {
    if (!(key in row)) return false;
  }
  return true;
}

/**
 * Validate shape + types. Does not invent missing available_time.
 * available_time: number | null is allowed; omitting the key is not.
 */
export function validatePitRecordShape(value: unknown): {
  ok: boolean;
  missing: PitFieldKey[];
  reasons: string[];
} {
  const missing: PitFieldKey[] = [];
  const reasons: string[] = [];
  if (!value || typeof value !== "object") {
    return { ok: false, missing: [...REQUIRED_KEYS], reasons: ["不是对象"] };
  }
  const row = value as Record<string, unknown>;
  for (const key of REQUIRED_KEYS) {
    if (!(key in row)) missing.push(key);
  }
  if (missing.length) {
    reasons.push(`缺少字段: ${missing.join(", ")}`);
  }
  if ("event_time" in row && typeof row.event_time !== "number") {
    reasons.push("event_time 必须是 number（epoch ms）");
  }
  if ("available_time" in row && row.available_time !== null && typeof row.available_time !== "number") {
    reasons.push("available_time 必须是 number | null");
  }
  if ("ingested_at" in row && row.ingested_at !== null && typeof row.ingested_at !== "number") {
    reasons.push("ingested_at 必须是 number | null");
  }
  if ("source" in row && typeof row.source !== "string") reasons.push("source 必须是 string");
  if ("revision" in row && typeof row.revision !== "string" && typeof row.revision !== "number") {
    reasons.push("revision 必须是 string | number");
  }
  if ("dataset_version" in row && typeof row.dataset_version !== "string") {
    reasons.push("dataset_version 必须是 string");
  }
  return { ok: reasons.length === 0 && missing.length === 0, missing, reasons };
}

/**
 * Core visibility rule: available_time <= decision_time.
 * Missing available_time → 不可验证 (insufficient). Never coerces null → now/decision_time.
 * Future available_time → lookahead block (must not become a pass).
 */
export function checkPitVisibility(record: PitRecord, decisionTime: number): PitVisibility {
  if (record.available_time == null) {
    return {
      ok: false,
      kind: "unverifiable",
      evidence: "insufficient",
      reason: `数据集 ${record.dataset_version}（${record.source}）缺少 available_time，区间不可验证；禁止用最新值回填历史`,
      partial: record,
    };
  }
  if (record.available_time > decisionTime) {
    return {
      ok: false,
      kind: "lookahead",
      evidence: "insufficient",
      reason: `available_time ${record.available_time} > decision_time ${decisionTime}（${record.dataset_version}/${record.source}）`,
      record,
    };
  }
  return { ok: true, evidence: "ok", record };
}

/**
 * Throw LookaheadError when available_time is after decision_time.
 * Unverifiable (null available_time) does not throw — returns insufficient marker instead.
 * Callers must not treat unverifiable as visible.
 */
export function assertPitAvailable(record: PitRecord, decisionTime: number): PitVisibility {
  const result = checkPitVisibility(record, decisionTime);
  if (!result.ok && result.kind === "lookahead") {
    throw new LookaheadError(result.reason);
  }
  return result;
}

/** Filter a batch; never promotes blocked/unverifiable into visible. */
export function filterByAvailableTime(
  records: PitRecord[],
  decisionTime: number,
): {
  visible: PitRecord[];
  blocked: PitVisibilityBlocked[];
  unverifiable: PitVisibilityUnverifiable[];
} {
  const visible: PitRecord[] = [];
  const blocked: PitVisibilityBlocked[] = [];
  const unverifiable: PitVisibilityUnverifiable[] = [];
  for (const record of records) {
    const v = checkPitVisibility(record, decisionTime);
    if (v.ok) visible.push(v.record);
    else if (v.kind === "lookahead") blocked.push(v);
    else unverifiable.push(v);
  }
  return { visible, blocked, unverifiable };
}

/** Explicit insufficient marker for a dataset interval — no silent repair. */
export function markPitUnverifiable(opts: {
  dataset: string;
  source?: string;
  reason: string;
  event_time?: number | null;
  ingested_at?: number | null;
  revision?: string | number;
}): PitVisibilityUnverifiable {
  return {
    ok: false,
    kind: "unverifiable",
    evidence: "insufficient",
    reason: opts.reason,
    partial: {
      event_time: opts.event_time ?? undefined,
      available_time: null,
      ingested_at: opts.ingested_at ?? null,
      source: opts.source ?? "unknown",
      revision: opts.revision ?? "unknown",
      dataset_version: opts.dataset,
    },
  };
}

// —— Dataset adapters (map known store fields; never invent available_time) ——

/** Auction capture: capturedAt is the availability gate already used by pitGuard. */
export function pitRecordFromAuctionCapture(opts: {
  eventDate: string;
  capturedAt: number;
  ingestedAt?: number | null;
  source: string;
  revision?: string | number;
  datasetVersion?: string;
}): PitRecord {
  return {
    event_time: opts.capturedAt,
    available_time: opts.capturedAt,
    ingested_at: opts.ingestedAt ?? opts.capturedAt,
    source: opts.source,
    revision: opts.revision ?? opts.capturedAt,
    dataset_version: opts.datasetVersion ?? "auction_snapshots.v1",
  };
}

/**
 * Daily bar: event is the bar date; available next calendar open is unknown precisely.
 * We treat endExclusive decision-date semantics as "bar date < decisionDate",
 * so available_time is modeled as start-of next calendar day after bar date only when
 * the caller supplies it. Without an explicit available_time, mark unverifiable — do not guess.
 */
export function pitRecordFromDailyBar(opts: {
  barDate: string;
  /** Explicit availability epoch; omit/null → unverifiable (no silent next-open invent). */
  availableTime: number | null;
  ingestedAt?: number | null;
  source: string;
  revision?: string | number;
}): PitRecord | PitVisibilityUnverifiable {
  if (opts.availableTime == null) {
    return markPitUnverifiable({
      dataset: "daily_bars.v1",
      source: opts.source,
      reason: `日线 ${opts.barDate} 未提供 available_time；禁止用当前库最新状态回填`,
      event_time: Date.parse(`${opts.barDate}T00:00:00+08:00`),
      ingested_at: opts.ingestedAt ?? null,
      revision: opts.revision ?? opts.barDate,
    });
  }
  return {
    event_time: Date.parse(`${opts.barDate}T00:00:00+08:00`),
    available_time: opts.availableTime,
    ingested_at: opts.ingestedAt ?? null,
    source: opts.source,
    revision: opts.revision ?? opts.barDate,
    dataset_version: "daily_bars.v1",
  };
}

/**
 * Finance: annDate is the public disclosure date (coarse). fetchedAt is ingest time,
 * not historical availability. If only current warehouse row exists without annDate, unverifiable.
 */
export function pitRecordFromFinance(opts: {
  annDate: string | null | undefined;
  report: string;
  fetchedAt?: number | null;
  source?: string;
}): PitRecord | PitVisibilityUnverifiable {
  if (!opts.annDate) {
    return markPitUnverifiable({
      dataset: "finance.v1",
      source: opts.source ?? "tushare",
      reason: "财务记录缺少 annDate/available_time；不可用最新财报假装当时可得",
      ingested_at: opts.fetchedAt ?? null,
      revision: opts.report,
    });
  }
  // Coarse: available at start of annDate Shanghai — still better than inventing nothing;
  // research must not use fetchedAt as available_time (that is ingest, often much later).
  const available = Date.parse(`${opts.annDate}T00:00:00+08:00`);
  return {
    event_time: available,
    available_time: available,
    ingested_at: opts.fetchedAt ?? null,
    source: opts.source ?? "tushare",
    revision: opts.report,
    dataset_version: "finance.annDate.v1",
  };
}

/** Current securities.industry has no as-of history → always unverifiable for research PIT. */
export function pitIndustryAsOf(_code: string, _decisionDate: string): PitVisibilityUnverifiable {
  return markPitUnverifiable({
    dataset: "securities.industry",
    source: "securities",
    reason: "行业字段无历史 available_time；当前库行业不能回填为决策日可见值",
  });
}

/**
 * ST / name status before first name_history sync cannot restore availability.
 * name_history.validFrom is usable when present; without it → unverifiable.
 */
export function pitStOrNameAsOf(opts: {
  code: string;
  decisionDate: string;
  nameHistoryValidFrom?: string | null;
  name?: string | null;
}): PitRecord | PitVisibilityUnverifiable {
  if (!opts.nameHistoryValidFrom) {
    return markPitUnverifiable({
      dataset: "name_history.st",
      source: "name_history",
      reason: `股票 ${opts.code} 在决策日 ${opts.decisionDate} 无 name_history.validFrom；首次同步前的 ST/名称状态不可验证，禁止用当前名称假装`,
    });
  }
  if (opts.nameHistoryValidFrom > opts.decisionDate) {
    const available = Date.parse(`${opts.nameHistoryValidFrom}T00:00:00+08:00`);
    return {
      event_time: available,
      available_time: available,
      ingested_at: null,
      source: "name_history",
      revision: opts.nameHistoryValidFrom,
      dataset_version: "name_history.v1",
    };
  }
  const available = Date.parse(`${opts.nameHistoryValidFrom}T00:00:00+08:00`);
  return {
    event_time: available,
    available_time: available,
    ingested_at: null,
    source: "name_history",
    revision: opts.name ?? opts.nameHistoryValidFrom,
    dataset_version: "name_history.v1",
  };
}

/** Catalog of what pitGuard already covers vs contract gaps (for docs/tests). */
export const PIT_GUARD_COVERAGE = {
  guardedReads: [
    "bars(endExclusive)",
    "avgDailyVolume(endExclusive)",
    "avgAuctionVolume(endExclusive)",
    "financeFor(asOfDate)",
    "valuationsFor(asOfDate)",
    "priorDayFacts(asOfDate)",
    "limitContext(asOfDate)",
    "announcementsFor(asOfDate, asOfMs)",
    "auction(asOf)",
    "latestCapture(asOf)",
  ] as const,
  unguardedOrPartial: [
    "universe() / securities.industry — 无历史 as-of",
    "nameOn — soft filter validFrom，不抛 LookaheadError",
    "bar(code,date) — 结算路径，不经 pitGuard",
    "finance fetchedAt — 未作为 available_time；仅 annDate 粗过滤",
    "avgAuctionVolume — 日期门，无 capturedAt≤decisionAsOf",
    "ST 首次同步前 — 无 available_time",
  ] as const,
  note: "pitGuard 按决策日/决策时点拦截部分 DataStore 读取；本契约补齐六字段检查与不可验证标记，不重写正式 09:26。",
} as const;

/**
 * Self-check used by falsification: contract must block future available_time
 * and must mark missing available_time as unverifiable (no silent pass).
 */
export function exercisePitContractRules(decisionTime: number): {
  ok: boolean;
  details: string[];
  failures: string[];
} {
  const details: string[] = [];
  const failures: string[] = [];

  const past: PitRecord = {
    event_time: decisionTime - 86_400_000,
    available_time: decisionTime - 3_600_000,
    ingested_at: decisionTime - 3_000_000,
    source: "test",
    revision: 1,
    dataset_version: "exercise.v1",
  };
  const pastVis = checkPitVisibility(past, decisionTime);
  if (!pastVis.ok) failures.push(`过去 available_time 应通过，实际: ${"reason" in pastVis ? pastVis.reason : "?"}`);
  else details.push("过去 available_time → 可见");

  const future: PitRecord = {
    ...past,
    available_time: decisionTime + 3_600_000,
  };
  const futureVis = checkPitVisibility(future, decisionTime);
  if (futureVis.ok || futureVis.kind !== "lookahead") {
    failures.push("未来 available_time 必须阻断，不能改成通过");
  } else {
    details.push(`未来 available_time → 阻断: ${futureVis.reason}`);
  }

  let threw = false;
  try {
    assertPitAvailable(future, decisionTime);
  } catch (e) {
    threw = e instanceof LookaheadError;
  }
  if (!threw) failures.push("assertPitAvailable 对未来 available_time 必须抛 LookaheadError");
  else details.push("assertPitAvailable 抛出 LookaheadError");

  const missing: PitRecord = {
    ...past,
    available_time: null,
  };
  const missVis = checkPitVisibility(missing, decisionTime);
  if (missVis.ok || missVis.kind !== "unverifiable" || missVis.evidence !== "insufficient") {
    failures.push("缺 available_time 必须标 insufficient/不可验证，禁止静默修复为通过");
  } else {
    details.push(`缺 available_time → ${missVis.evidence}/${missVis.kind}`);
  }

  // Silent repair attempt must remain unverifiable
  const industry = pitIndustryAsOf("600000.SH", "2026-01-02");
  if (industry.ok || industry.evidence !== "insufficient") {
    failures.push("行业无历史 available_time 必须不可验证");
  } else {
    details.push("securities.industry → 不可验证");
  }

  const st = pitStOrNameAsOf({ code: "600000.SH", decisionDate: "2026-01-02" });
  if (!("kind" in st) || st.kind !== "unverifiable" || st.evidence !== "insufficient") {
    failures.push("无 name_history 的 ST 必须不可验证");
  } else {
    details.push("ST/名称无 validFrom → 不可验证");
  }

  return { ok: failures.length === 0, details, failures };
}
