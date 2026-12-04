import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_COST } from "@contracts/quant";
import { ExperimentLedger } from "./experiment-ledger";
import { buildMemStore, FIXTURE_ASOF, FIXTURE_DATE } from "./fixtures/mem-store";
import { buildPreregisteredTimeSplits, walkForwardFolds } from "./iteration";
import type { TradeTick } from "./independent-recalc";
import { Q1_FEATURE_PIPELINE } from "./factors";
import {
  FinalHoldoutGuard,
  appendValidationToLedger,
  canEnterShadow,
  evaluateParamNeighborhood,
  excessVsBaseline,
  meanConfidenceInterval,
  preregisteredParamNeighborhood,
  requestCandidateShadowTracking,
  falsifyCostDouble,
  falsifyDeterministicReplay,
  falsifyFeatureParity,
  falsifyLookahead,
  falsifyPitContract,
  runFalsificationSuite,
  runStrictValidation,
  type ImmutableExperimentInput,
} from "./strict-validation";

function dates(n: number, start = "2026-01-01"): string[] {
  const out: string[] = [];
  const d0 = Date.parse(`${start}T00:00:00Z`);
  for (let i = 0; out.length < n; i++) {
    const d = new Date(d0 + i * 86400_000);
    const wd = d.getUTCDay();
    if (wd === 0 || wd === 6) continue;
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

const sampleTicks: TradeTick[] = [
  {
    date: "2026-01-05", code: "600000.SH", buyPx: 10, sellPx: 10.2, notional: 100_000,
    buyRefAmount: 20_000_000, sellRefAmount: 25_000_000, sellRefSource: "export", weight: 1,
  },
  {
    date: "2026-01-06", code: "000001.SZ", buyPx: 12, sellPx: 11.8, notional: 100_000,
    buyRefAmount: 18_000_000, sellRefAmount: 22_000_000, sellRefSource: "export", weight: 1,
  },
  {
    date: "2026-01-07", code: "300750.SZ", buyPx: 200, sellPx: 202, notional: 100_000,
    buyRefAmount: 30_000_000, sellRefAmount: 28_000_000, sellRefSource: "export", weight: 1,
  },
];

describe("preregistered time splits (reuse walkForwardFolds)", () => {
  it("carves train/validation/test with purge and embargo without forking fold geometry", () => {
    const all = dates(80);
    const cfg = {
      schemeName: "wf_v1",
      trainDays: 20,
      validationDays: 5,
      testDays: 10,
      purgeDays: 1,
      embargoDays: 2,
      finalHoldoutDays: 15,
    };
    const splits = buildPreregisteredTimeSplits(all, cfg);
    expect(splits.finalHoldout).toHaveLength(15);
    expect(splits.split_scheme).toContain("wf_v1");
    expect(splits.purge_embargo).toBe("purge1|embargo2");
    expect(splits.folds.length).toBeGreaterThan(0);
    const raw = walkForwardFolds(splits.workingDates, 20 + 1 + 5, 10, 2);
    expect(splits.folds.length).toBe(raw.length);
    expect(splits.folds[0]!.train).toHaveLength(20);
    expect(splits.folds[0]!.purged).toHaveLength(1);
    expect(splits.folds[0]!.validation).toHaveLength(5);
    expect(splits.folds[0]!.test).toHaveLength(10);
    // Purge sits between train and validation.
    expect(splits.folds[0]!.purged[0]!.localeCompare(splits.folds[0]!.train.at(-1)!)).toBeGreaterThan(0);
  });
});

describe("strict validation + cost stress + no silent 0 for missing final", () => {
  it("rejects dailyNet rows on skippedNoFinal dates", () => {
    const eligible = dates(60);
    const skipped = ["2025-12-31"];
    const input: ImmutableExperimentInput = {
      strategy_family: "b0",
      hypothesis: "bad silent zero",
      author: "test",
      data_snapshot_id: "snap_test",
      cost_version: "cost_v1",
      cost: DEFAULT_COST,
      random_seed: 1,
      eligibleDates: eligible,
      skippedNoFinalDates: skipped,
      dailyNet: [
        ...eligible.slice(0, 40).map((date, i) => ({ date, net: (i % 7) * 0.001 - 0.002, trades: 4 })),
        { date: skipped[0]!, net: 0, trades: 0 },
      ],
      ticks: sampleTicks,
      split: {
        schemeName: "wf_v1", trainDays: 15, validationDays: 3, testDays: 5,
        purgeDays: 1, embargoDays: 1, finalHoldoutDays: 10,
      },
    };
    const result = runStrictValidation(input);
    expect(result.ok).toBe(false);
    expect(result.reasons.some((r) => /无 final/.test(r))).toBe(true);
    expect(result.shadowAllowed).toBe(false);
  });

  it("emits fold + merged metrics, worst fold, and reproducible cost stress", () => {
    const eligible = dates(60);
    const input: ImmutableExperimentInput = {
      strategy_family: "b0",
      hypothesis: "strict ok path",
      author: "test",
      data_snapshot_id: "snap_ok",
      cost_version: "cost_v1",
      cost: DEFAULT_COST,
      random_seed: 42,
      eligibleDates: eligible,
      skippedNoFinalDates: ["2025-12-30"],
      dailyNet: eligible.map((date, i) => ({
        date,
        net: i % 5 === 0 ? null : (i % 9) * 0.001 - 0.003,
        trades: i % 5 === 0 ? 0 : 4,
      })),
      ticks: sampleTicks,
      split: {
        schemeName: "wf_v1", trainDays: 15, validationDays: 3, testDays: 5,
        purgeDays: 1, embargoDays: 1, finalHoldoutDays: 10,
      },
    };
    const result = runStrictValidation(input);
    expect(result.ok).toBe(true);
    expect(result.folds.length).toBeGreaterThan(0);
    expect(result.merged.omittedNullDays).toBeGreaterThanOrEqual(0);
    expect(result.costStress.map((c) => c.multiplier)).toEqual([1, 1.5, 2]);
    expect(new Set(result.costStress.map((c) => c.reproducibleHash)).size).toBe(3);
    expect(result.worstFold).not.toBeNull();
    expect(result.confidenceInterval.metric).toBe("avgNet");
    expect(result.excessVsBaseline.evidence).toBe("insufficient");
    expect(result.paramNeighborhood.evidence).toBe("insufficient");
  });

  it("reports excess vs baseline and param neighborhood when data is provided", () => {
    const eligible = dates(60);
    const dailyNet = eligible.map((date, i) => ({
      date,
      net: 0.001 * ((i % 5) - 2),
      trades: 3,
    }));
    const baselineDailyNet = eligible.map((date, i) => ({
      date,
      net: 0.0005 * ((i % 5) - 2),
      trades: 3,
    }));
    const specs = preregisteredParamNeighborhood({ topK: 8, minScoreQuantile: 0.8 });
    const input: ImmutableExperimentInput = {
      strategy_family: "q1",
      hypothesis: "excess + neighborhood",
      author: "test",
      data_snapshot_id: "snap_ex",
      cost_version: "cost_v1",
      cost: DEFAULT_COST,
      random_seed: 1,
      eligibleDates: eligible,
      skippedNoFinalDates: [],
      dailyNet,
      baselineDailyNet,
      baselineLabel: "b0",
      ticks: sampleTicks,
      paramNeighborhood: {
        base: specs.base,
        neighbors: specs.neighbors.slice(0, 3).map((n, i) => ({
          ...n,
          dailyNet: eligible.map((date, j) => ({
            date,
            net: 0.001 * ((j % 5) - 2) * (1 + (i - 1) * 0.05),
            trades: 3,
          })),
        })),
      },
      split: {
        schemeName: "wf_v1", trainDays: 15, validationDays: 3, testDays: 5,
        purgeDays: 1, embargoDays: 1, finalHoldoutDays: 10,
      },
    };
    const result = runStrictValidation(input);
    expect(result.ok).toBe(true);
    expect(result.excessVsBaseline.evidence).toBe("ok");
    expect(result.excessVsBaseline.mergedExcessAvgNet).not.toBeNull();
    expect(result.paramNeighborhood.evidence).toBe("ok");
    expect(result.paramNeighborhood.neighbors.length).toBeGreaterThan(0);
    expect(meanConfidenceInterval(dailyNet.map((d) => d.net!).filter(Number.isFinite)).evidence).toBe("ok");
    expect(evaluateParamNeighborhood(undefined).evidence).toBe("insufficient");
    expect(excessVsBaseline(dailyNet, undefined, "b0", []).evidence).toBe("insufficient");
  });

  it("requestCandidateShadowTracking blocks without evidence and appends failure", () => {
    const ledger = new ExperimentLedger(join(mkdtempSync(join(tmpdir(), "shadow-adm-")), "ledger.jsonl"));
    const eligible = dates(50);
    const validation = runStrictValidation({
      strategy_family: "q1",
      hypothesis: "admission",
      author: "test",
      data_snapshot_id: "snap_adm",
      cost_version: "cost_v1",
      cost: DEFAULT_COST,
      random_seed: 2,
      eligibleDates: eligible,
      skippedNoFinalDates: [],
      dailyNet: eligible.map((date) => ({ date, net: 0.001, trades: 2 })),
      // no ticks → validation fails
      split: {
        schemeName: "wf_v1", trainDays: 12, validationDays: 3, testDays: 5,
        purgeDays: 1, embargoDays: 1, finalHoldoutDays: 8,
      },
    });
    const blocked = requestCandidateShadowTracking({
      validation,
      falsification: { ok: false, cases: [], failures: ["证据不足"] },
      ledger,
      hypothesis: "candidate",
      author: "test",
      strategy_family: "q1",
    });
    expect(blocked.ok).toBe(false);
    expect(ledger.listFailed().length).toBeGreaterThan(0);
  });

  it("appends failures to experiment ledger without touching official", () => {
    const ledger = new ExperimentLedger(join(mkdtempSync(join(tmpdir(), "sv-")), "ledger.jsonl"));
    const eligible = dates(40);
    const input: ImmutableExperimentInput = {
      strategy_family: "b0",
      hypothesis: "ledger append",
      author: "test",
      data_snapshot_id: "snap_ledger",
      cost_version: "cost_v1",
      cost: DEFAULT_COST,
      random_seed: 7,
      eligibleDates: eligible,
      skippedNoFinalDates: [],
      dailyNet: eligible.map((date) => ({ date, net: 0.001, trades: 2 })),
      // no ticks → cost stress warning → failed
      split: {
        schemeName: "wf_v1", trainDays: 10, validationDays: 2, testDays: 4,
        purgeDays: 1, embargoDays: 1, finalHoldoutDays: 5,
      },
    };
    const validation = runStrictValidation(input);
    expect(validation.ok).toBe(false);
    expect(validation.dsr.evidence).toBe("insufficient");
    expect(validation.dsr.dsr).toBeNull();
    const row = appendValidationToLedger(ledger, input, validation);
    expect(row.status).toBe("failed");
    expect(row.split_scheme).toBe(validation.splits.split_scheme);
    expect(row.purge_embargo).toBe(validation.splits.purge_embargo);
    expect(row.does_not_touch_official).toBe(true);
    expect(ledger.listFailed()).toHaveLength(1);
    expect(ledger.assertResearchOnly().ok).toBe(true);
    const logged = JSON.parse(row.log_ref!);
    expect(logged.dsr).toBeTruthy();
    expect(logged.trialAttemptsCounted).toBe(1);
    // Append resolves trials from ledger (includes this failed attempt); DSR may still be
    // insufficient if OOS sample is thin — never invents numbers.
    expect(logged.dsr.trialCountSource).toBe("experiment_ledger.trialAttemptsCounted");
    expect(validation.dsr.trialAttemptsCounted).toBe(1);
  });

  it("DSR uses ledger trialAttemptsCounted including prior failures", () => {
    const dir = mkdtempSync(join(tmpdir(), "qd-dsr-"));
    const ledger = new ExperimentLedger(join(dir, "ledger.jsonl"));
    ledger.append({
      hypothesis: "failed prior",
      author: "test",
      strategy_family: "q1",
      status: "failed",
      error_type: "timeout",
    });
    ledger.append({
      hypothesis: "failed prior 2",
      author: "test",
      strategy_family: "q1",
      status: "failed",
      error_type: "reject",
    });
    expect(ledger.stats().trialAttemptsCounted).toBe(2);

    const eligible = dates(80);
    const input: ImmutableExperimentInput = {
      strategy_family: "q1",
      hypothesis: "dsr with prior failures",
      author: "test",
      data_snapshot_id: "snap_dsr",
      cost_version: "cost_v1",
      cost: DEFAULT_COST,
      random_seed: 11,
      eligibleDates: eligible,
      skippedNoFinalDates: [],
      dailyNet: eligible.map((date, i) => ({ date, net: 0.0015 + (i % 5) * 0.0002, trades: 3 })),
      ticks: sampleTicks,
      split: {
        schemeName: "wf_v1", trainDays: 12, validationDays: 3, testDays: 8,
        purgeDays: 1, embargoDays: 1, finalHoldoutDays: 8,
      },
      trialAttemptsCounted: 3, // prior 2 failures + this attempt
    };
    const validation = runStrictValidation(input);
    expect(validation.dsr.trialAttemptsCounted).toBe(3);
    expect(validation.dsr.trialCountSource).toBe("experiment_ledger.trialAttemptsCounted");
    const row = appendValidationToLedger(ledger, input, validation);
    const logged = JSON.parse(row.log_ref!);
    expect(logged.dsr.trialAttemptsCounted).toBe(3);
    expect(ledger.stats().trialAttemptsCounted).toBe(3);
  });
});

describe("falsification suite (report §10.2 + PIT contract)", () => {
  it("lookahead: future bar read via pitGuard must fail", () => {
    const store = buildMemStore({ n: 20 });
    const result = falsifyLookahead(store, FIXTURE_DATE, FIXTURE_ASOF);
    expect(result.ok).toBe(true);
    expect(result.id).toBe("lookahead");
  });

  it("pit_contract: future available_time blocks; missing marks insufficient", () => {
    expect(falsifyPitContract(FIXTURE_ASOF).ok).toBe(true);
  });

  it("replay: identical ticks yield identical trades and summary twice", () => {
    expect(falsifyDeterministicReplay(sampleTicks, DEFAULT_COST).ok).toBe(true);
  });

  it("cost double: 2× cost results are reproducible", () => {
    expect(falsifyCostDouble(sampleTicks, DEFAULT_COST).ok).toBe(true);
  });

  it("feature parity: online vs offline entry points match; shared core is disclosed", () => {
    expect(Q1_FEATURE_PIPELINE.sharedCore).toBe("q1RawFactors");
    const bars = Array.from({ length: 60 }, (_, i) => ({
      close: 10 + i * 0.01, high: 10.2 + i * 0.01, low: 9.8 + i * 0.01, amount: 1e7 + i,
    }));
    const result = falsifyFeatureParity({
      auction: { gap: 0.02, turnover: 0.01, amount: 2e7, price: 10.5 },
      bars,
    });
    expect(result.ok).toBe(true);
    expect(result.detail).toMatch(/共享核心=q1RawFactors/);
  });

  it("failed falsification blocks shadow; final holdout opens once", () => {
    const store = buildMemStore({ n: 20 });
    const suite = runFalsificationSuite({
      store,
      decisionDate: FIXTURE_DATE,
      decisionAsOf: FIXTURE_ASOF,
      ticks: sampleTicks,
      cost: DEFAULT_COST,
      featureSample: {
        auction: { gap: 0.01, turnover: 0.02, amount: 1e7, price: 11 },
        bars: [{ close: 10, high: 11, low: 9, amount: 1e7 }],
      },
    });
    expect(suite.ok).toBe(true);

    const eligible = dates(50);
    const validation = runStrictValidation({
      strategy_family: "b0",
      hypothesis: "shadow gate",
      author: "test",
      data_snapshot_id: "snap_shadow",
      cost_version: "cost_v1",
      cost: DEFAULT_COST,
      random_seed: 3,
      eligibleDates: eligible,
      skippedNoFinalDates: [],
      dailyNet: eligible.map((date, i) => ({ date, net: 0.001 * ((i % 3) - 1), trades: 3 })),
      ticks: sampleTicks,
      split: {
        schemeName: "wf_v1", trainDays: 12, validationDays: 3, testDays: 5,
        purgeDays: 1, embargoDays: 1, finalHoldoutDays: 8,
      },
    });
    expect(canEnterShadow({ validation, falsification: suite }).ok).toBe(true);

    const blocked = canEnterShadow({
      validation,
      falsification: { ok: false, cases: [], failures: ["replay: broken"] },
    });
    expect(blocked.ok).toBe(false);

    const guard = new FinalHoldoutGuard();
    expect(guard.open("hash_a").ok).toBe(true);
    expect(guard.open("hash_a").ok).toBe(false);
    expect(guard.open("hash_b").ok).toBe(false);
  });
});
