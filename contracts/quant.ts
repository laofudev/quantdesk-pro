import { z } from "zod";

export const strategyIdSchema = z.enum(["b0", "q1"]);
export const stageSchema = z.enum(["live", "final"]);
export const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export type StrategyId = z.infer<typeof strategyIdSchema>;
export type AuctionStage = z.infer<typeof stageSchema>;

export interface DegradeReason {
  code: string;
  source: string;
  detail?: string;
  affected?: number;
  at: number;
}

export interface ExplainComponent {
  key: string;
  label: string;
  raw?: number | null;
  z?: number;
  pct?: number;
  weight?: number;
  contribution: number;
}

export interface ExplainRule {
  rule: string;
  value: number | string;
  threshold: number | string;
  hit: boolean;
}

/** T0 sub-scores stored per pick (B0 1.4.0+). Older rows do not have it. */
export interface T0Parts { t0: number; catalyst: number; safety: number; confirm: number }

export interface PickExplanation {
  /** Additive in 1.4.0. Never read by scoring. */
  t0Parts?: T0Parts;
  components: ExplainComponent[];
  rules: ExplainRule[];
  notes: string[];
}

export interface PickDTO {
  code: string;
  name: string;
  rank: number;
  score: number;
  weight: number;
  industry: string;
  board: string;
  gap: number | null;
  amount: number | null;
  turnover: number | null;
  volRatio: number | null;
  tradable: boolean;
  blockReason: string | null;
  explain: PickExplanation;
}

/** Display-only channel row. Elasticity does not add a position unless `inBook` is already true. */
export interface ChannelPickDTO {
  code: string;
  name: string;
  rank: number;
  score: number;
  industry: string;
  volRatio: number | null;
  inBook: boolean;
  tag: string;
}

export interface RunLedgerDTO {
  emptyPicks: boolean;
  pickCount: number;
  coverage: number | null;
  got: number | null;
  expected: number | null;
  strategyVersion: string;
  reason: string | null;
  runStatus: "done" | "held" | "skipped" | "no_tape";
}

export interface RunDTO {
  runId: string;
  date: string;
  asOf: number;
  startedAt: number;
  official: boolean;
  late: boolean;
  kind?: string;
  status: string;
  strategyId: StrategyId;
  version: string;
  configHash: string;
  exposure: number;
  targets: PickDTO[];
  vetoed: { code: string; reasons: string[] }[];
  funnel: { step: string; remain: number; removed: number }[];
  stages: { name: string; ms: number }[];
  degrade: DegradeReason[];
  auctionSource?: string | null;
  auctionSourceLabel?: string | null;
  /** B0 1.2.0 extra channels. Official weights stay on `targets` only. */
  channels?: { elasticity: ChannelPickDTO[]; defense: ChannelPickDTO[] };
  /** Per hard filter: names removed by a real value, and names skipped because that value was missing. */
  filterStats?: FilterStatDTO[];
  /** B0 run facts: VWAP sanity, the internal-regime weights actually used, and how many defense names entered the 8. */
  b0Diag?: B0RunDiag;
  /** Forward-ledger facts so empty picks ≠ system did not run. */
  ledger?: RunLedgerDTO | null;
}

/** Official-key rows that are forward-ledger placeholders, not a finished 09:26 pipeline. */
export const OFFICIAL_PLACEHOLDER_STATUSES = ["held", "skipped", "no_tape"] as const;
export const LEDGER_PLACEHOLDER_KIND = "ledger_placeholder" as const;

export function isOfficialPlaceholder(row: {
  status?: string | null;
  kind?: string | null;
} | null | undefined): boolean {
  if (!row) return false;
  if (row.kind === LEDGER_PLACEHOLDER_KIND) return true;
  return row.status != null && (OFFICIAL_PLACEHOLDER_STATUSES as readonly string[]).includes(row.status);
}

/**
 * Homepage 选股区 pick order.
 * Empty ledger placeholders must never replace a manual/shadow list that already has picks.
 * Real official pipelines (including done-with-zero after risk filters) still win.
 */
export function pickHomeSelectRun<T extends {
  runId: string;
  official: boolean;
  kind?: string | null;
  status?: string | null;
  targets: readonly unknown[];
}>(input: {
  view: "official" | "shadow" | "diff";
  focused: T | null;
  official: T | null;
  shadows: T[];
}): { current: T | null; showingManualInMain: boolean; ledgerRun: T | null } {
  if (input.view === "diff") {
    return { current: null, showingManualInMain: false, ledgerRun: null };
  }

  const ledgerOfficial = input.official && isOfficialPlaceholder(input.official) ? input.official : null;
  const ledgerProvisional = input.shadows.find((s) => isOfficialPlaceholder(s)) ?? null;
  const ledgerRun = ledgerOfficial ?? ledgerProvisional;

  const usableShadows = () => {
    const withPicks = input.shadows.find((s) => s.targets.length > 0 && !isOfficialPlaceholder(s));
    if (withPicks) return withPicks;
    return input.shadows.find((s) => !isOfficialPlaceholder(s)) ?? null;
  };

  if (input.view === "shadow") {
    return { current: usableShadows(), showingManualInMain: false, ledgerRun };
  }

  if (input.focused) {
    return {
      current: input.focused,
      showingManualInMain: !input.focused.official,
      ledgerRun,
    };
  }

  const realOfficial = input.official && !isOfficialPlaceholder(input.official) ? input.official : null;
  if (realOfficial) {
    return { current: realOfficial, showingManualInMain: false, ledgerRun: null };
  }

  const shadow = usableShadows();
  return {
    current: shadow,
    showingManualInMain: Boolean(shadow),
    ledgerRun,
  };
}

/** One side of a C/D contrast run (simulation only). */
export type ContrastSideDTO = {
  runId: string;
  asOf: number;
  version: string;
  configHash: string;
  targets: PickDTO[];
  degrade: DegradeReason[];
  source: string | null;
};

/** One day of C (formula composite) beside D (official). C is simulation only: no orders, never in the ledger. */
export interface ContrastDayDTO {
  date: string;
  /** D: the official b0 run for that day, or null. */
  d: RunDTO | null;
  /** C: the contrast run, or null (no record before the C job was deployed). */
  c: ContrastSideDTO | null;
  /**
   * Open-source / manual C↔D: nine-tier D contrast from the same 09:25 tape.
   * Null when only the legacy C-only contrast job has run.
   */
  dContrast?: ContrastSideDTO | null;
  /** Codes in both top lists. */
  overlap: string[];
  simulationOnly: true;
}

/** Codes present in both lists, in the order of the first list. */
export function overlapCodes(a: readonly { code: string }[], b: readonly { code: string }[]): string[] {
  const inB = new Set(b.map((x) => x.code));
  return a.map((x) => x.code).filter((code) => inB.has(code));
}

export interface FilterStatDTO { rule: string; eliminated: number; skipped: number }

export interface B0RunDiag {
  vwapPremiumVsOpen: { maxAbs: number; p99Abs: number; sample: number } | null;
  vwapUnitFallbacks: number;
  weights: { ethan: number; lucas: number; edwin: number; sophia: number; mia: number; regime: string; switched: boolean };
  /** Internal regime from judgeRegime, plus the separate homepage Q1 ladder. */
  regime?: { internal: string; label: string; tm: number; downConfirms: string[]; upConfirms: string[]; unavailable: string[]; note: string | null; source?: "ALPHAX_API" | "LOCAL"; calibrationReason?: string | null; q1Regime: string; q1Exposure: number };
  defenseCandidates: number;
  defenseUsed: number;
  /** Whether the 2026-12-02 formula is ranking this run, or only sitting beside the official score. */
  synthNote?: string;
  /**
   * Research/shadow coarse-industry sector bonus diagnostics.
   * Official runs leave this undefined or note that the switch was ignored.
   */
  sectorBonusNote?: string;
  /** Live circuit breaker and the position mode that turned it into exposure. */
  breaker?: { status: "RISK_OFF" | "RISK_REDUCE" | "NORMAL"; reason: string; tm: number; downRatio: number; regime: string; positionMode: string; exposure: number; regimeExposure: number };
}

export const POSITION_MODES = ["always", "skip_reduce", "skip_off", "skip_both", "regime_exposure"] as const;
export const positionModeSchema = z.enum(POSITION_MODES);
export type PositionMode = z.infer<typeof positionModeSchema>;

export const costConfigSchema = z.object({
  commission: z.number().min(0).max(0.01),
  minFee: z.number().min(0).max(100),
  stampSell: z.number().min(0).max(0.01),
  transfer: z.number().min(0).max(0.001),
  capacityRatio: z.number().min(0).max(1),
  slippageTiers: z.array(z.object({ maxAmount: z.number().positive(), rate: z.number().min(0).max(0.1) })).min(1),
});

export const strategyConfigSchema = z.object({
  id: strategyIdSchema,
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  topK: z.union([z.literal(4), z.literal(8), z.literal(12)]),
  minAuctionAmount: z.number().min(0),
  minTurnover: z.number().min(0),
  minVolRatio: z.number().min(0),
  minPrice: z.number().positive(),
  maxPrice: z.number().positive(),
  excludeST: z.boolean(),
  excludeBSE: z.boolean(),
  nearHighVeto: z.boolean(),
  /** B0 1.2.0 defaults this off. Missing means off for b0 and on for q1. */
  priceBandEnabled: z.boolean().optional(),
  /** Missing means on for b0 (exclude open > 9.5% and < -5%) and off for q1. */
  openBandEnabled: z.boolean().optional(),
  maxOpenPct: z.number().optional(),
  minOpenPct: z.number().optional(),
  /** Missing means off for b0 (pure sort) and on for q1. */
  enforceIndustryCap: z.boolean().optional(),
  minScoreQuantile: z.number().min(0).max(1),
  coldStartPrior: z.boolean(),
  capital: z.number().positive().max(1e12).default(1_000_000),
  factorWeights: z.record(z.string(), z.number()).optional(),
  madClip: z.boolean().default(false),
  neutralizeIndustry: z.boolean().default(false),
  /** B0 only. Missing means B0_POSITION_MODE, then skip_both (no orders on RISK_REDUCE or RISK_OFF). */
  positionMode: positionModeSchema.optional(),
  /**
   * B0 only. Missing or false keeps the nine-row weighted score on shadow/backtest.
   * True uses the 2026-12-02 formula on shadow and backtest.
   * Official 09:26 B0 always ranks with the 12-02 formula (see C_RANKING_PINS), regardless of this saved flag.
   */
  alphaxSynth: z.boolean().optional(),
  /**
   * B0 only. Research/shadow coarse-industry sector bonus on the 12-02 formula.
   * Missing or false = off. True: same-day `_boost` exact `industry` hit → Lucas×1.5 then final×1.08.
   * Official 09:26 pins this off (C_RANKING_PINS). Does not use `ths_industry` and does not knock out warning industries.
   */
  alphaxSectorBonus: z.boolean().optional(),
  /**
   * B0 only. 小额打折按竞价成交额 (fix #3 / N2). Missing or false = off = the T-1 full-day amount basis.
   * True: the "<2000万 ×0.5" liquidity discount uses the same-day auction amount (< 20,000,000 CNY).
   * T-1 turnover (<0.2% ×0.7) is unchanged. Not in DEFAULT_CONFIGS: the default object and its hash stay as they were.
   * Official 09:26 pins this off (C_RANKING_PINS); the 12-02 formula already applies its own auction-amount mult.
   */
  smallAmountByAuction: z.boolean().optional(),
  cost: costConfigSchema,
});
export type StrategyConfig = z.infer<typeof strategyConfigSchema>;

/**
 * Path C ranking pins. Official 09:26 B0 uses the same pins so the ledger list matches C's sort,
 * even when the saved config still has alphaxSynth off (the old D default).
 */
export const C_RANKING_PINS = {
  alphaxSynth: true,
  alphaxSectorBonus: false,
  smallAmountByAuction: false,
} as const;

/**
 * Path D ranking pins (nine-tier regime weights). Contrast / open-source morning select only.
 * Does not change official 09:26 ranking (official always uses C_RANKING_PINS).
 */
export const D_RANKING_PINS = {
  alphaxSynth: false,
  alphaxSectorBonus: false,
  smallAmountByAuction: false,
} as const;

/**
 * First Shanghai calendar day whose official 09:26 B0 ledger is ranked with C_RANKING_PINS (PR #24).
 * Days before this keep the historical nine-weight D ranking in the ledger; the UI uses this cut
 * only to label「钉死前历史对照」vs「钉死后一致性校验」. Changing this does not change ranking code.
 */
export const OFFICIAL_C_RANKING_SINCE = "2026-12-04";

/** UI / contrast mode for a trading day relative to the official C-ranking cutover. */
export function contrastModeForDate(date: string): "history" | "consistency" {
  return date >= OFFICIAL_C_RANKING_SINCE ? "consistency" : "history";
}

export const DEFAULT_COST = {
  commission: 0.00025,
  minFee: 5,
  stampSell: 0.0005,
  transfer: 0.00001,
  capacityRatio: 0.05,
  slippageTiers: [
    { maxAmount: 10_000_000, rate: 0.003 },
    { maxAmount: 50_000_000, rate: 0.0015 },
    { maxAmount: Number.MAX_SAFE_INTEGER, rate: 0.0008 },
  ],
} satisfies z.infer<typeof costConfigSchema>;

export const DEFAULT_CONFIGS: Record<StrategyId, StrategyConfig> = {
  b0: {
    id: "b0", version: "1.4.0", topK: 8, minAuctionAmount: 5_000_000,
    minTurnover: 0.005, minVolRatio: 1, minPrice: 2, maxPrice: 100,
    excludeST: true, excludeBSE: true, nearHighVeto: true,
    priceBandEnabled: false, openBandEnabled: true, maxOpenPct: 9.5, minOpenPct: -5, enforceIndustryCap: false,
    minScoreQuantile: 0, coldStartPrior: false, capital: 1_000_000, madClip: false, neutralizeIndustry: false, positionMode: "skip_both", cost: DEFAULT_COST,
  },
  q1: {
    id: "q1", version: "1.0.0", topK: 8, minAuctionAmount: 2_000_000,
    minTurnover: 0, minVolRatio: 0, minPrice: 2, maxPrice: 100,
    excludeST: true, excludeBSE: true, nearHighVeto: false,
    priceBandEnabled: true, openBandEnabled: false, enforceIndustryCap: true,
    minScoreQuantile: 0.8, coldStartPrior: true, capital: 1_000_000, madClip: true, neutralizeIndustry: true, cost: DEFAULT_COST,
  },
};

export const FACTOR_REGISTRY = [
  { id: "auction.turnover", family: "auction", label: "竞价换手", phase: "auction", direction: 1, formula: "竞价成交额 ÷ 流通市值" },
  { id: "auction.amtToPrev", family: "auction", label: "竞价额比", phase: "auction", direction: 1, formula: "竞价成交额 ÷ T-1 成交额" },
  { id: "auction.gap", family: "auction", label: "竞价涨幅", phase: "auction", direction: 1, formula: "竞价价 ÷ 昨收 − 1" },
  { id: "auction.drift", family: "auction", label: "竞价漂移", phase: "auction", direction: 1, formula: "final 涨幅 − 09:20 live 涨幅" },
  { id: "pv.maSpread", family: "pv", label: "均线离散", phase: "pre", direction: 1, formula: "MA5/MA20−1 + MA20/MA60−1" },
  { id: "pv.ret20", family: "pv", label: "20 日动量", phase: "pre", direction: 1, formula: "C[T-1]/C[T-21]−1" },
  { id: "pv.amp20", family: "risk", label: "20 日振幅", phase: "pre", direction: -1, formula: "mean((H−L)/昨收)" },
  { id: "risk.distHigh20", family: "risk", label: "距 20 日高点", phase: "auction", direction: -1, formula: "竞价价/max(H)−1" },
] as const;

export const BOARD_LIMITS = { SH_MAIN: 0.1, SZ_MAIN: 0.1, CHINEXT: 0.2, STAR: 0.2, BSE: 0.3 } as const;
