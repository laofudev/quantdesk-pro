import { describe, expect, it } from "vitest";
import {
  computeDeflatedSharpe,
  expectedMaxSharpeUnderNull,
  normalCdf,
  normalQuantile,
  observedSharpeNonAnnualized,
  sampleKurtosis,
  sampleSkewness,
  trialAttemptsForUpcomingAppend,
} from "./dsr";

function gaussianLike(n: number, mean = 0.001, sd = 0.01, seed = 1): number[] {
  // Deterministic Box-Muller from a simple LCG — tests only.
  let s = seed >>> 0;
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    s = (1664525 * s + 1013904223) >>> 0;
    const u1 = (s + 1) / 4294967297;
    s = (1664525 * s + 1013904223) >>> 0;
    const u2 = (s + 1) / 4294967297;
    const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    out.push(mean + sd * z);
  }
  return out;
}

describe("DSR primitives", () => {
  it("normalCdf / quantile round-trip near 0.5 and 0.975", () => {
    expect(normalCdf(0)).toBeCloseTo(0.5, 5);
    expect(normalQuantile(0.5)).toBeCloseTo(0, 5);
    expect(normalCdf(normalQuantile(0.975))).toBeCloseTo(0.975, 3);
  });

  it("skew / kurtosis on symmetric series ≈ 0 / 3", () => {
    const xs = gaussianLike(200, 0, 1, 42);
    expect(sampleSkewness(xs)!).toBeLessThan(0.4);
    expect(Math.abs(sampleKurtosis(xs)! - 3)).toBeLessThan(0.6);
  });

  it("SR₀ rises with more trials and falls with more observations", () => {
    const a = expectedMaxSharpeUnderNull(60, 1)!;
    const b = expectedMaxSharpeUnderNull(60, 100)!;
    const c = expectedMaxSharpeUnderNull(600, 100)!;
    expect(b).toBeGreaterThan(a);
    expect(c).toBeLessThan(b);
  });

  it("trialAttemptsForUpcomingAppend includes the new attempt", () => {
    expect(trialAttemptsForUpcomingAppend(0)).toBe(1);
    expect(trialAttemptsForUpcomingAppend(7)).toBe(8);
  });
});

describe("computeDeflatedSharpe", () => {
  it("marks insufficient when trial count is missing (does not invent)", () => {
    const r = computeDeflatedSharpe({ returns: gaussianLike(40), trialAttemptsCounted: null });
    expect(r.evidence).toBe("insufficient");
    expect(r.dsr).toBeNull();
    expect(r.trialCountSource).toBe("missing");
    expect(r.note).toMatch(/trialAttemptsCounted/);
  });

  it("marks insufficient when sample too short", () => {
    const r = computeDeflatedSharpe({
      returns: [0.01, -0.02, 0.03],
      trialAttemptsCounted: 5,
      minObs: 8,
    });
    expect(r.evidence).toBe("insufficient");
    expect(r.dsr).toBeNull();
    expect(r.nObs).toBe(3);
  });

  it("omits null returns instead of coercing to 0", () => {
    const r = computeDeflatedSharpe({
      returns: [0.01, null, 0.02, undefined, -0.01, 0.015, 0.0, 0.005, 0.008, -0.004],
      trialAttemptsCounted: 3,
      minObs: 8,
    });
    expect(r.nObs).toBe(8);
    expect(r.evidence).toBe("ok");
    expect(r.dsr).not.toBeNull();
    expect(r.trialCountSource).toBe("experiment_ledger.trialAttemptsCounted");
  });

  it("computes DSR with trials from ledger counter semantics", () => {
    const returns = gaussianLike(80, 0.002, 0.01, 7);
    const few = computeDeflatedSharpe({ returns, trialAttemptsCounted: 1 });
    const many = computeDeflatedSharpe({ returns, trialAttemptsCounted: 200 });
    expect(few.evidence).toBe("ok");
    expect(many.evidence).toBe("ok");
    expect(few.dsr!).toBeGreaterThan(many.dsr!);
    expect(few.observedSharpe).toBe(observedSharpeNonAnnualized(returns));
    expect(few.sr0!).toBeLessThan(many.sr0!);
  });

  it("still returns a durable result object when variance collapses", () => {
    const r = computeDeflatedSharpe({
      returns: Array.from({ length: 20 }, () => 0.01),
      trialAttemptsCounted: 4,
    });
    expect(r.dsr).toBeNull();
    expect(r.evidence).toBe("insufficient");
  });
});
