/**
 * Minimal Deflated Sharpe Ratio (Bailey & López de Prado).
 *
 * Corrects observed Sharpe for: number of trials, non-normality (skew / kurtosis),
 * and sample length. Uses experiment-ledger trialAttemptsCounted (includes failed
 * trials) — does not invent a parallel counter that would drop failures.
 *
 * Returns evidence=insufficient + dsr=null when sample, trials, or series are too thin.
 * Does not touch official / 09:26 / C_RANKING_PINS.
 */

export type DsrEvidence = "ok" | "insufficient";

export interface DsrInput {
  /** Per-period returns (e.g. daily net). Null/NaN omitted; never coerced to 0. */
  returns: Array<number | null | undefined>;
  /**
   * Total trial attempts already recorded for the search / ledger scope,
   * including failed / rejected / timed-out trials (ExperimentLedger.stats().trialAttemptsCounted).
   * Pass the count that will include the current attempt (typically prior + 1).
   */
  trialAttemptsCounted: number | null | undefined;
  /** Trading periods per year for the annualized Sharpe companion field only. */
  periodsPerYear?: number;
  /** Minimum finite returns required before moments / DSR are computed. */
  minObs?: number;
}

export interface DsrResult {
  /** Deflated Sharpe = Φ(z); null when evidence insufficient. */
  dsr: number | null;
  /** Non-annualized observed Sharpe (mean/sd). */
  observedSharpe: number | null;
  /** Annualized companion (same convention as metrics.sharpeRatio). */
  observedSharpeAnnualized: number | null;
  /** Expected maximum Sharpe under null given N trials (same units as observedSharpe). */
  sr0: number | null;
  skewness: number | null;
  /** Non-excess kurtosis (normal ≈ 3). */
  kurtosis: number | null;
  nObs: number;
  /** Trials used for SR₀; null when not supplied / invalid. */
  trialAttemptsCounted: number | null;
  /** Source label — always the ledger counter, never a success-only filter. */
  trialCountSource: "experiment_ledger.trialAttemptsCounted" | "missing";
  evidence: DsrEvidence;
  note: string;
}

const EULER_MASCHERONI = 0.5772156649015329;
const DEFAULT_MIN_OBS = 8;
const DEFAULT_PERIODS = 244;

function finiteReturns(returns: Array<number | null | undefined>): number[] {
  const out: number[] = [];
  for (const value of returns) {
    if (value == null || !Number.isFinite(value)) continue;
    out.push(value);
  }
  return out;
}

/** Sample skewness (bias-corrected). */
export function sampleSkewness(xs: number[]): number | null {
  const n = xs.length;
  if (n < 3) return null;
  const mean = xs.reduce((s, x) => s + x, 0) / n;
  let m2 = 0;
  let m3 = 0;
  for (const x of xs) {
    const d = x - mean;
    m2 += d * d;
    m3 += d * d * d;
  }
  m2 /= n;
  m3 /= n;
  if (!(m2 > 0)) return null;
  const g1 = m3 / Math.pow(m2, 1.5);
  return Math.sqrt(n * (n - 1)) / (n - 2) * g1;
}

/** Sample non-excess kurtosis (normal ≈ 3), bias-corrected. */
export function sampleKurtosis(xs: number[]): number | null {
  const n = xs.length;
  if (n < 4) return null;
  const mean = xs.reduce((s, x) => s + x, 0) / n;
  let m2 = 0;
  let m4 = 0;
  for (const x of xs) {
    const d = x - mean;
    const d2 = d * d;
    m2 += d2;
    m4 += d2 * d2;
  }
  m2 /= n;
  m4 /= n;
  if (!(m2 > 0)) return null;
  const g2 = m4 / (m2 * m2) - 3; // excess
  const excess = ((n - 1) / ((n - 2) * (n - 3))) * ((n + 1) * g2 + 6);
  return excess + 3;
}

/** Non-annualized Sharpe = mean / sample sd. */
export function observedSharpeNonAnnualized(xs: number[]): number | null {
  if (xs.length < 2) return null;
  const mean = xs.reduce((s, x) => s + x, 0) / xs.length;
  const variance = xs.reduce((s, x) => s + (x - mean) ** 2, 0) / (xs.length - 1);
  const sd = Math.sqrt(variance);
  if (!(sd > 0)) return null;
  return mean / sd;
}

/** Standard normal CDF via erf. */
export function normalCdf(x: number): number {
  return 0.5 * (1 + erf(x / Math.SQRT2));
}

function erf(x: number): number {
  // Abramowitz & Stegun 7.1.26
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const a1 = 0.254829592;
  const a2 = -0.284496736;
  const a3 = 1.421413741;
  const a4 = -1.453152027;
  const a5 = 1.061405429;
  const p = 0.3275911;
  const t = 1 / (1 + p * ax);
  const y = 1 - (((((a5 * t + a4) * t) + a3) * t + a2) * t + a1) * t * Math.exp(-ax * ax);
  return sign * y;
}

/**
 * Approximate Φ⁻¹ (Acklam). Accurate enough for SR₀ / DSR diagnostics.
 */
export function normalQuantile(p: number): number {
  if (!(p > 0 && p < 1)) {
    if (p <= 0) return Number.NEGATIVE_INFINITY;
    return Number.POSITIVE_INFINITY;
  }
  const a = [
    -3.969683028665376e+01, 2.209460984245205e+02, -2.759285104469687e+02,
    1.383577518672690e+02, -3.066479806614716e+01, 2.506628277459239e+00,
  ];
  const b = [
    -5.447609879822406e+01, 1.615858368580409e+02, -1.556989798598866e+02,
    6.680131188771972e+01, -1.328068155288572e+01,
  ];
  const c = [
    -7.784894002430293e-03, -3.223964580411365e-01, -2.400758277161838e+00,
    -2.549732539343734e+00, 4.374664141464968e+00, 2.938163982698783e+00,
  ];
  const d = [
    7.784695709041462e-03, 3.224671290700398e-01, 2.445134137142996e+00,
    3.754408661907416e+00,
  ];
  const plow = 0.02425;
  const phigh = 1 - plow;
  let q: number;
  if (p < plow) {
    q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!)
      / ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1);
  }
  if (p > phigh) {
    q = Math.sqrt(-2 * Math.log(1 - p));
    return -(((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!)
      / ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1);
  }
  q = p - 0.5;
  const r = q * q;
  return (((((a[0]! * r + a[1]!) * r + a[2]!) * r + a[3]!) * r + a[4]!) * r + a[5]!) * q
    / (((((b[0]! * r + b[1]!) * r + b[2]!) * r + b[3]!) * r + b[4]!) * r + 1);
}

/**
 * Expected maximum Sharpe under the null of true SR=0 given N independent trials.
 * SR₀ ≈ √(1/(n-1)) · ((1-γ)Φ⁻¹(1-1/N) + γ Φ⁻¹(1-1/(N e)))
 */
export function expectedMaxSharpeUnderNull(nObs: number, nTrials: number): number | null {
  if (!(nObs >= 2) || !(nTrials >= 1) || !Number.isFinite(nTrials)) return null;
  const n = Math.max(1, Math.floor(nTrials));
  const sigmaSr = Math.sqrt(1 / (nObs - 1));
  // N=1: expected max of a single null-Sharpe draw is 0 (Φ⁻¹(0) is undefined).
  if (n === 1) return 0;
  const z1 = normalQuantile(1 - 1 / n);
  const z2 = normalQuantile(1 - 1 / (n * Math.E));
  if (!Number.isFinite(z1) || !Number.isFinite(z2)) return null;
  return sigmaSr * ((1 - EULER_MASCHERONI) * z1 + EULER_MASCHERONI * z2);
}

function insufficient(
  note: string,
  partial: Partial<DsrResult> & { nObs: number; trialAttemptsCounted: number | null; trialCountSource: DsrResult["trialCountSource"] },
): DsrResult {
  return {
    dsr: null,
    observedSharpe: partial.observedSharpe ?? null,
    observedSharpeAnnualized: partial.observedSharpeAnnualized ?? null,
    sr0: null,
    skewness: partial.skewness ?? null,
    kurtosis: partial.kurtosis ?? null,
    nObs: partial.nObs,
    trialAttemptsCounted: partial.trialAttemptsCounted,
    trialCountSource: partial.trialCountSource,
    evidence: "insufficient",
    note,
  };
}

/**
 * Compute DSR. Never invents returns or trial counts.
 * Failure / thin evidence → dsr=null, evidence=insufficient (still a durable result object).
 */
export function computeDeflatedSharpe(input: DsrInput): DsrResult {
  const minObs = input.minObs ?? DEFAULT_MIN_OBS;
  const periods = input.periodsPerYear ?? DEFAULT_PERIODS;
  const xs = finiteReturns(input.returns);
  const nObs = xs.length;
  const trialsRaw = input.trialAttemptsCounted;
  const trialsOk = trialsRaw != null && Number.isFinite(trialsRaw) && trialsRaw >= 1;
  const trialAttemptsCounted = trialsOk ? Math.floor(trialsRaw!) : null;
  const trialCountSource: DsrResult["trialCountSource"] = trialsOk
    ? "experiment_ledger.trialAttemptsCounted"
    : "missing";

  if (!trialsOk) {
    return insufficient(
      "证据不足：缺少实验总账试验次数（trialAttemptsCounted，须含失败试验）；DSR=null，不编造。",
      { nObs, trialAttemptsCounted: null, trialCountSource },
    );
  }
  if (nObs < minObs) {
    return insufficient(
      `证据不足：收益序列有效样本 n=${nObs} < minObs=${minObs}；DSR=null，不编造。`,
      { nObs, trialAttemptsCounted, trialCountSource },
    );
  }

  const observedSharpe = observedSharpeNonAnnualized(xs);
  const skewness = sampleSkewness(xs);
  const kurtosis = sampleKurtosis(xs);
  const observedSharpeAnnualized = observedSharpe == null ? null : observedSharpe * Math.sqrt(periods);

  if (observedSharpe == null || skewness == null || kurtosis == null) {
    return insufficient(
      "证据不足：无法估计 Sharpe／偏度／峰度（方差为 0 或样本过短）；DSR=null。",
      {
        nObs,
        trialAttemptsCounted,
        trialCountSource,
        observedSharpe,
        observedSharpeAnnualized,
        skewness,
        kurtosis,
      },
    );
  }

  const sr0 = expectedMaxSharpeUnderNull(nObs, trialAttemptsCounted!);
  if (sr0 == null) {
    return insufficient(
      "证据不足：无法估计零假设下的期望最大 Sharpe（SR₀）；DSR=null。",
      {
        nObs,
        trialAttemptsCounted,
        trialCountSource,
        observedSharpe,
        observedSharpeAnnualized,
        skewness,
        kurtosis,
      },
    );
  }

  // σ̂(SR̂) = √[ (1 − γ₃ SR̂ + (γ₄ − 1)/4 SR̂²) / (n − 1) ]
  const denomInside = 1 - skewness * observedSharpe + ((kurtosis - 1) / 4) * observedSharpe * observedSharpe;
  if (!(denomInside > 0) || !Number.isFinite(denomInside)) {
    return insufficient(
      `证据不足：Sharpe 估计方差非正（1−γ₃SR+(γ₄−1)/4 SR²=${denomInside}）；DSR=null。`,
      {
        nObs,
        trialAttemptsCounted,
        trialCountSource,
        observedSharpe,
        observedSharpeAnnualized,
        skewness,
        kurtosis,
        // sr0 still meaningful but we withhold DSR
      },
    );
  }

  const se = Math.sqrt(denomInside / (nObs - 1));
  if (!(se > 0) || !Number.isFinite(se)) {
    return insufficient(
      "证据不足：Sharpe 标准误无效；DSR=null。",
      {
        nObs,
        trialAttemptsCounted,
        trialCountSource,
        observedSharpe,
        observedSharpeAnnualized,
        skewness,
        kurtosis,
      },
    );
  }

  const z = (observedSharpe - sr0) / se;
  const dsr = normalCdf(z);
  return {
    dsr,
    observedSharpe,
    observedSharpeAnnualized,
    sr0,
    skewness,
    kurtosis,
    nObs,
    trialAttemptsCounted,
    trialCountSource,
    evidence: "ok",
    note: `DSR=${dsr.toFixed(4)}（SR̂=${observedSharpe.toFixed(4)}, SR₀=${sr0.toFixed(4)}, n=${nObs}, N_trials=${trialAttemptsCounted}, γ₃=${skewness.toFixed(3)}, γ₄=${kurtosis.toFixed(3)}；试验数=experiment_ledger.trialAttemptsCounted，含失败）`,
  };
}

/** Resolve trial count for DSR: ledger total + 1 for the about-to-append attempt (includes failures). */
export function trialAttemptsForUpcomingAppend(ledgerStatsTrialAttemptsCounted: number): number {
  const prior = Number.isFinite(ledgerStatsTrialAttemptsCounted) ? Math.max(0, Math.floor(ledgerStatsTrialAttemptsCounted)) : 0;
  return prior + 1;
}
