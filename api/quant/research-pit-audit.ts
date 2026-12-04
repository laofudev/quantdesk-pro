/**
 * Wire PIT contract checks into the research / validation path (not official 09:26).
 *
 * Uses existing pit-contract adapters + checkPitVisibility.
 * Missing available_time → evidence=insufficient / 不可验证.
 * Never invents available_time; never pretends latest industry/ST/finance was known then.
 * Does not change research fwdNet / sell-ref alignment; does not migrate DB.
 */

import {
  checkPitVisibility,
  PIT_GUARD_COVERAGE,
  pitIndustryAsOf,
  pitRecordFromAuctionCapture,
  pitRecordFromDailyBar,
  pitRecordFromFinance,
  pitStOrNameAsOf,
  type PitVisibility,
} from "./pit-contract";
import { shAt } from "./time";

export type ResearchPitEvidence = "ok" | "insufficient";

export interface ResearchPitDatasetStat {
  dataset: string;
  checked: number;
  visible: number;
  blocked: number;
  unverifiable: number;
}

export interface ResearchPitAudit {
  evidence: ResearchPitEvidence;
  stats: ResearchPitDatasetStat[];
  notes: string[];
  /** Explicit scopes that remain unverifiable without historical availability. */
  unverifiableScopes: string[];
  /**
   * This audit documents provenance gaps; it does not rewrite factor formulas or fwdNet.
   * Official 09:26 / decide is untouched (still uses pitGuard only).
   */
  changesResearchLabels: false;
  changesOfficialDecide: false;
  pitGuardNote: string;
}

function emptyStat(dataset: string): ResearchPitDatasetStat {
  return { dataset, checked: 0, visible: 0, blocked: 0, unverifiable: 0 };
}

function applyVisibility(stat: ResearchPitDatasetStat, vis: PitVisibility) {
  stat.checked += 1;
  if (vis.ok) stat.visible += 1;
  else if (vis.kind === "lookahead") stat.blocked += 1;
  else stat.unverifiable += 1;
}

export type ResearchPitAuctionSample = {
  date: string;
  code: string;
  capturedAt: number;
  source?: string;
};

export type ResearchPitAuditInput = {
  /** Decision-time samples from research auction snaps (capturedAt is real). */
  auctions: ResearchPitAuctionSample[];
  /**
   * Bar dates used as factor history without an explicit available_time.
   * Pass unique bar dates (or a sentinel list); we do not invent next-open availability.
   */
  barDatesWithoutAvailableTime: string[];
  /** Whether research rows used securities.industry (current warehouse). */
  usedCurrentIndustry: boolean;
  /** Whether research used ST/name heuristics without verified name_history.validFrom. */
  usedStNameWithoutHistory: boolean;
  /** Optional finance rows seen in research (usually none in Q1 panel). */
  financeRows?: { annDate?: string | null; report: string; fetchedAt?: number | null }[];
};

/**
 * Audit research-path reads against the PIT contract.
 * Pure function — no DB writes, no invented timestamps.
 */
export function auditResearchPitReads(input: ResearchPitAuditInput): ResearchPitAudit {
  const notes: string[] = [];
  const unverifiableScopes: string[] = [];
  const stats: ResearchPitDatasetStat[] = [];

  const auctionStat = emptyStat("auction_snapshots.v1");
  for (const row of input.auctions) {
    const decisionTime = shAt(row.date, "23:59:59");
    const record = pitRecordFromAuctionCapture({
      eventDate: row.date,
      capturedAt: row.capturedAt,
      source: row.source ?? "auction_snapshots",
    });
    applyVisibility(auctionStat, checkPitVisibility(record, decisionTime));
  }
  stats.push(auctionStat);
  if (auctionStat.blocked) {
    notes.push(`竞价快照 ${auctionStat.blocked} 条 available_time 晚于决策时点（已阻断计数）`);
  }
  if (auctionStat.checked) {
    notes.push(`竞价快照 PIT 检查 ${auctionStat.checked} 条：可见 ${auctionStat.visible}／阻断 ${auctionStat.blocked}／不可验证 ${auctionStat.unverifiable}`);
  }

  const barStat = emptyStat("daily_bars.v1");
  for (const barDate of input.barDatesWithoutAvailableTime) {
    const pit = pitRecordFromDailyBar({
      barDate,
      availableTime: null,
      source: "daily_bars",
    });
    if ("kind" in pit) applyVisibility(barStat, pit);
    else applyVisibility(barStat, checkPitVisibility(pit, shAt(barDate, "23:59:59")));
  }
  stats.push(barStat);
  if (barStat.unverifiable) {
    unverifiableScopes.push("日线无显式 available_time（仅有 date<决策日 软过滤；不猜下一开盘）");
    notes.push(`日线因子历史 ${barStat.unverifiable} 个交易日标不可验证（未编造 available_time）`);
  }

  const industryStat = emptyStat("securities.industry");
  if (input.usedCurrentIndustry) {
    const vis = pitIndustryAsOf("research_panel", "research");
    applyVisibility(industryStat, vis);
    unverifiableScopes.push("securities.industry 无 as-of 历史；研究行业字段不可验证");
    notes.push(vis.reason);
  }
  stats.push(industryStat);

  const stStat = emptyStat("name_history.st");
  if (input.usedStNameWithoutHistory) {
    const vis = pitStOrNameAsOf({ code: "research_panel", decisionDate: "research" });
    if ("kind" in vis) applyVisibility(stStat, vis);
    else applyVisibility(stStat, { ok: false, kind: "unverifiable", evidence: "insufficient", reason: "ST 未验证", partial: {} });
    unverifiableScopes.push("首次同步前 ST／名称：研究用竞价名／证券名启发式，未还原 name_history.validFrom");
    if ("reason" in vis) notes.push(vis.reason);
  }
  stats.push(stStat);

  const finStat = emptyStat("finance.v1");
  for (const row of input.financeRows ?? []) {
    const pit = pitRecordFromFinance({
      annDate: row.annDate,
      report: row.report,
      fetchedAt: row.fetchedAt,
    });
    if ("kind" in pit) applyVisibility(finStat, pit);
    else {
      // fetchedAt must not be treated as available_time — adapter already uses annDate only.
      applyVisibility(finStat, checkPitVisibility(pit, Date.now()));
    }
  }
  if ((input.financeRows?.length ?? 0) === 0) {
    notes.push("Q1 研究面板未读取财务行；fetchedAt 不是 available_time（契约已声明）");
  } else if (finStat.unverifiable) {
    unverifiableScopes.push("财务缺 annDate 的行不可验证");
    notes.push(`财务 ${finStat.unverifiable} 条缺 annDate／不可验证`);
  }
  stats.push(finStat);

  // Catalog note only — research panel does not call avgAuctionVolume; do not force insufficient.
  notes.push("说明：avgAuctionVolume 仅有日期门，无 capturedAt≤decisionAsOf（研究面板未用；正式路径 pitGuard 日期门保留）");

  const anyGap = unverifiableScopes.length > 0
    || stats.some((s) => s.unverifiable > 0 || s.blocked > 0);
  if (anyGap) {
    notes.push("缺 available_time 的区间标 evidence=insufficient／不可验证；禁止用库内最新行业／ST／财务假装当时可得");
  }

  return {
    evidence: anyGap ? "insufficient" : "ok",
    stats,
    notes,
    unverifiableScopes: [...new Set(unverifiableScopes)],
    changesResearchLabels: false,
    changesOfficialDecide: false,
    pitGuardNote: PIT_GUARD_COVERAGE.note,
  };
}

/** Compact lines for iteration summary / shadow evidenceNotes / factor-eval. */
export function formatResearchPitAuditLines(audit: ResearchPitAudit): string[] {
  return [
    `研究路径 PIT 审计 evidence=${audit.evidence}（不改正式 09:26；不改研究 fwdNet 口径）`,
    ...audit.unverifiableScopes.map((s) => `不可验证：${s}`),
    ...audit.notes.slice(0, 8),
  ];
}

/**
 * Research-candidate shadow gate: PIT quality failure blocks shadow.
 * Does not invent available_time; does not clear industry/ST/bar unverifiable marks.
 * Official 09:26 / diagnostic B0 影子重跑 do not call this.
 */
export function researchPitBlocksShadow(audit: ResearchPitAudit): { blocked: true; reason: string } | { blocked: false } {
  const lookaheadBlocked = audit.stats.reduce((sum, s) => sum + s.blocked, 0);
  if (lookaheadBlocked > 0) {
    return {
      blocked: true,
      reason: `PIT 数据契约质量失败：lookahead blocked=${lookaheadBlocked}；禁止候选进入 shadow（不编造 available_time）`,
    };
  }
  if (audit.evidence === "insufficient") {
    const scope = audit.unverifiableScopes.slice(0, 3).join("；") || "证据不足";
    return {
      blocked: true,
      reason: `PIT 数据契约质量失败：evidence=insufficient（${scope}）；禁止候选进入 shadow`,
    };
  }
  return { blocked: false };
}
