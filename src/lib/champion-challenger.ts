/**
 * Champion / Challenger compare pack — display + shared shape (report §10.3).
 * Read-only; never switches official / 09:26.
 */

/** Predetermined shadow coverage before a human compare pack is "ready". */
export const SHADOW_COMPARE_MIN_COVERAGE_DAYS = 5;

export type ShadowCompareEvidence = "ok" | "insufficient";

export interface ShadowCompareHints {
  worstInterval: {
    testFrom: string;
    testTo: string;
    totalReturn: number | null;
    avgNet: number | null;
    trades: number;
    days: number;
  } | null;
  mergedAvgNet: number | null;
  mergedTotalReturn: number | null;
  mergedTrades: number;
  tradeConcentrationMaxDayShare: number | null;
  tradeConcentrationNote: string;
  approxFillCount: number;
  approxFillRate: number | null;
  approxFillNote: string;
  shadowFrom: string | null;
  shadowTo: string | null;
  shadowCoverageDays: number | null;
  requiredCoverageDays: number;
  coverageMet: boolean;
  dsr: {
    dsr: number | null;
    evidence: ShadowCompareEvidence;
    note: string;
    trialAttemptsCounted: number | null;
  } | null;
  evidence: ShadowCompareEvidence;
  evidenceNotes: string[];
  readyForHumanCompare: boolean;
  signalsImmutable: true;
  autoPromoteClosed: true;
  doesNotTouchOfficial: true;
}

export interface ChampionChallengerCompare {
  champion: {
    label: string;
    role: "champion";
    note: string;
  };
  challenger: {
    label: string;
    role: "challenger";
    strategyFamily: string;
    hypothesis: string;
    status: string;
    experimentId: string | null;
    admissionOk: boolean | null;
    admissionReason: string | null;
  };
  compare: ShadowCompareHints;
  humanApprovalPath: "settings.research.approve";
  generatedAt: string;
}

export function tradeConcentrationFromDaily(
  daily: Array<{ date: string; trades: number }> | null | undefined,
): { maxDayShare: number | null; note: string } {
  if (!daily?.length) {
    return { maxDayShare: null, note: "证据不足：无逐日成交笔数，无法计算交易集中度（不编造）" };
  }
  const positive = daily.filter((d) => d.trades > 0);
  const total = positive.reduce((s, d) => s + d.trades, 0);
  if (!(total > 0)) {
    return { maxDayShare: null, note: "证据不足：逐日成交合计为 0，无法计算集中度" };
  }
  const maxDay = positive.reduce((a, b) => (b.trades > a.trades ? b : a));
  const share = maxDay.trades / total;
  return {
    maxDayShare: share,
    note: `最大单日成交占比 ${(share * 100).toFixed(1)}%（${maxDay.date}，${maxDay.trades}/${total} 笔）`,
  };
}

export function approxFillsFromTicks(
  ticks: Array<{ sellRefSource?: string | null; sellRefAmount?: number | null }> | null | undefined,
): { count: number; rate: number | null; note: string } {
  if (!ticks?.length) {
    return { count: 0, rate: null, note: "证据不足：无逐笔 ticks，近似成交比例未知（不编造）" };
  }
  const approx = ticks.filter(
    (t) => t.sellRefSource === "missing" || t.sellRefAmount == null,
  ).length;
  const rate = approx / ticks.length;
  return {
    count: approx,
    rate,
    note: approx
      ? `近似／缺失卖出参照 ${approx}/${ticks.length}（${(rate * 100).toFixed(1)}%）；不可与真实竞价成交混为一谈`
      : `近似成交 0/${ticks.length}；卖出参照均有明确来源`,
  };
}

export function shadowCoverageFromRange(
  from: string | null | undefined,
  to: string | null | undefined,
  requiredDays = SHADOW_COMPARE_MIN_COVERAGE_DAYS,
): Pick<ShadowCompareHints, "shadowFrom" | "shadowTo" | "shadowCoverageDays" | "requiredCoverageDays" | "coverageMet"> & {
  note: string;
} {
  if (!from || !to) {
    return {
      shadowFrom: from ?? null,
      shadowTo: to ?? null,
      shadowCoverageDays: null,
      requiredCoverageDays: requiredDays,
      coverageMet: false,
      note: "证据不足：shadow 覆盖起止未记录，达不到预定覆盖",
    };
  }
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) {
    return {
      shadowFrom: from,
      shadowTo: to,
      shadowCoverageDays: null,
      requiredCoverageDays: requiredDays,
      coverageMet: false,
      note: "证据不足：shadow 覆盖日期无法解析",
    };
  }
  const days = Math.floor((b - a) / 86_400_000) + 1;
  const coverageMet = days >= requiredDays;
  return {
    shadowFrom: from,
    shadowTo: to,
    shadowCoverageDays: days,
    requiredCoverageDays: requiredDays,
    coverageMet,
    note: coverageMet
      ? `shadow 覆盖日历跨度 ${days} 日（预定 ≥${requiredDays}）；达到预定覆盖后可供人工对照`
      : `shadow 覆盖日历跨度 ${days} 日 < 预定 ${requiredDays} 日；证据不足，不晋升`,
  };
}

export function parseCompareHintsFromLogRef(logRef: string | null | undefined): ShadowCompareHints | null {
  if (!logRef) return null;
  try {
    const parsed = JSON.parse(logRef) as { compareHints?: ShadowCompareHints | null };
    if (!parsed.compareHints || typeof parsed.compareHints !== "object") return null;
    return parsed.compareHints;
  } catch {
    return null;
  }
}

export function insufficientCompareHints(extraNotes: string[] = []): ShadowCompareHints {
  return {
    worstInterval: null,
    mergedAvgNet: null,
    mergedTotalReturn: null,
    mergedTrades: 0,
    tradeConcentrationMaxDayShare: null,
    tradeConcentrationNote: "证据不足：总账未写入对照提示",
    approxFillCount: 0,
    approxFillRate: null,
    approxFillNote: "证据不足：总账未写入近似成交统计",
    shadowFrom: null,
    shadowTo: null,
    shadowCoverageDays: null,
    requiredCoverageDays: SHADOW_COMPARE_MIN_COVERAGE_DAYS,
    coverageMet: false,
    dsr: null,
    evidence: "insufficient",
    evidenceNotes: [
      "证据不足：无法从实验总账还原 Champion／Challenger 对照包；不晋升、不改正式选股",
      ...extraNotes,
    ],
    readyForHumanCompare: false,
    signalsImmutable: true,
    autoPromoteClosed: true,
    doesNotTouchOfficial: true,
  };
}

export function buildChampionChallengerCompare(opts: {
  championLabel?: string;
  challenger: {
    strategyFamily: string;
    hypothesis: string;
    status: string;
    experimentId?: string | null;
    log_ref?: string | null;
    reject_reason?: string | null;
  };
  fallbackHints?: ShadowCompareHints | null;
  generatedAt?: string;
}): ChampionChallengerCompare {
  let hints = parseCompareHintsFromLogRef(opts.challenger.log_ref) ?? opts.fallbackHints ?? null;
  let admissionOk: boolean | null = null;
  let admissionReason: string | null = opts.challenger.reject_reason ?? null;
  if (opts.challenger.log_ref) {
    try {
      const parsed = JSON.parse(opts.challenger.log_ref) as {
        shadowAdmission?: { ok?: boolean; reason?: string };
      };
      if (parsed.shadowAdmission && typeof parsed.shadowAdmission.ok === "boolean") {
        admissionOk = parsed.shadowAdmission.ok;
        admissionReason = parsed.shadowAdmission.reason ?? admissionReason;
      }
    } catch {
      // keep nulls
    }
  }

  if (!hints) hints = insufficientCompareHints();

  return {
    champion: {
      label: opts.championLabel ?? "当前 official Champion（别名）",
      role: "champion",
      note: "对照只读；切换别名仅能通过系统设置里的人工批准，本面板不改 official。",
    },
    challenger: {
      label: `${opts.challenger.strategyFamily.toUpperCase()} Challenger`,
      role: "challenger",
      strategyFamily: opts.challenger.strategyFamily,
      hypothesis: opts.challenger.hypothesis,
      status: opts.challenger.status,
      experimentId: opts.challenger.experimentId ?? null,
      admissionOk,
      admissionReason,
    },
    compare: hints,
    humanApprovalPath: "settings.research.approve",
    generatedAt: opts.generatedAt ?? new Date().toISOString(),
  };
}
