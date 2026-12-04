import { describe, expect, it } from "vitest";
import type { TradeTick } from "./independent-recalc";
import {
  SHADOW_COMPARE_MIN_COVERAGE_DAYS,
  approxFillsFromTicks,
  buildChampionChallengerCompare,
  buildShadowCompareHints,
  shadowCoverageFromRange,
  tradeConcentrationFromDaily,
} from "./shadow-compare";
import type { StrictValidationResult } from "./strict-validation";

function stubValidation(over: Partial<StrictValidationResult> = {}): StrictValidationResult {
  return {
    ok: true,
    reasons: [],
    splits: { folds: [], finalHoldout: [], split_scheme: "t", purge_embargo: "p", workingDates: [] },
    folds: [],
    merged: {
      foldIndex: -1, testFrom: "2026-01-10", testTo: "2026-01-20",
      days: 8, trades: 40, totalReturn: 0.02, maxDD: -0.05, avgNet: 0.001, omittedNullDays: 0,
    },
    worstFold: {
      foldIndex: 0, testFrom: "2026-01-10", testTo: "2026-01-14",
      days: 4, trades: 12, totalReturn: -0.03, maxDD: -0.04, avgNet: -0.002, omittedNullDays: 0,
    },
    costStress: [],
    confidenceInterval: {
      metric: "avgNet", n: 20, mean: 0.001, se: 0.0005, low: 0, high: 0.002, level: 0.95,
      evidence: "ok", note: "ok",
    },
    excessVsBaseline: {
      baselineLabel: "reference", mergedExcessTotalReturn: 0.01, mergedExcessAvgNet: 0.0005,
      worstFoldExcessTotalReturn: -0.01, evidence: "ok", note: "ok",
    },
    paramNeighborhood: {
      base: { topK: 8, minScoreQuantile: 0.8 }, neighbors: [], sharpPeakSuspected: false,
      evidence: "ok", note: "ok",
    },
    dsr: {
      dsr: 0.6, observedSharpe: 0.2, observedSharpeAnnualized: 3, sr0: 0.1,
      skewness: 0, kurtosis: 3, nObs: 40, trialAttemptsCounted: 3,
      trialCountSource: "experiment_ledger.trialAttemptsCounted", evidence: "ok", note: "ok",
    },
    shadowAllowed: true,
    input_content_hint: "test",
    ...over,
  };
}

describe("shadow compare primitives", () => {
  it("computes trade concentration without inventing days", () => {
    const a = tradeConcentrationFromDaily([
      { date: "2026-01-02", trades: 8 },
      { date: "2026-01-03", trades: 2 },
      { date: "2026-01-06", trades: 0 },
    ]);
    expect(a.maxDayShare).toBeCloseTo(0.8, 5);
    expect(tradeConcentrationFromDaily(null).maxDayShare).toBeNull();
  });

  it("reports approx fills from missing sell refs", () => {
    const ticks: TradeTick[] = [
      {
        date: "2026-01-02", code: "600000.SH", buyPx: 10, sellPx: 10.1, notional: 1e5,
        buyRefAmount: 1e7, sellRefAmount: 1e7, sellRefSource: "bar", weight: 1,
      },
      {
        date: "2026-01-03", code: "600001.SH", buyPx: 10, sellPx: 10.1, notional: 1e5,
        buyRefAmount: 1e7, sellRefAmount: null, sellRefSource: "missing", weight: 1,
      },
    ];
    const r = approxFillsFromTicks(ticks);
    expect(r.count).toBe(1);
    expect(r.rate).toBeCloseTo(0.5, 5);
    expect(approxFillsFromTicks([]).rate).toBeNull();
  });

  it("marks coverage insufficient below predetermined days", () => {
    const short = shadowCoverageFromRange("2026-01-02", "2026-01-04");
    expect(short.coverageMet).toBe(false);
    expect(short.shadowCoverageDays).toBe(3);
    expect(short.requiredCoverageDays).toBe(SHADOW_COMPARE_MIN_COVERAGE_DAYS);
    const ok = shadowCoverageFromRange("2026-01-02", "2026-01-10");
    expect(ok.coverageMet).toBe(true);
  });
});

describe("buildShadowCompareHints / ChampionChallengerCompare", () => {
  it("is not ready when coverage or evidence is thin; never auto-promotes", () => {
    const hints = buildShadowCompareHints({
      validation: stubValidation(),
      ticks: undefined,
      dailyTrades: null,
      shadowFrom: "2026-01-02",
      shadowTo: "2026-01-03",
      admissionOk: true,
    });
    expect(hints.evidence).toBe("insufficient");
    expect(hints.readyForHumanCompare).toBe(false);
    expect(hints.autoPromoteClosed).toBe(true);
    expect(hints.doesNotTouchOfficial).toBe(true);
    expect(hints.signalsImmutable).toBe(true);
    expect(hints.worstInterval?.totalReturn).toBe(-0.03);
  });

  it("ready when admission + coverage + concentration + approx + validation ok", () => {
    const ticks: TradeTick[] = Array.from({ length: 10 }, (_, i) => ({
      date: `2026-01-${String(i + 2).padStart(2, "0")}`,
      code: "600000.SH", buyPx: 10, sellPx: 10.1, notional: 1e5,
      buyRefAmount: 1e7, sellRefAmount: 1e7, sellRefSource: "bar" as const, weight: 1,
    }));
    const daily = ticks.map((t) => ({ date: t.date, trades: 4 }));
    const hints = buildShadowCompareHints({
      validation: stubValidation(),
      ticks,
      dailyTrades: daily,
      shadowFrom: "2026-01-02",
      shadowTo: "2026-01-20",
      admissionOk: true,
    });
    expect(hints.coverageMet).toBe(true);
    expect(hints.approxFillRate).toBe(0);
    expect(hints.tradeConcentrationMaxDayShare).not.toBeNull();
    expect(hints.readyForHumanCompare).toBe(true);
  });

  it("builds compare card from ledger-shaped challenger without touching official", () => {
    const hints = buildShadowCompareHints({
      validation: stubValidation(),
      ticks: [{
        date: "2026-01-02", code: "600000.SH", buyPx: 10, sellPx: 10.1, notional: 1e5,
        buyRefAmount: 1e7, sellRefAmount: 1e7, sellRefSource: "bar", weight: 1,
      }],
      dailyTrades: [{ date: "2026-01-02", trades: 3 }, { date: "2026-01-03", trades: 1 }],
      shadowFrom: "2026-01-02",
      shadowTo: "2026-01-20",
      admissionOk: true,
    });
    const card = buildChampionChallengerCompare({
      championLabel: "B0 official",
      challenger: {
        strategyFamily: "q1",
        hypothesis: "q1 candidate",
        status: "shadow",
        experimentId: "exp_test",
        log_ref: JSON.stringify({
          shadowAdmission: { ok: true, reason: "allowed" },
          compareHints: hints,
        }),
      },
    });
    expect(card.champion.role).toBe("champion");
    expect(card.challenger.role).toBe("challenger");
    expect(card.compare.worstInterval).not.toBeNull();
    expect(card.humanApprovalPath).toBe("settings.research.approve");
    expect(card.compare.autoPromoteClosed).toBe(true);
  });
});
