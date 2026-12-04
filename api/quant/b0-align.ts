/**
 * B0 1.2.0 selection alignment to the Alpha-X Lab 自定义筛选 values captured on 2026-12-01.
 *
 * This is a rule alignment, not a profitability redesign. Buy/sell prices and the cost model
 * stay on the existing path (auction buy, next close sell). 盘中走强 is a T-day close posterior
 * and is intentionally not applied on the 09:26 path.
 *
 * Volume-ratio names — do not mix them:
 *   (A) dayVolumeRatio  当日量比 = auction volume ÷ (5-day average daily volume / 240)
 *       = Tushare stk_auction.volume_ratio × 2.4. Stored on StoreAuction.volRatio.
 *       The ×2.4 is our convention, not an Alpha-X field: Tushare's volume_ratio is
 *       auction shares ÷ 5-day average daily volume in lots (手). The platform's 当日量比
 *       divides that daily average by 240 minutes first. The two definitions differ by exactly 2.4.
 *       Used for 最低量比 ≥ 1.0, and assigned to (C) below. Official, shadow and backtest share this.
 *   (B) auctionVolRatio5d  竞价量比 = today auction volume ÷ mean auction volume over the
 *       previous 5 trading days that actually have a positive final auction print.
 *       A day with no print is left out, not filled with zero. Fewer than 3 such days → null,
 *       and the ≥1 filter skips with AUCTION_VOL_RATIO_LOW_SKIPPED. Same function on all three chains.
 *   (C) trackVolumeRatio  四轨道 / 诱多 / 高弹性 / 防御放宽量比.
 *       The live form did not publish a third formula. Until one is proven, (C) is definition (A),
 *       exposed under its own name so a later change cannot silently reuse (B).
 *       2026-12-02 的 20 只对过供应商值、Tushare 原值和日线补算。这份仓库里拿不到这三列，
 *       所以量比定义没有改。见 volume-ratio-measure.ts。
 */
import type { Board } from "./board";
import { boardOf } from "./board";

export const LIVE_AGENT_WEIGHTS = { ethan: 0.2, lucas: 0.1, edwin: 0.25, sophia: 0.35, mia: 0.1 } as const;

export type AgentWeightSet = { ethan: number; lucas: number; edwin: number; sophia: number; mia: number };

/** 现场「过高涨幅排除」是 > 9.5%，恰好 9.5% 仍可通过初筛。初筛文案没有科创例外。 */
export const LIVE_OPEN_MAX_PCT = 9.5;
export const LIVE_OPEN_MIN_PCT = -5;

/**
 * 市值控件 10000 ~ 10000000 万，帮助文案「总市值区间(万元)」。
 * 判断：数值 × 1 万元 = 1 亿元 ~ 1000 亿元（1e8 ~ 1e11 元）。
 * 不用流通市值 floatMcap 代替总市值。Tushare daily_basic.total_mv 单位是万元，入库时换成元。
 */
export const TOTAL_MCAP_MIN_YUAN = 10_000 * 10_000;
export const TOTAL_MCAP_MAX_YUAN = 10_000_000 * 10_000;

export const PHASE1_KEEP = 50;

/** (C) ← (A). See the file header. */
export function trackVolumeRatio(dayVolumeRatio: number | null | undefined): number | null {
  if (dayVolumeRatio == null || !Number.isFinite(dayVolumeRatio) || dayVolumeRatio <= 0) return null;
  return dayVolumeRatio;
}

/** (B) 今日竞价量 ÷ 近 5 日均竞价量. */
export function auctionVolumeRatio5d(todayVolume: number | null | undefined, avgAuctionVolume: number | null | undefined): number | null {
  if (todayVolume == null || avgAuctionVolume == null || !(todayVolume > 0) || !(avgAuctionVolume > 0)) return null;
  return todayVolume / avgAuctionVolume;
}

export function auctionVolatilityPct(high: number | null | undefined, low: number | null | undefined, preClose: number | null | undefined): number | null {
  if (high == null || low == null || preClose == null || !(preClose > 0) || !(high >= low)) return null;
  return ((high - low) / preClose) * 100;
}

export function vwapPremiumPct(vwap: number | null | undefined, preClose: number | null | undefined): number | null {
  if (vwap == null || preClose == null || !(preClose > 0) || !(vwap > 0)) return null;
  return (vwap / preClose - 1) * 100;
}

/**
 * Auction VWAP in yuan per share from the 09:26 print (amount / volume).
 * stk_auction and stk_auction_o samples satisfy amount ≈ volume × price, so volume is shares and amount is yuan.
 * Fuyao live volume is sometimes lots (手). daily.amount elsewhere in this repo is 千元.
 * Correct only when the raw ratio is unambiguously one of those two mistakes; otherwise trust amount / volume.
 */
export interface AuctionVwapResolution { vwap: number | null; unitFallback: boolean }

/**
 * Unit bands only correct an unambiguous lot (手) or 千元 mistake.
 * If the result is still more than 1% away from the auction price, the units are not trustworthy:
 * use the auction price (a single-price call's VWAP equals that price) and count VWAP_UNIT_FALLBACK.
 */
export function resolveAuctionVwap(amount: number | null | undefined, volume: number | null | undefined, price: number | null | undefined): AuctionVwapResolution {
  if (amount == null || volume == null || !(amount > 0) || !(volume > 0)) return { vwap: null, unitFallback: false };
  let computed = amount / volume;
  if (price != null && price > 0) {
    const ratio = computed / price;
    if (ratio > 50 && ratio < 200) computed /= 100;
    else if (ratio > 0.0005 && ratio < 0.002) computed *= 1000;
    if (Math.abs(computed / price - 1) > 0.01) return { vwap: price, unitFallback: true };
  }
  return { vwap: computed, unitFallback: false };
}

export function auctionVwapFromPrint(amount: number | null | undefined, volume: number | null | undefined, price: number | null | undefined): number | null {
  return resolveAuctionVwap(amount, volume, price).vwap;
}

/** |vwap premium − open gap|, both in percent. max and p99 should sit near 0 when units are right. */
export function vwapOpenGapStats(diffs: number[]): { maxAbs: number; p99Abs: number; sample: number } | null {
  const abs = diffs.filter((value) => Number.isFinite(value)).map((value) => Math.abs(value)).sort((a, b) => a - b);
  if (!abs.length) return null;
  const index = Math.min(abs.length - 1, Math.max(0, Math.ceil(abs.length * 0.99) - 1));
  return { maxAbs: abs[abs.length - 1]!, p99Abs: abs[index]!, sample: abs.length };
}

/** Published T0 VWAP tiers. A missing premium is neutral 1, not the bottom bucket. */
export function t0VwapMultiplier(premium: number | null | undefined): number {
  if (premium == null || !Number.isFinite(premium)) return 1;
  if (premium >= 2) return 1.4;
  if (premium >= 0.8) return 1.2;
  if (premium >= 0.3) return 1.05;
  if (premium >= -0.5) return 0.95;
  return 0.75;
}

/**
 * Opening call is one match price. stk_auction (the 09:26 source) has no high/low.
 * stk_auction_o high/low arrive after the close and, for a single-price call, equal the match.
 * Fuyao's live mapper has no auction high/low. rt_k is not a 09:26 auction range.
 * All three chains therefore use high = low = the match price, so (high-low)/preClose is 0
 * and the >5% rule is evaluated rather than skipped. Vendor high/low are not consulted,
 * because a post-close range would make the backtest disagree with 09:26.
 */
export function decisionAuctionRange(price: number | null | undefined): { high: number; low: number } | null {
  if (price == null || !(price > 0)) return null;
  return { high: price, low: price };
}

/** Alpha-X showed one 防御补入 inside the 8. More than two would crowd out the scored book. */
export const DEFENSE_INJECT_MAX = 2;

export interface FilterStat { rule: string; eliminated: number; skipped: number }

export function tallyFilter(stats: Map<string, FilterStat>, rule: string, kind: "eliminated" | "skipped") {
  const row = stats.get(rule) ?? { rule, eliminated: 0, skipped: 0 };
  row[kind] += 1;
  stats.set(rule, row);
}

export function filterStatList(stats: Map<string, FilterStat>): FilterStat[] {
  return [...stats.values()];
}

/** Named warnings for every filter that skipped a name because the real input was missing. */
export function skipWarnings(stats: FilterStat[], at = Date.now()): { code: string; source: string; detail: string; affected: number; at: number }[] {
  return stats.filter((row) => row.skipped > 0).map((row) => {
    return {
      code: `${row.rule}_SKIPPED`,
      source: "b0/filter",
      detail: `${row.rule} 有 ${row.skipped} 只缺少真实输入，这项没有对它们生效；已用真实值剔除 ${row.eliminated} 只`,
      affected: row.skipped,
      at,
    };
  });
}

export interface PriorLiquidity {
  turnover: number | null;
  amount: number | null;
  pe: number | null;
  peTtm: number | null;
  totalMcap: number | null;
  basicsPresent: boolean;
}

const LIQUIDITY_VETO = new Set(["VOLUME_RATIO_LOW", "AUCTION_AMOUNT_LOW", "DAY_TURNOVER_LOW"]);

/**
 * Auction amount is the 500万 floor. T-1 full-day amount is only the later ×0.5 liquidity penalty.
 * T-1 turnover ≥0.5% stays. 1.2.2 treated 500万 as yesterday's full-day amount; the 2026-12-02
 * Alpha-X tape shows the floor on the auction print instead.
 */
export function b0TapeFilters(input: {
  openPct: number | null;
  price: number | null;
  preClose: number | null;
  volRatio: number | null;
  auctionVolRatio5d: number | null;
  vwap: number | null;
  auctionAmount: number | null;
  prior: PriorLiquidity | null;
  netMargin: number | null;
  minTurnover: number;
  minAmount: number;
  minVolRatio: number;
}): { veto: string | null; defenseLiquidity: boolean; events: { rule: string; kind: "eliminated" | "skipped" }[] } {
  const events: { rule: string; kind: "eliminated" | "skipped" }[] = [];
  const vetoes: string[] = [];
  const hit = (rule: string) => { events.push({ rule, kind: "eliminated" }); vetoes.push(rule); };
  const skip = (rule: string) => { events.push({ rule, kind: "skipped" }); };

  if (input.volRatio == null) skip("VOLUME_RATIO_LOW");
  else if (input.volRatio < input.minVolRatio) hit("VOLUME_RATIO_LOW");

  const auctionAmount = input.auctionAmount;
  if (auctionAmount == null || !(auctionAmount >= input.minAmount)) hit("AUCTION_AMOUNT_LOW");

  const turnover = input.prior?.turnover ?? null;
  if (turnover == null) skip("DAY_TURNOVER_LOW");
  else if (turnover < input.minTurnover) hit("DAY_TURNOVER_LOW");

  if (input.price == null || input.preClose == null || !(input.preClose > 0)) skip("AUCTION_RANGE_HIGH");
  else {
    const range = auctionVolatilityPct(input.price, input.price, input.preClose);
    if (range != null && range > 5) hit("AUCTION_RANGE_HIGH");
  }

  if (input.vwap == null) skip("VWAP_PREMIUM_LOW");
  else {
    const premium = vwapPremiumPct(input.vwap, input.preClose);
    if (premium != null && premium < 0.3) hit("VWAP_PREMIUM_LOW");
  }

  if (input.auctionVolRatio5d == null) skip("AUCTION_VOL_RATIO_LOW");
  else if (input.auctionVolRatio5d < 1) hit("AUCTION_VOL_RATIO_LOW");

  if (input.openPct != null && input.openPct >= 3 && (input.volRatio == null || turnover == null)) skip("LURE_TRAP");
  else if (input.openPct != null) {
    const lure = lureTrap(input.openPct, input.volRatio, turnover);
    if (lure) hit("LURE_TRAP");
  }

  const loss = lossBlock({ pe: input.prior?.pe ?? null, peTtm: input.prior?.peTtm ?? null, basicsPresent: input.prior?.basicsPresent === true, netMargin: input.netMargin });
  if (loss === "unknown") skip("PE_LOSS");
  else if (loss === "loss") hit("PE_LOSS");
  else if (loss === "cap") hit("PE_CAP");

  const mcap = input.prior?.totalMcap ?? null;
  if (mcap == null) skip("TOTAL_MCAP_OUTSIDE");
  else if (mcap < TOTAL_MCAP_MIN_YUAN || mcap > TOTAL_MCAP_MAX_YUAN) hit("TOTAL_MCAP_OUTSIDE");

  const veto = vetoes[0] ?? null;
  const defenseLiquidity = vetoes.length > 0 && vetoes.every((rule) => LIQUIDITY_VETO.has(rule));
  return { veto, defenseLiquidity, events };
}

/**
 * Tushare daily_basic leaves pe and pe_ttm empty for loss-makers, and also leaves them empty when the row was never stored.
 * A stored row with both empty is the vendor's loss flag. A positive pe or pe_ttm is not a loss.
 * A missing row is unknown unless PIT net margin is negative.
 */
export function lossBlock(input: { pe: number | null; peTtm: number | null; basicsPresent: boolean; netMargin: number | null }): "loss" | "cap" | "ok" | "unknown" {
  const pe = input.pe ?? input.peTtm;
  if (pe != null && pe <= 0) return "loss";
  if (pe != null && pe > 100) return "cap";
  if (pe != null && pe > 0) return "ok";
  if (input.netMargin != null && input.netMargin < 0) return "loss";
  if (input.basicsPresent) return "loss";
  return "unknown";
}

export type TrackId = "A" | "B" | "C" | "D";

/** Inclusive bands. Any one track is enough. Volume ratio is (C), currently (A). */
export function passingTracks(openPct: number, trackVr: number | null): TrackId[] {
  if (trackVr == null) return [];
  const hits: TrackId[] = [];
  if (openPct >= 2 && openPct <= 8 && trackVr >= 1.5) hits.push("A");
  if (openPct >= 0.5 && openPct <= 4 && trackVr >= 2.5) hits.push("B");
  if (openPct >= 0 && openPct <= 0.5 && trackVr >= 8) hits.push("C");
  if (openPct >= 0 && openPct <= 2 && trackVr >= 2) hits.push("D");
  return hits;
}

/** Sweet zone: first matching interval wins. 3.5% belongs to the +12 band. */
export function sweetZoneBonus(openPct: number): number {
  if (openPct >= 1.5 && openPct <= 3.5) return 12;
  if (openPct > 3.5 && openPct <= 5) return 6;
  return 0;
}

function scoreOneTrack(id: TrackId, openPct: number, vr: number): number {
  const sweet = sweetZoneBonus(openPct);
  if (id === "A") return openPct * 2 + vr * 1.2 + 15 + sweet;
  if (id === "B") return vr * 1.4 + openPct * 0.5 + sweet;
  if (id === "C") return vr * 1.4 + 3;
  return vr * 2 + openPct * 0.3 + 5 + sweet;
}

/** First passing track in A→B→C→D order. The score is that track's formula, not the maximum. */
export function bestTrackScore(openPct: number, dayVolumeRatio: number | null | undefined): { score: number; track: TrackId } | null {
  const vr = trackVolumeRatio(dayVolumeRatio);
  const tracks = passingTracks(openPct, vr);
  if (!tracks.length || vr == null) return null;
  const track = tracks[0]!;
  return { score: Math.round(scoreOneTrack(track, openPct, vr) * 100) / 100, track };
}

export function phase1Cutoff<T extends { trackScore: number; code: string }>(rows: T[], limit = PHASE1_KEEP): T[] {
  return [...rows].sort((a, b) => b.trackScore - a.trackScore || b.code.localeCompare(a.code)).slice(0, limit);
}

/**
 * 诱多防护. VR is (C)=(A) 当日量比, not (B). Turnover on the snapshot is a fraction (0.005 = 0.5%).
 * Missing VR or turnover does not confirm a trap, so the filter is skipped.
 */
export function lureTrap(openPct: number, dayVolumeRatio: number | null | undefined, turnoverFraction: number | null | undefined): string | null {
  const vr = trackVolumeRatio(dayVolumeRatio);
  if (openPct < 3 || vr == null || turnoverFraction == null) return null;
  const turnPct = turnoverFraction * 100;
  if (vr >= 5.5 && vr <= 6.5 && turnPct >= 0.3 && turnPct <= 0.8) return "诱多区";
  if (vr >= 10 && vr <= 99 && turnPct >= 0.3 && turnPct <= 0.5) return "高量比陷阱";
  return null;
}

/** Legacy helper. decide() uses lossBlock and b0TapeFilters, which do not treat a stored null PE as a pass. floatMcap is ignored. */
export function fundamentalBlock(input: { pe?: number | null; totalMcapYuan?: number | null }): string | null {
  const pe = input.pe;
  if (pe != null && Number.isFinite(pe)) {
    if (pe <= 0) return "PE_LOSS";
    if (pe > 100) return "PE_CAP";
  }
  const mcap = input.totalMcapYuan;
  if (mcap != null && Number.isFinite(mcap) && mcap > 0) {
    if (mcap < TOTAL_MCAP_MIN_YUAN || mcap > TOTAL_MCAP_MAX_YUAN) return "TOTAL_MCAP_OUTSIDE";
  }
  return null;
}

export function auctionGameBlock(input: {
  openPct: number;
  high?: number | null;
  low?: number | null;
  vwap?: number | null;
  preClose?: number | null;
  dayVolumeRatio?: number | null;
  turnover?: number | null;
  auctionVolRatio5d?: number | null;
}): string | null {
  const range = auctionVolatilityPct(input.high, input.low, input.preClose);
  if (range != null && range > 5) return "AUCTION_RANGE_HIGH";
  const premium = vwapPremiumPct(input.vwap, input.preClose);
  if (premium != null && premium < 0.3) return "VWAP_PREMIUM_LOW";
  if (input.auctionVolRatio5d != null && input.auctionVolRatio5d < 1) return "AUCTION_VOL_RATIO_LOW";
  const lure = lureTrap(input.openPct, input.dayVolumeRatio, input.turnover);
  if (lure) return `LURE_TRAP:${lure}`;
  return null;
}

/**
 * 放量破位 / 缩量回踩 / 次新 N / 盘中走强 are explicit gaps.
 * The live form only has a help sentence for 放量破位 and a multiplier for 缩量回踩, with no hit formula.
 * 次新 is enabled but the listing-day N was not on the form. Do not reuse the 5-day fill check.
 * 盘中走强 needs the T-day close and must not run at 09:26.
 */
export const B0_ALIGN_GAP_DETAIL =
  "未实现、也没有用近似公式冒充的项：放量破位（只有「放量跌破均线/前低」帮助句）、缩量回踩命中条件（只有 ×1.08）、排除次新的上市天数 N、09:26 路径上的盘中走强（T 日收盘后验）。0830 板块名单是 2026-12-01 快照，不是实时工作流。";

export interface SophiaMatrixInput {
  openPct: number;
  /** Auction price. Item ④ compares this with the 20-day high. */
  openPrice: number;
  /** Prior MA5, not including today's auction. */
  ma5: number | null;
  high20: number;
  high250: number;
  /** Previous completed day's return, percent. */
  prevReturnPct: number | null;
  prevLimitUp: boolean;
  /** (C)=(A) 当日量比. */
  dayVolumeRatio: number | null;
  /** (high-low)/preClose percent. Soft chase uses this for 「竞价 > 3%」. */
  auctionVolatilityPct: number | null;
  code: string;
  name: string;
  /** 5-day cumulative return through T-1, percent. */
  cum5Pct: number | null;
  prevAmplitudePct: number | null;
  streak: number | null;
  titles?: string[];
  /** When false, item ② is not applied. Default true. */
  nearHighPenalty?: boolean;
}

export interface SophiaCheck {
  veto: boolean;
  reasons: string[];
  penalty: number;
  penaltyReasons: string[];
  score: number;
  tier: number;
  items: string[];
}

function nearHigh(openPrice: number, high: number): boolean {
  return high > 0 && openPrice >= high * 0.98;
}

/**
 * Live 8-item matrix. Item ④'s control reads 「开盘 ≥ 20日高点 × 2」, which almost never fires.
 * Judgment: treat it as a 2% break of the 20-day high (open ≥ high20 × 1.02).
 * Chase >9.5% multiplies the Sophia score by 0.75 only. It is not applied again to the final score.
 * 「涨幅 > 6% 且竞价 > 3%」: 涨幅 is the open gap; 竞价 is auction range, because a second open-gap test would be redundant.
 * Negative-catalyst -20 (立案/减持/预亏) is kept as a residual and does not increment the risk-item count.
 * A 1-board trap with a 0 deduction does not count as an item (the copy says 1板不扣).
 */
export function checkSophia(input: SophiaMatrixInput): SophiaCheck {
  const items: string[] = [];
  const penaltyReasons: string[] = [];
  let signed = 0;
  const add = (id: string, points: number, label: string) => {
    if (points !== 0) items.push(id);
    signed += points;
    penaltyReasons.push(label);
  };

  const ma5 = input.ma5;
  if (ma5 != null && ma5 > 0) {
    const bias = Math.abs(input.openPrice / ma5 - 1) * 100;
    if (bias > 18) add("①", -15, `MA5偏离 ${bias.toFixed(1)}% > 18% -15`);
  }
  if (input.nearHighPenalty !== false) {
    const near20 = input.high20 > 0 && nearHigh(input.openPrice, input.high20);
    const near250 = input.high250 > 0 && nearHigh(input.openPrice, input.high250);
    if (near20 || near250) add("②", -10, `距${near20 ? "20" : "250"}日高点近于 2% -10`);
  }
  const vr = input.dayVolumeRatio;
  const trap = input.prevReturnPct != null && input.prevReturnPct > 7 && input.openPct >= 4.5 && vr != null && vr < 10;
  if (trap) {
    let points = -20;
    let label = "涨停陷阱·未涨停 -20";
    if (input.prevLimitUp) {
      const streak = input.streak ?? 1;
      if (streak >= 3) { points = -30; label = "涨停陷阱·3板+ -30"; }
      else if (streak === 2) { points = -15; label = "涨停陷阱·2板 -15"; }
      else { points = 0; label = "涨停陷阱·1板 0"; }
    }
    if (points !== 0) add("③", points, label);
    else penaltyReasons.push(label);
  }
  if (input.high20 > 0 && input.openPrice >= input.high20 * 1.02) {
    add("④", -8, "开盘 ≥ 20日高点 ×1.02（按 2% 突破理解，不是字面 ×2）-8");
  }
  if (input.code.replace(/\D/g, "").startsWith("688")) add("⑤", -5, "688 开头 -5");
  if (/-U|－U/.test(input.name)) add("⑥", -3, "名称含 -U -3");
  if (input.cum5Pct != null && input.cum5Pct > 14) add("⑦", -15, `5日累计 ${input.cum5Pct.toFixed(1)}% > 14% -15`);
  if (input.prevAmplitudePct != null && input.prevAmplitudePct > 11) add("⑧", -12, `前日振幅 ${input.prevAmplitudePct.toFixed(1)}% > 11% -12`);

  const neg = (input.titles ?? []).join(" ").match(/立案|减持|预亏/);
  if (neg) {
    signed += -20;
    penaltyReasons.push(`公告利空（${neg[0]}）-20（不在现场 8 项矩阵内，沿用 B0 识别）`);
  }
  if (input.openPct > 6 && input.auctionVolatilityPct != null && input.auctionVolatilityPct > 3) {
    signed += -10;
    penaltyReasons.push("追高软警告：涨幅>6% 且竞价波动>3% -10");
  }

  const tier = items.length;
  const tierMult = tier === 0 ? 1 : tier === 1 ? 0.98 : tier === 2 ? 0.85 : 0;
  let score = Math.max(0, 100 + signed) * tierMult;
  if (input.openPct > LIVE_OPEN_MAX_PCT) {
    score *= 0.75;
    penaltyReasons.push("追高保护：涨幅>9.5% 仅 Sophia ×0.75");
  }
  score = Math.round(score * 100) / 100;
  const veto = tierMult === 0;
  return {
    veto,
    reasons: veto ? [`Sophia 风险等级 ${tier} 项，乘数 0，不进排序`] : [],
    penalty: Math.abs(Math.min(0, signed)),
    penaltyReasons,
    score: veto ? 0 : score,
    tier,
    items,
  };
}

export function scoreSophia(check: SophiaCheck): number {
  return check.veto ? 0 : check.score;
}

/**
 * T0 sub-weights match the live card. VWAP tiers are the published table.
 * Volume-ratio and bias buckets were not on the card; they reuse the previous 1.0 scale as a documented fallback.
 * Volatility penalty is inverted from the literal 「<6% → 0.6」 rows: >6% → 0.6, >4% → 0.8, else 1.
 * A literal reading would punish low volatility and the two <4% rows contradict each other.
 */
export function scoreT0(input: {
  dayVolumeRatio?: number | null;
  sectorHeat?: "hot" | "weak" | "neutral";
  vwapPremiumPct?: number | null;
  bias5Pct?: number | null;
  openPct: number;
  auctionVolatilityPct?: number | null;
}): { t0: number; catalyst: number; safety: number; confirm: number } {
  const vr = input.dayVolumeRatio;
  const vrScore = vr == null || !(vr > 0) ? 1 : vr >= 3 ? 1.4 : vr >= 1.5 ? 1.2 : vr >= 1 ? 1 : 0.8;
  const heat = input.sectorHeat === "hot" ? 1.3 : input.sectorHeat === "weak" ? 0.8 : 1;
  const vwapScore = t0VwapMultiplier(input.vwapPremiumPct);
  const catalyst = vrScore * 0.5 + heat * 0.3 + vwapScore * 0.2;
  const bias = input.bias5Pct;
  const biasScore = bias == null ? 1 : Math.abs(bias) <= 3 ? 1.3 : Math.abs(bias) <= 8 ? 1.1 : Math.abs(bias) <= 18 ? 0.9 : 0.6;
  const open = input.openPct;
  const openScore = open < 0 ? 0.8 : open <= 3 ? 1.3 : open <= 5 ? 1.1 : open <= 7 ? 0.9 : 0.6;
  const safety = biasScore * 0.65 + openScore * 0.35;
  const vol = input.auctionVolatilityPct;
  const confirm = vol == null ? 1 : vol > 6 ? 0.6 : vol > 4 ? 0.8 : 1;
  const t0 = catalyst * 0.5 + safety * 0.3 + confirm * 0.2;
  return {
    t0: Math.round(t0 * 1000) / 1000,
    catalyst: Math.round(catalyst * 1000) / 1000,
    safety: Math.round(safety * 1000) / 1000,
    confirm,
  };
}

/** Map a ~0.5–1.5 T0 onto 0–100 the same way 1.1.0 did, so it can mix with the six-dimension score. */
export function t0ToTechPoints(t0: number): number {
  return Math.max(0, Math.min(100, (t0 - 0.5) * 100));
}

/**
 * 技术动量分 = 六维 × 0.65 + T0 × 0.35.
 * Quality cap applies to that tech score: quality < 60 caps it at 60; quality < 75 caps it at 75.
 */
export function techScore(input: { sixDim: number; quality: number; t0: number }): number {
  let tech = input.sixDim * 0.65 + t0ToTechPoints(input.t0) * 0.35;
  if (input.quality < 60) tech = Math.min(tech, 60);
  else if (input.quality < 75) tech = Math.min(tech, 75);
  return Math.round(Math.max(0, Math.min(100, tech)) * 100) / 100;
}

export function isStarBoard(code: string): boolean {
  return boardOf(code) === "STAR";
}

/**
 * Final score uses weightsForRegime(internal regime). The display label is not a weight key.
 * Ethan is the tech score, which already contains T0. T0 is not mixed in again at 0.6.
 * The seven-regime weight matrix was checked on the form but not expanded, so it is not invented here.
 * Layer 2 extreme risk: non-STAR open ≥ 9.5, or STAR open ≥ 19.5, multiplies the final score by 0.3.
 * Layer 3 (Sophia ×0.75) must already be inside the Sophia agent score; it is not applied here.
 * pullbackHit is accepted but the hit rule is an explicit gap, so callers pass false.
 */
export function synthesize(input: {
  agents: { ethan: number; lucas: number; edwin: number; sophia: number; mia: number };
  weights?: { ethan: number; lucas: number; edwin: number; sophia: number; mia: number };
  veto: boolean;
  openPct: number;
  code?: string;
  pullbackHit?: boolean;
}): { finalScore: number; agentBase: number; vetoed: boolean; extremeApplied: boolean; pullbackApplied: boolean } {
  const w = input.weights ?? LIVE_AGENT_WEIGHTS;
  const agentBase =
    input.agents.ethan * w.ethan +
    input.agents.lucas * w.lucas +
    input.agents.edwin * w.edwin +
    input.agents.sophia * w.sophia +
    input.agents.mia * w.mia;
  const roundedBase = Math.round(agentBase * 100) / 100;
  if (input.veto) {
    return { finalScore: Number.NEGATIVE_INFINITY, agentBase: roundedBase, vetoed: true, extremeApplied: false, pullbackApplied: false };
  }
  let finalScore = agentBase;
  const star = input.code ? isStarBoard(input.code) : false;
  const extremeLine = star ? 19.5 : LIVE_OPEN_MAX_PCT;
  const extremeApplied = input.openPct >= extremeLine;
  if (extremeApplied) finalScore *= 0.3;
  const pullbackApplied = input.pullbackHit === true;
  if (pullbackApplied) finalScore *= 1.08;
  return {
    finalScore: Math.round(finalScore * 100) / 100,
    agentBase: roundedBase,
    vetoed: false,
    extremeApplied,
    pullbackApplied,
  };
}

/**
 * Alpha-X final score fitted on the 2026-12-02 agent tape. One day only.
 * Mia is not an input. Sophia enters only as a level multiplier.
 * Official 09:26 B0 always ranks with this (C pins). Shadow/backtest rank with it when config.alphaxSynth is on.
 * Optional coarse-industry sector bonus (Lucas×1.5 then final×1.08) stays research/shadow only; official pins it off.
 */
export const ALPHAX_SYNTH_ASOF = "2026-12-02";

export function alphaxFinal20261202(input: {
  ethan: number;
  /** T0 on a 0–1 scale, the same shape as Alpha-X `_t0_v3_score`. */
  t0: number;
  lucas: number;
  edwin: number;
  sophiaLevel: number;
  auctionAmount: number | null;
  openPct?: number;
  code?: string;
  /**
   * Same-day coarse `industry` exact hit on Alpha-X `_boost`.
   * On hit: Lucas×1.5 inside the formula, then final×1.08. Not a warning knockout.
   */
  sectorBoost?: boolean;
}): { tech: number; core: number; final: number; sophiaMult: number; amountMult: number; sectorBoostApplied: boolean; lucasUsed: number } {
  const lucasUsed = input.sectorBoost ? input.lucas * 1.5 : input.lucas;
  const tech = 0.65 * input.ethan + 0.35 * (input.t0 * 100);
  const core = 0.35 * tech + 0.0558 * lucasUsed + 0.0595 * input.edwin - 6.1;
  const sophiaMult = input.sophiaLevel >= 3 ? 0 : input.sophiaLevel === 2 ? 0.85 : input.sophiaLevel === 1 ? 0.98 : 1;
  const amountMult = input.auctionAmount != null && input.auctionAmount < 20_000_000 ? 0.5 : 1;
  let final = core * sophiaMult * amountMult;
  if (input.openPct != null && input.openPct >= (input.code && isStarBoard(input.code) ? 19.5 : LIVE_OPEN_MAX_PCT)) final *= 0.3;
  if (input.sectorBoost) final *= 1.08;
  const round = (n: number) => Math.round(n * 100) / 100;
  return {
    tech: round(tech),
    core: round(core),
    final: round(final),
    sophiaMult,
    amountMult,
    sectorBoostApplied: input.sectorBoost === true,
    lucasUsed: round(lucasUsed),
  };
}

/**
 * Alpha-X 09:25 `_boost` / 利好词 packs by decision date.
 * Separate from B0's 31-name 申万 pack (BULLISH_SECTORS_20261201). Do not mix them.
 * Exact coarse `industry` equality only — never `ths_industry`, never fuzzy contains.
 * Same hard date rule as sectorPackForDate: only a pack whose date equals the decision date may apply.
 */
export const ALPHAX_BOOST_PACKS: Record<string, readonly string[]> = {
  /** Partial capture from the 2026-12-02 auction-sector-map `_boost` (25 that day). Enough for the agent-scoring sample. */
  "2026-12-02": ["通信设备", "软件服务", "半导体"],
};

export function alphaxBoostPackForDate(decisionDate: string): { asOf: string; boost: readonly string[] } | null {
  const boost = ALPHAX_BOOST_PACKS[decisionDate];
  if (!boost) return null;
  return { asOf: decisionDate, boost };
}

/** Exact string equality against the same-day 利好 list. Returns the matched word, or null. */
export function alphaxBoostHit(industry: string, boost: readonly string[]): string | null {
  const label = industry.trim();
  if (!label || label === "未知") return null;
  return boost.includes(label) ? label : null;
}

/** Research/shadow only when flag is on. Official 09:26 pins the coarse industry bonus off (C pins). */
export function alphaxSectorBonusEnabled(official: boolean, flag: boolean | undefined): boolean {
  return !official && flag === true;
}

/** 0830 lists captured 2026-12-01. Editable snapshot, not a live feed. */
export const SECTOR_PACK_ASOF = "2026-12-01";
export const BULLISH_SECTORS_20261201 = [
  "医疗保健", "化学制药", "种植业", "农业综合", "生物制药", "乳制品", "机场", "水务", "医药商业", "仓储物流",
  "红黄酒", "中成药", "区域地产", "服饰", "日用化工", "装修装饰", "百货", "饲料", "水泥", "商品城",
  "批发业", "林业", "家用电器", "电器仪表", "通信设备", "小金属", "机床制造", "机械基件", "影视音像", "元器件", "半导体",
] as const;
export const WARNING_SECTORS_20261201 = [
  "旅游服务", "出版业", "铅锌", "黄金", "航空", "船舶", "文教休闲", "矿物制品", "互联网", "纺织机械", "铜", "保险", "轻工机械",
] as const;

export function matchSectorName(industry: string, names: readonly string[]): string | null {
  const label = industry.trim();
  if (!label || label === "未知") return null;
  for (const name of names) {
    if (label === name || label.includes(name) || name.includes(label)) return name;
  }
  return null;
}

export type SectorPackKind = "bullish" | "warning" | "none";

export function sectorPackKind(industry: string, bullish: readonly string[] = BULLISH_SECTORS_20261201, warning: readonly string[] = WARNING_SECTORS_20261201): SectorPackKind {
  if (matchSectorName(industry, bullish)) return "bullish";
  if (matchSectorName(industry, warning)) return "warning";
  return "none";
}

/**
 * The stored list applies only on its own date. Any other decision date, including a backtest
 * day, gets none so the 2026-12-01 names cannot explain an earlier session.
 */
export function sectorPackForDate(
  industry: string,
  decisionDate: string,
  listAsOf = SECTOR_PACK_ASOF,
  bullish: readonly string[] = BULLISH_SECTORS_20261201,
  warning: readonly string[] = WARNING_SECTORS_20261201,
): { kind: SectorPackKind; reason: string } {
  if (decisionDate !== listAsOf) {
    return { kind: "none", reason: `板块名单日期 ${listAsOf} 不等于决策日 ${decisionDate}，不用这份名单，Lucas 回退到竞价均涨幅前/后 20%` };
  }
  const kind = sectorPackKind(industry, bullish, warning);
  if (kind === "none") return { kind, reason: `名单 ${listAsOf} 未命中，Lucas 回退到竞价均涨幅前/后 20%` };
  return { kind, reason: `名单 ${listAsOf} 命中 ${kind}` };
}

/**
 * Apply ×1.3, -30, then 1.5 / 1.08 / 1.03 / 0.92 in that order, on the Lucas sub-score.
 * 「总分倍率」sits on the sector card and the page never says it multiplies the five-agent final score.
 * Judgment: keep the multipliers on Lucas so they cannot stack onto the final score a second time.
 */
export function applySectorPack(score: number, kind: Exclude<SectorPackKind, "none">, code: string, name: string): { score: number; hits: string[] } {
  const hits: string[] = [];
  let next = score;
  if (kind === "bullish") {
    next *= 1.3;
    hits.push("0830利好 ×1.3");
    next *= 1.5;
    hits.push("板块匹配 Lucas ×1.5");
    next *= 1.08;
    hits.push("正向总分 ×1.08");
    if (code.replace(/\D/g, "").startsWith("688") || /-U|－U/.test(name)) {
      next *= 1.03;
      hits.push("正向 688/-U ×1.03");
    }
  } else {
    next -= 30;
    hits.push("0830警告 -30");
    next *= 0.92;
    hits.push("负向总分 ×0.92");
  }
  return { score: Math.round(Math.max(0, Math.min(100, next)) * 100) / 100, hits };
}

export const DEFENSE_INCLUDE = [
  "银行", "煤炭开采", "新型电力", "供气供热", "港口", "水务", "高速公路", "路桥", "石油开采", "石油加工",
  "白酒", "啤酒", "食品", "调味品", "家电", "中成药", "中药", "医药商业", "铁路", "电信运营", "保险", "黄金", "贵金属",
] as const;
export const DEFENSE_EXCLUDE = [
  "设备", "电子", "科技", "制造", "机械", "化工", "材料", "计算机", "通信", "传媒", "军工", "航天", "航空",
  "船舶", "防务", "雷达", "卫星", "兵装", "军械", "制导", "弹药", "舰艇",
] as const;

export function defenseIndustry(industry: string): boolean {
  if (matchSectorName(industry, DEFENSE_EXCLUDE)) return false;
  return matchSectorName(industry, DEFENSE_INCLUDE) != null;
}

export interface DefenseTier {
  id: "极端偏弱" | "偏弱";
  label: string;
  maxCount: number;
  betaMax: number;
  rs5dMin: number;
  openMax: number;
  phase1MinVr: number;
  openMin: number;
  openMaxBand: number;
  sophiaMaxLevel: number;
}

export const DEFENSE_TIERS: Record<DefenseTier["id"], DefenseTier> = {
  极端偏弱: { id: "极端偏弱", label: "竞价极端偏弱", maxCount: 15, betaMax: 1.35, rs5dMin: -10, openMax: 2, phase1MinVr: 0.3, openMin: -3, openMaxBand: 2, sophiaMaxLevel: 1 },
  偏弱: { id: "偏弱", label: "竞价偏弱", maxCount: 12, betaMax: 1.3, rs5dMin: -8.5, openMax: 2.5, phase1MinVr: 0.5, openMin: -2.5, openMaxBand: 2.5, sophiaMaxLevel: 1 },
};

/**
 * 大跌 displays as 竞价极端偏弱. 下跌 displays as 竞价偏弱.
 * 超卖反弹 is 「竞价偏弱（无确认）」and stays out of the defense book.
 * 震荡偏弱 is no longer produced by judgeRegime, and still maps if an older caller passes it.
 */
export function defenseTierForRegime(regime: { regime: string; label: string }): DefenseTier | null {
  if (regime.label === "竞价极端偏弱") return DEFENSE_TIERS["极端偏弱"];
  if (regime.label === "竞价偏弱" && (regime.regime === "下跌" || regime.regime === "震荡偏弱")) return DEFENSE_TIERS["偏弱"];
  return null;
}

export function betaFromReturns(stock: number[], market: number[]): number | null {
  const n = Math.min(stock.length, market.length);
  if (n < 10) return null;
  const s = stock.slice(-n);
  const m = market.slice(-n);
  const ms = s.reduce((a, b) => a + b, 0) / n;
  const mm = m.reduce((a, b) => a + b, 0) / n;
  let cov = 0;
  let variance = 0;
  for (let i = 0; i < n; i++) {
    cov += (s[i]! - ms) * (m[i]! - mm);
    variance += (m[i]! - mm) ** 2;
  }
  if (variance <= 1e-12) return null;
  return cov / variance;
}

export interface DefenseGateInput {
  openPct: number;
  dayVolumeRatio: number | null;
  rs5dPct: number | null;
  beta: number | null;
  sophiaTier: number;
  tier: DefenseTier;
}

export function defenseGate(input: DefenseGateInput): string | null {
  const { tier } = input;
  if (input.openPct < tier.openMin || input.openPct > tier.openMaxBand) return "DEFENSE_OPEN";
  if (input.openPct > tier.openMax) return "DEFENSE_OPEN";
  const vr = trackVolumeRatio(input.dayVolumeRatio);
  if (vr == null || vr < tier.phase1MinVr) return "DEFENSE_VR";
  if (vr > 5) return "DEFENSE_VR_CAP";
  if (input.rs5dPct == null || input.rs5dPct < tier.rs5dMin) return "DEFENSE_RS";
  if (input.beta != null && input.beta > tier.betaMax) return "DEFENSE_BETA";
  if (input.sophiaTier > tier.sophiaMaxLevel) return "DEFENSE_SOPHIA";
  return null;
}

/**
 * Defense score uses the live weights. Sub-scores are 0–100.
 * Beta, when missing, is neutral 50 and the gate above skips it (no index series in this repo).
 * When present, beta is the 20-day regression against the equal-weight defense shortlist, not an index.
 * RS5d is the stock's own 5-day return. 大资金 is 5-day amount expansion, not a moneyflow feed.
 */
export function defenseScore(input: {
  beta: number | null;
  betaMax: number;
  rs5dPct: number;
  drawdownPct: number | null;
  amountExpansion: number | null;
  openPct: number;
}): number {
  const betaScore = input.beta == null ? 50 : Math.max(0, Math.min(100, 100 - 40 * (input.beta / input.betaMax)));
  const rsScore = Math.max(0, Math.min(100, 100 + input.rs5dPct));
  const ddScore = input.drawdownPct == null ? 50 : Math.max(0, Math.min(100, 100 + input.drawdownPct));
  const exp = input.amountExpansion;
  const moneyScore = exp == null ? 50 : exp >= 1.5 ? 90 : exp >= 1 ? 70 : exp >= 0.8 ? 50 : 30;
  const mildScore = Math.max(0, Math.min(100, 100 - Math.abs(input.openPct) * 20));
  // Volume ratio > 5 is an exclusion in defenseGate, not a sixth weight. These five sum to 1.
  const score = betaScore * 0.35 + rsScore * 0.3 + ddScore * 0.15 + moneyScore * 0.15 + mildScore * 0.05;
  return Math.round(score * 100) / 100;
}

export function maxDrawdownPct(closes: number[]): number | null {
  if (closes.length < 2) return null;
  let peak = closes[0]!;
  let maxDd = 0;
  for (const close of closes) {
    if (close > peak) peak = close;
    const dd = (close / peak - 1) * 100;
    if (dd < maxDd) maxDd = dd;
  }
  return maxDd;
}

export interface ElasticityInput {
  code: string;
  openPct: number;
  dayVolumeRatio: number | null;
  prevReturnPct: number | null;
  bias5Pct: number | null;
  cum3Pct: number | null;
  streak: number | null;
}

/** Drop when a risk input is missing or fails. Streak null is treated as 0. Sort key is (C)=(A) volume ratio. */
export function elasticityRiskFail(input: ElasticityInput): string | null {
  if (input.prevReturnPct == null || input.prevReturnPct < 5 || input.prevReturnPct > 15) return "ELASTICITY_T1";
  if (input.openPct < 2 || input.openPct > 7) return "ELASTICITY_OPEN";
  const vr = trackVolumeRatio(input.dayVolumeRatio);
  if (vr == null || vr < 3) return "ELASTICITY_VR";
  if (input.bias5Pct == null || input.bias5Pct > 10) return "ELASTICITY_BIAS";
  if (input.cum3Pct == null || input.cum3Pct > 20) return "ELASTICITY_CUM3";
  if ((input.streak ?? 0) > 1) return "ELASTICITY_STREAK";
  return null;
}

/** 1.2.3 高弹性: buyable names only, highest day volume ratio first, max 4. Not the normal hard filter. */
export function selectElasticityByVolume<T extends { code: string; volRatio: number | null }>(rows: T[], limit = 4): T[] {
  return rows
    .filter((row) => (row.volRatio ?? 0) > 0)
    .sort((a, b) => ((b.volRatio ?? 0) - (a.volRatio ?? 0)) || a.code.localeCompare(b.code))
    .slice(0, limit);
}

export function selectElasticity<T extends ElasticityInput>(rows: T[], limit = 4): T[] {
  return rows
    .filter((row) => elasticityRiskFail(row) == null)
    .sort((a, b) => (trackVolumeRatio(b.dayVolumeRatio)! - trackVolumeRatio(a.dayVolumeRatio)!) || b.code.localeCompare(a.code))
    .slice(0, limit);
}

/**
 * Defense names that are not already in the normal pool take slots inside top K.
 * They must already carry a score on the same scale as the pool. Sort by that score.
 * A tie keeps the normal name ahead, so a mapped defense score cannot become #1 by a tie.
 * At most maxInject defense-only names. Elasticity is not an input.
 */
export function injectDefense<T extends { code: string; score: number }>(composite: T[], defense: T[], topK: number, maxInject = DEFENSE_INJECT_MAX): { book: T[]; injected: string[] } {
  const compositeCodes = new Set(composite.map((row) => row.code));
  const defenseOnly = new Set(defense.filter((row) => !compositeCodes.has(row.code)).map((row) => row.code));
  const byCode = new Map<string, T>();
  for (const row of composite) byCode.set(row.code, row);
  for (const row of defense) if (!byCode.has(row.code)) byCode.set(row.code, row);
  const ranked = [...byCode.values()].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const aDef = defenseOnly.has(a.code) ? 1 : 0;
    const bDef = defenseOnly.has(b.code) ? 1 : 0;
    if (aDef !== bDef) return aDef - bDef;
    return a.code.localeCompare(b.code);
  });
  const book: T[] = [];
  const injected: string[] = [];
  for (const row of ranked) {
    if (book.length >= topK) break;
    if (defenseOnly.has(row.code)) {
      if (injected.length >= maxInject) continue;
      injected.push(row.code);
    }
    book.push(row);
  }
  return { book, injected };
}

/** Place a 0–100 defense score at the same percentile of the normal pool. It cannot exceed the pool's best score. */
export function percentileMapScore(defenseScoreValue: number, poolScores: number[]): number {
  const pool = poolScores.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (!pool.length) return defenseScoreValue;
  const rank = Math.max(0, Math.min(1, defenseScoreValue / 100));
  const index = Math.min(pool.length - 1, Math.max(0, Math.round(rank * (pool.length - 1))));
  return pool[index]!;
}

/** T-1 full-day amount below 2000万 ×0.5. T-1 turnover below 0.2% ×0.7. Both stack. A missing value is not a penalty. */
export function applyLiquidityPenalty(score: number, amount: number | null | undefined, turnover: number | null | undefined): { score: number; amountHit: boolean; turnoverHit: boolean } {
  if (!Number.isFinite(score)) return { score, amountHit: false, turnoverHit: false };
  const amountHit = amount != null && amount < 20_000_000;
  const turnoverHit = turnover != null && turnover < 0.002;
  let next = score;
  if (amountHit) next *= 0.5;
  if (turnoverHit) next *= 0.7;
  return { score: Math.round(next * 100) / 100, amountHit, turnoverHit };
}

/** Mean of positive auction volumes. Missing days are omitted by the caller, not passed as zero. */
export function meanOfPositive(values: number[], minCount: number): number | null {
  if (values.length < minCount) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

export function returnPct(newer: number | null | undefined, older: number | null | undefined): number | null {
  if (newer == null || older == null || !(older > 0) || !(newer > 0)) return null;
  return (newer / older - 1) * 100;
}

export function boardLabel(code: string): Board {
  return boardOf(code);
}
