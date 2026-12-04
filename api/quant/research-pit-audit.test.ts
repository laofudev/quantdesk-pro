import { describe, expect, it } from "vitest";
import { shAt } from "./time";
import {
  auditResearchPitReads,
  formatResearchPitAuditLines,
  researchPitBlocksShadow,
} from "./research-pit-audit";
import { checkPitVisibility, pitRecordFromAuctionCapture, pitIndustryAsOf } from "./pit-contract";
import { canEnterShadow } from "./strict-validation";

describe("research PIT audit (wired reads)", () => {
  it("checks auction captures with checkPitVisibility; industry/ST/bars marked unverifiable", () => {
    const date = "2026-06-02";
    const capturedAt = shAt(date, "09:25:00");
    const audit = auditResearchPitReads({
      auctions: [
        { date, code: "600000.SH", capturedAt },
        { date, code: "600001.SH", capturedAt: shAt(date, "09:25:05") },
      ],
      barDatesWithoutAvailableTime: ["2026-05-28", "2026-05-29"],
      usedCurrentIndustry: true,
      usedStNameWithoutHistory: true,
      financeRows: [{ report: "20250331", annDate: null, fetchedAt: Date.now() }],
    });
    expect(audit.changesOfficialDecide).toBe(false);
    expect(audit.changesResearchLabels).toBe(false);
    expect(audit.evidence).toBe("insufficient");
    const auction = audit.stats.find((s) => s.dataset === "auction_snapshots.v1");
    expect(auction?.checked).toBe(2);
    expect(auction?.visible).toBe(2);
    expect(audit.stats.find((s) => s.dataset === "daily_bars.v1")?.unverifiable).toBe(2);
    expect(audit.stats.find((s) => s.dataset === "securities.industry")?.unverifiable).toBe(1);
    expect(audit.stats.find((s) => s.dataset === "name_history.st")?.unverifiable).toBe(1);
    expect(audit.stats.find((s) => s.dataset === "finance.v1")?.unverifiable).toBe(1);
    expect(audit.unverifiableScopes.some((s) => /industry/.test(s))).toBe(true);
    expect(audit.notes.some((n) => /禁止用库内最新/.test(n) || /不可验证/.test(n))).toBe(true);
    // fetchedAt must not make finance visible
    expect(pitIndustryAsOf("x", date).evidence).toBe("insufficient");
  });

  it("blocks future auction available_time (does not pass)", () => {
    const date = "2026-06-02";
    const future = shAt(date, "23:59:59") + 60_000;
    const record = pitRecordFromAuctionCapture({
      eventDate: date,
      capturedAt: future,
      source: "test",
    });
    const vis = checkPitVisibility(record, shAt(date, "23:59:59"));
    expect(vis.ok).toBe(false);
    if (!vis.ok) expect(vis.kind).toBe("lookahead");
    const audit = auditResearchPitReads({
      auctions: [{ date, code: "600000.SH", capturedAt: future }],
      barDatesWithoutAvailableTime: [],
      usedCurrentIndustry: false,
      usedStNameWithoutHistory: false,
    });
    expect(audit.stats.find((s) => s.dataset === "auction_snapshots.v1")?.blocked).toBe(1);
  });

  it("does not invent available_time for bars; format lines for evidence pack", () => {
    const audit = auditResearchPitReads({
      auctions: [],
      barDatesWithoutAvailableTime: ["2026-01-05"],
      usedCurrentIndustry: true,
      usedStNameWithoutHistory: true,
    });
    const lines = formatResearchPitAuditLines(audit);
    expect(lines[0]).toMatch(/PIT 审计/);
    expect(lines.some((l) => /不可验证/.test(l))).toBe(true);
    expect(audit.changesResearchLabels).toBe(false);
  });

  it("insufficient or lookahead-blocked PIT independently rejects candidate shadow", () => {
    const insufficient = auditResearchPitReads({
      auctions: [],
      barDatesWithoutAvailableTime: ["2026-01-05"],
      usedCurrentIndustry: true,
      usedStNameWithoutHistory: true,
    });
    const blockInsuff = researchPitBlocksShadow(insufficient);
    expect(blockInsuff.blocked).toBe(true);
    if (blockInsuff.blocked) expect(blockInsuff.reason).toMatch(/evidence=insufficient|禁止候选进入 shadow/);

    const date = "2026-06-02";
    const lookahead = auditResearchPitReads({
      auctions: [{ date, code: "600000.SH", capturedAt: shAt(date, "23:59:59") + 1 }],
      barDatesWithoutAvailableTime: [],
      usedCurrentIndustry: false,
      usedStNameWithoutHistory: false,
    });
    const blockLookahead = researchPitBlocksShadow(lookahead);
    expect(blockLookahead.blocked).toBe(true);
    if (blockLookahead.blocked) expect(blockLookahead.reason).toMatch(/lookahead blocked/);

    // Clean audit (no industry/ST/bar gaps, no blocked) does not block by itself.
    const clean = auditResearchPitReads({
      auctions: [{ date, code: "600000.SH", capturedAt: shAt(date, "09:25:00") }],
      barDatesWithoutAvailableTime: [],
      usedCurrentIndustry: false,
      usedStNameWithoutHistory: false,
    });
    expect(clean.evidence).toBe("ok");
    expect(researchPitBlocksShadow(clean).blocked).toBe(false);

    // canEnterShadow: PIT alone rejects even if other gates are omitted stubs that would fail later —
    // here we only assert the PIT reason surfaces first when pitAudit is insufficient.
    const pitReject = canEnterShadow({
      validation: {
        ok: true,
        reasons: [],
        splits: { folds: [], finalHoldout: [], split_scheme: "t", purge_embargo: "p", workingDates: [] },
        folds: [],
        merged: {
          foldIndex: -1, testFrom: "", testTo: "", days: 0, trades: 0,
          totalReturn: 0, maxDD: 0, avgNet: 0, omittedNullDays: 0,
        },
        worstFold: null,
        costStress: [],
        confidenceInterval: {
          metric: "avgNet", n: 1, mean: 0, se: 0, low: 0, high: 0, level: 0.95,
          evidence: "ok", note: "ok",
        },
        excessVsBaseline: {
          baselineLabel: "reference", mergedExcessTotalReturn: 0, mergedExcessAvgNet: 0,
          worstFoldExcessTotalReturn: 0, evidence: "ok", note: "ok",
        },
        paramNeighborhood: {
          base: { topK: 8, minScoreQuantile: 0.8 }, neighbors: [], sharpPeakSuspected: false,
          evidence: "ok", note: "ok",
        },
        dsr: {
          dsr: null, observedSharpe: null, observedSharpeAnnualized: null, sr0: null,
          skewness: null, kurtosis: null, nObs: 0, trialAttemptsCounted: null,
          trialCountSource: "missing", evidence: "insufficient", note: "test stub",
        },
        shadowAllowed: true,
        input_content_hint: "test",
      },
      falsification: { ok: true, cases: [], failures: [] },
      pitAudit: insufficient,
    });
    expect(pitReject.ok).toBe(false);
    if (!pitReject.ok) expect(pitReject.reason).toMatch(/PIT 数据契约质量失败/);
  });
});
