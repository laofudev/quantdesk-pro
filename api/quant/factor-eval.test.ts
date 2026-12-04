import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ExperimentLedger } from "./experiment-ledger";
import { Q1_FEATURE_PIPELINE, Q1_PRIORS, rankIC } from "./factors";
import {
  appendFactorEvalToLedger,
  evaluateFactorsOnResearchDays,
  FACTOR_EVAL_DEFAULTS,
  REGISTRY_TO_Q1,
} from "./factor-eval";
import { runWalkForward, type ResearchDay } from "./iteration";

function makeDays(n: number, opts?: { noLabels?: boolean; weakCrossSection?: boolean }): ResearchDay[] {
  const out: ResearchDay[] = [];
  const start = Date.parse("2026-01-02T00:00:00Z");
  for (let i = 0; out.length < n; i++) {
    const d = new Date(start + i * 86400_000);
    const wd = d.getUTCDay();
    if (wd === 0 || wd === 6) continue;
    const day = out.length;
    const rowCount = opts?.weakCrossSection ? 10 : 40;
    out.push({
      date: d.toISOString().slice(0, 10),
      rows: Array.from({ length: rowCount }, (_, name) => {
        const signal = name / Math.max(rowCount - 1, 1);
        return {
          code: `600${String(name).padStart(3, "0")}.SH`,
          industry: ["银行", "电子", "医药生物", "计算机"][name % 4]!,
          factors: {
            gap: signal,
            turnover: ((name * 3) % 7) / 10,
            amtToPrev: 1 + signal,
            maSpread: signal / 2,
            ret20: signal / 3,
            amp20: -signal / 4,
            distHigh: -signal / 5,
          },
          // Day-varying noise so IC is not constant (ICIR needs sample std > 0).
          fwdNet: opts?.noLabels
            ? null
            : (signal - 0.5) / 80 + Math.sin(day * 1.7 + name * 0.3) * 0.002 + ((day * name) % 7) * 0.0001,
        };
      }),
    });
  }
  return out;
}

describe("factor evaluation (minimal)", () => {
  it("computes RankIC / ICIR / layers / coverage / turnover on research.days", () => {
    const days = makeDays(40);
    const result = evaluateFactorsOnResearchDays(days);
    expect(result.note).toMatch(/不是新因子挖掘/);
    expect(result.featureParityNote).toMatch(/q1RawFactors/);
    expect(Q1_FEATURE_PIPELINE.sharedCore).toBe("q1RawFactors");
    expect(result.days).toBe(40);
    expect(result.ok).toBe(true);
    expect(result.evidence).toBe("ok");
    const gap = result.factors.find((f) => f.factorId === "gap");
    expect(gap).toBeTruthy();
    expect(gap!.icDays).toBeGreaterThanOrEqual(FACTOR_EVAL_DEFAULTS.minIcDays);
    expect(gap!.rankIcMean).not.toBeNull();
    expect(gap!.icIR).not.toBeNull();
    expect(gap!.coverage).toBeGreaterThan(0.9);
    expect(gap!.layerAvgNet.length).toBe(5);
    expect(gap!.layerAvgNet.every((v) => v != null)).toBe(true);
    expect(gap!.longShortAvgNet).not.toBeNull();
    expect(gap!.baselineAvgNet).not.toBeNull();
    expect(gap!.excessVsBaseline).not.toBeNull();
    expect(gap!.turnoverApprox).not.toBeNull();
    expect(gap!.evidence).toBe("ok");
  });

  it("rankIcMean matches walked.rankIc (same rankIC primitive)", () => {
    const days = makeDays(40);
    const evalResult = evaluateFactorsOnResearchDays(days);
    const walked = runWalkForward(days, { topK: 8, minScoreQuantile: 0.8 }, { trainDays: 12, testDays: 5, embargoDays: 1 });
    expect("status" in walked).toBe(false);
    if ("status" in walked) return;
    for (const id of Object.keys(Q1_PRIORS)) {
      const a = evalResult.rankIcMeanById[id];
      const b = walked.rankIc[id];
      if (a == null && b == null) continue;
      expect(a).toBeCloseTo(b!, 12);
    }
    // Sanity: daily rankIC gate still 30
    const forward = new Map(days[0]!.rows.map((r) => [r.code, r.fwdNet!]));
    const factor = new Map(days[0]!.rows.map((r) => [r.code, r.factors.gap!]));
    expect(rankIC(factor, forward)).not.toBeNull();
  });

  it("marks insufficient when labels missing — does not invent IC", () => {
    const days = makeDays(20, { noLabels: true });
    const result = evaluateFactorsOnResearchDays(days);
    expect(result.ok).toBe(false);
    expect(result.evidence).toBe("insufficient");
    expect(result.factors.every((f) => f.rankIcMean == null && f.evidence === "insufficient")).toBe(true);
    expect(result.reasons.some((r) => /标签|fwdNet|编造/.test(r))).toBe(true);
  });

  it("marks insufficient when cross-section too thin for RankIC", () => {
    const days = makeDays(15, { weakCrossSection: true });
    const result = evaluateFactorsOnResearchDays(days, { minIcDays: 10, minLayerNames: 25 });
    expect(result.evidence).toBe("insufficient");
    expect(result.factors.every((f) => f.icDays === 0)).toBe(true);
  });

  it("appends eval (including failed) to temp ledger, not repo ledger", () => {
    const ledger = new ExperimentLedger(join(mkdtempSync(join(tmpdir(), "fe-")), "ledger.jsonl"));
    const failed = evaluateFactorsOnResearchDays([]);
    const id = appendFactorEvalToLedger(ledger, failed, {
      author: "test",
      data_snapshot_id: "empty",
    });
    expect(id.experiment_id).toBeTruthy();
    expect(ledger.listFailed().length).toBe(1);
    expect(REGISTRY_TO_Q1["auction.gap"]).toBe("gap");
  });
});
