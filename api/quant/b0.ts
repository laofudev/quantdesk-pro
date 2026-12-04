/**
 * B0 rule engine, ported from QuantDesk 1.0 (quantdesk-pro lib/engine/*).
 * Scoring is point-in-time and uses 09:25 auction fields in place of the 1.0
 * post-open snapshot pct/amount where the two platforms differ by design.
 */
export const B0_LOGIC_VERSION = "1.4.0";

export const ETHAN_WEIGHTS = { trend: 0.18, capital: 0.22, quality: 0.15, position: 0.15, momentum: 0.15, safety: 0.15 } as const;

export type AgentWeights = { ethan: number; lucas: number; edwin: number; sophia: number; mia: number };

export const REGIME_WEIGHTS: Record<string, AgentWeights> = {
  大涨: { ethan: 0.20, lucas: 0.15, edwin: 0.20, sophia: 0.30, mia: 0.15 },
  上涨: { ethan: 0.22, lucas: 0.18, edwin: 0.20, sophia: 0.25, mia: 0.15 },
  震荡偏强: { ethan: 0.25, lucas: 0.10, edwin: 0.20, sophia: 0.30, mia: 0.15 },
  震荡均衡: { ethan: 0.25, lucas: 0.10, edwin: 0.20, sophia: 0.30, mia: 0.15 },
  震荡偏弱: { ethan: 0.20, lucas: 0.15, edwin: 0.20, sophia: 0.30, mia: 0.15 },
  下跌: { ethan: 0.20, lucas: 0.10, edwin: 0.25, sophia: 0.35, mia: 0.10 },
  大跌: { ethan: 0.15, lucas: 0.10, edwin: 0.25, sophia: 0.40, mia: 0.10 },
  超卖反弹: { ethan: 0.30, lucas: 0.15, edwin: 0.20, sophia: 0.20, mia: 0.15 },
  均衡: { ethan: 0.20, lucas: 0.20, edwin: 0.20, sophia: 0.20, mia: 0.20 },
};

export const DEFAULT_WEIGHTS: AgentWeights = { ethan: 0.25, lucas: 0.15, edwin: 0.20, sophia: 0.25, mia: 0.15 };

/**
 * Final-score weights by the internal regime key, not the display label.
 * 大涨 / 上涨 / 震荡偏强 share the label 竞价偏强 and must stay three different rows.
 * An unknown key falls back to 震荡均衡, matching the live frontend `Br[s] || Br.震荡均衡`.
 * DEFAULT_WEIGHTS is the API default_weights field and is not this fallback.
 */
export function weightsForRegime(regime: string): { weights: AgentWeights; known: boolean } {
  const row = REGIME_WEIGHTS[regime];
  if (row) return { weights: row, known: true };
  return { weights: REGIME_WEIGHTS["震荡均衡"]!, known: false };
}

export function weightsArray(w: AgentWeights): number[] {
  return [w.ethan, w.lucas, w.edwin, w.sophia, w.mia];
}

export function clamp100(v: number): number {
  return Math.max(0, Math.min(100, v));
}

export function mean(xs: number[]): number | null {
  const a = xs.filter(Number.isFinite);
  return a.length ? a.reduce((s, v) => s + v, 0) / a.length : null;
}

export function trimmedMean(values: number[], trimRatio = 0.02): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const k = Math.floor(sorted.length * trimRatio);
  const core = sorted.slice(k, sorted.length - k);
  if (core.length === 0) return sorted[Math.floor(sorted.length / 2)]!;
  return core.reduce((s, v) => s + v, 0) / core.length;
}

/**
 * Breadth is an up-share: up / (up + down). 跌多 is share < 0.30, 涨多 is share > 0.70.
 * 2026-12-01's 0.14 and 0.19 were already shares, so those two days stay 下跌.
 */
export const REGIME_DOWN_SHARE = 0.3;
export const REGIME_UP_SHARE = 0.7;
/** Limit-down confirm stays >10. The platform text is 「跌停 > 10 只」. */
export const REGIME_LIMIT_DOWN_COUNT = 10;
/**
 * Limit-up confirm is >20. Inferred: 11 names on 2026-12-02 did not confirm, while 24, 42 and 69 did.
 * The exact line between 11 and 24 is not published.
 */
export const REGIME_LIMIT_UP_COUNT = 20;
/** Overnight A50 + Nasdaq average, in percent. The up-side mirror would be ≥ +0.5, but 宏观正 is a separate 08:30 score. */
export const REGIME_OVERNIGHT_PCT = 0.5;

/** Up count divided by up+down. Both zero leaves the confirm unused. */
export function advShare(up: number, down: number): number | undefined {
  const total = up + down;
  if (total <= 0) return undefined;
  return up / total;
}

export interface RegimeInput {
  openPcts: number[];
  /** Industry up-share: rising industries / (rising + falling). Omitted when the tape has no sector split. */
  sectorAdvRatio?: number;
  limitDownCount: number;
  /** Omitted when the caller did not count limit-up prints. decide() always counts them. */
  limitUpCount?: number;
  /** Name up-share: rising names / (rising + falling). */
  stockAdvRatio?: number;
  /** A50 + Nasdaq overnight average, percent. Null or omitted means the feed is absent. */
  overnightIdxAvg?: number | null;
  /** 08:30 macro bias. True is 宏观正. We do not have this feed. */
  macroPositive?: boolean | null;
}

export interface ConfirmFact {
  key: string;
  side: "down" | "up";
  label: string;
  hit: boolean | null;
  value: number | null;
  detail: string;
}

export type RegimeNote = "0830-stand-in" | "zero-confirm-unverified" | null;
export type RegimeSource = "ALPHAX_API" | "LOCAL";

export interface RegimeResult {
  tm: number;
  regime: string;
  label: string;
  /** Down-side hits only. Callers that predate 1.2.5 read this list. */
  confirms: string[];
  upConfirms: string[];
  facts: ConfirmFact[];
  unavailable: string[];
  note: RegimeNote;
  weights: AgentWeights;
  source: RegimeSource;
  calibrationReason: string | null;
}

function ratioFact(key: string, side: "down" | "up", label: string, ratio: number | undefined, strong: boolean, line: string): ConfirmFact {
  if (ratio === undefined) {
    return { key, side, label, hit: null, value: null, detail: `${line}缺失，不计入` };
  }
  return { key, side, label, hit: strong, value: ratio, detail: `${line} ${ratio.toFixed(2)}` };
}

/** Eight confirm facts. A missing feed is hit=null and is not counted. */
export function regimeFacts(input: RegimeInput): ConfirmFact[] {
  const sectorDown = ratioFact("sector-down", "down", "板块上涨占比<0.30", input.sectorAdvRatio, (input.sectorAdvRatio ?? 1) < REGIME_DOWN_SHARE, "板块上涨占比");
  const sectorUp = ratioFact("sector-up", "up", "板块涨多", input.sectorAdvRatio, (input.sectorAdvRatio ?? 0) > REGIME_UP_SHARE, "板块上涨占比");
  const stockDown = ratioFact("stock-down", "down", "个股上涨占比<0.30", input.stockAdvRatio, (input.stockAdvRatio ?? 1) < REGIME_DOWN_SHARE, "个股上涨占比");
  const stockUp = ratioFact("stock-up", "up", "个股涨多", input.stockAdvRatio, (input.stockAdvRatio ?? 0) > REGIME_UP_SHARE, "个股上涨占比");
  const limitDown: ConfirmFact = {
    key: "limit-down", side: "down", label: "跌停>10只", hit: input.limitDownCount > REGIME_LIMIT_DOWN_COUNT, value: input.limitDownCount,
    detail: `跌停 ${input.limitDownCount} 只`,
  };
  const limitUp: ConfirmFact = input.limitUpCount === undefined
    ? { key: "limit-up", side: "up", label: "涨停>20只", hit: null, value: null, detail: "涨停数没有统计，不计入" }
    : { key: "limit-up", side: "up", label: "涨停>20只", hit: input.limitUpCount > REGIME_LIMIT_UP_COUNT, value: input.limitUpCount, detail: `涨停 ${input.limitUpCount} 只` };
  const overnightMissing = input.overnightIdxAvg === undefined || input.overnightIdxAvg === null;
  const overnight: ConfirmFact = overnightMissing
    ? { key: "overnight", side: "down", label: "隔夜外部指数≤-0.5%", hit: null, value: null, detail: "没有隔夜 A50 与纳指，不计入" }
    : { key: "overnight", side: "down", label: "隔夜外部指数≤-0.5%", hit: input.overnightIdxAvg! <= -REGIME_OVERNIGHT_PCT, value: input.overnightIdxAvg!, detail: `隔夜 A50+纳指 ${input.overnightIdxAvg}%` };
  const macroMissing = input.macroPositive === undefined || input.macroPositive === null;
  const macro: ConfirmFact = macroMissing
    ? { key: "macro", side: "up", label: "宏观正", hit: null, value: null, detail: "没有 08:30 宏观方向，不计入" }
    : { key: "macro", side: "up", label: "宏观正", hit: input.macroPositive === true, value: input.macroPositive ? 1 : 0, detail: input.macroPositive ? "宏观正" : "宏观非正" };
  return [sectorDown, limitDown, overnight, stockDown, sectorUp, limitUp, macro, stockUp];
}

export function checkConfirms(input: RegimeInput): string[] {
  return regimeFacts(input).filter((fact) => fact.side === "down" && fact.hit === true).map((fact) => fact.label);
}

/** Three hits are the extreme row. One or two hits are the mild row. Zero hits do not correct. */
export function correctionLevel(_magnitude: number, hits: number): "extreme" | "mild" | "none" {
  if (hits >= 3) return "extreme";
  if (hits >= 1) return "mild";
  return "none";
}

export function regimeDiagnostics(result: Pick<RegimeResult, "note" | "unavailable" | "regime" | "source" | "calibrationReason" | "tm" | "confirms" | "upConfirms">): { code: string; detail: string }[] {
  const out: { code: string; detail: string }[] = [];
  if (result.source === "ALPHAX_API") {
    out.push({ code: "REGIME_SOURCE", detail: `REGIME_SOURCE=ALPHAX_API${result.calibrationReason ? ` ${result.calibrationReason}` : ""}` });
  } else {
    out.push({ code: "REGIME_SOURCE", detail: "REGIME_SOURCE=LOCAL" });
  }
  if (result.note === "0830-stand-in") {
    const tm = result.tm ?? 0;
    const detail = Math.abs(tm) + 1e-9 < 0.25
      ? `TM 在 ±0.25% 内。现场沿用 08:30 环境，这里没有 08:30 环境，暂记${result.regime}。`
      : `TM ${tm.toFixed(2)}% 这一侧确认为 0，未触发修正，沿用 08:30。这里没有 08:30 环境，暂记${result.regime}。`;
    out.push({ code: "REGIME_0830_UNAVAILABLE", detail });
  }
  if (result.note === "zero-confirm-unverified") {
    out.push({ code: "REGIME_ZERO_CONFIRM_UNVERIFIED", detail: "TM 低于 -0.25% 但跌势确认是 0。平台没有这个样本，仍记超卖反弹。上涨侧确认为 0 时回到震荡均衡，不再沿用 1.2.4。" });
  }
  if (result.unavailable.includes("隔夜A50+纳指")) {
    out.push({ code: "REGIME_OVERNIGHT_UNAVAILABLE", detail: "没有隔夜 A50 与纳指。跌势确认「隔夜均值 ≤ -0.5%」不计入。" });
  }
  if (result.unavailable.includes("宏观正")) {
    out.push({ code: "REGIME_MACRO_UNAVAILABLE", detail: "没有 08:30 宏观方向。涨势确认「宏观正」不计入。不用隔夜指数代替。" });
  }
  return out;
}

export function judgeRegime(input: RegimeInput): RegimeResult {
  const tm = trimmedMean(input.openPcts);
  const facts = regimeFacts(input);
  const downHits = facts.filter((fact) => fact.side === "down" && fact.hit === true).map((fact) => fact.label);
  const upHits = facts.filter((fact) => fact.side === "up" && fact.hit === true).map((fact) => fact.label);
  const unavailable = [...new Set(facts.filter((fact) => fact.hit === null).map((fact) => (
    fact.key === "overnight" ? "隔夜A50+纳指"
      : fact.key === "macro" ? "宏观正"
        : fact.key === "limit-up" ? "涨停数"
          : fact.key.startsWith("sector") ? "板块上涨占比"
            : "个股上涨占比"
  )))];
  const magnitude = Math.abs(tm);
  const downCorrect = correctionLevel(magnitude, downHits.length);
  const upCorrect = correctionLevel(magnitude, upHits.length);
  let regime: string;
  let label: string;
  let note: RegimeNote = null;
  if (tm <= -0.25 && downCorrect === "extreme") {
    regime = "大跌";
    label = "竞价极端偏弱";
  } else if (tm <= -0.25 && downCorrect === "mild") {
    regime = "下跌";
    label = "竞价偏弱";
  } else if (tm >= 0.25 && upCorrect === "extreme") {
    regime = "大涨";
    label = "竞价极端偏强";
  } else if (tm >= 0.25 && upCorrect === "mild") {
    regime = "上涨";
    label = "竞价偏强";
  } else if (tm <= -0.25 && downHits.length === 0) {
    regime = "超卖反弹";
    label = "竞价偏弱（无确认）";
    note = "zero-confirm-unverified";
  } else if (tm >= 0.25 && upHits.length === 0) {
    regime = "震荡均衡";
    label = "震荡";
    note = "0830-stand-in";
  } else {
    regime = "震荡均衡";
    label = "震荡";
    note = "0830-stand-in";
  }
  return { tm, regime, label, confirms: downHits, upConfirms: upHits, facts, unavailable, note, weights: weightsForRegime(regime).weights, source: "LOCAL", calibrationReason: null };
}

/** Rank percentile 0~1 by amount descending; 0 is the largest amount. Codes with no positive amount are omitted. */
export function grabRankByAmount(rows: { code: string; amount: number | null | undefined }[]): Map<string, number> {
  const ranked = rows
    .filter((row): row is { code: string; amount: number } => row.amount != null && row.amount > 0)
    .sort((a, b) => b.amount - a.amount);
  const out = new Map<string, number>();
  if (ranked.length === 0) return out;
  if (ranked.length === 1) {
    out.set(ranked[0]!.code, 0);
    return out;
  }
  ranked.forEach((row, index) => out.set(row.code, index / (ranked.length - 1)));
  return out;
}

export function incrementalMA(maRef: number | null | undefined, n: number, open: number): number | null {
  if (maRef == null) return null;
  return (maRef * (n - 1) + open) / n;
}

export function closeMa(closes: number[], n: number): number | null {
  if (closes.length < n) return null;
  return mean(closes.slice(-n));
}

export function scoreTrend(ma5: number | null, ma20: number | null, ma60: number | null): number {
  if (ma5 == null || ma20 == null || ma60 == null) return 50;
  if (ma5 > ma20 && ma20 > ma60) return 85;
  if (ma5 > ma20) return 70;
  if (ma5 > ma60) return 60;
  if (ma20 > ma60) return 50;
  return 30;
}

export function scoreCapital(input: { volumeExpansion?: number | null; grabRankPct?: number | null; streak?: number | null }): number {
  const signals: { value: number; weight: number }[] = [];
  const ve = input.volumeExpansion;
  if (ve != null && ve > 0) {
    if (ve >= 1.6) signals.push({ value: 85, weight: 0.4 });
    else if (ve >= 1.2) signals.push({ value: 70, weight: 0.4 });
    else if (ve >= 0.9) signals.push({ value: 55, weight: 0.4 });
    else signals.push({ value: 35, weight: 0.4 });
  }
  const gp = input.grabRankPct;
  if (gp != null) {
    if (gp <= 0.05) signals.push({ value: 90, weight: 0.35 });
    else if (gp <= 0.2) signals.push({ value: 75, weight: 0.35 });
    else if (gp <= 0.6) signals.push({ value: 55, weight: 0.35 });
    else signals.push({ value: 40, weight: 0.35 });
  }
  const st = input.streak;
  if (st != null && st > 0) {
    if (st >= 3) signals.push({ value: 80, weight: 0.25 });
    else if (st === 2) signals.push({ value: 65, weight: 0.25 });
    else signals.push({ value: 50, weight: 0.25 });
  }
  if (signals.length === 0) return 50;
  const totalWeight = signals.reduce((s, x) => s + x.weight, 0);
  return Math.round((signals.reduce((s, x) => s + x.value * x.weight, 0) / totalWeight) * 100) / 100;
}

/** `roe` is a fraction (0.08 = 8%), matching the platform finance table. */
export function scoreQuality(input: { pe?: number | null; pb?: number | null; roe?: number | null }): number {
  const { pe, pb, roe } = input;
  if (pe == null && pb == null && roe == null) return 50;
  let s = 55;
  if (pe != null && pe > 0 && pe < 50) s = 70;
  else if (pb != null && pb < 5) s = 70;
  if (roe != null && roe > 0.08) s += 15;
  return clamp100(s);
}

export function scorePosition(price: number, ma5: number | null, ma20: number | null): number {
  if (ma5 == null || ma5 <= 0) return 50;
  const bias = (price / ma5 - 1) * 100;
  const supportDist = ma20 != null && ma20 > 0 ? (price / ma20 - 1) * 100 : 0;
  if (bias < 3) return 85;
  if (bias < 5 && supportDist < 30) return 70;
  if (bias < 8) return 55;
  return 35;
}

export function scoreMomentum(ret: number | null): number {
  if (ret == null) return 50;
  const mom = ret * 100;
  if (mom >= 5 && mom <= 30) return 80;
  if (mom > 30 && mom <= 60) return 65;
  if (mom >= 0 && mom < 5) return 50;
  if (mom < 0) return 35;
  return 55;
}

export function scoreSafety(amp20: number | null): number {
  if (amp20 == null) return 50;
  if (amp20 < 0.04) return 80;
  if (amp20 < 0.07) return 60;
  return 40;
}

export function techBonus(input: {
  volRatio: number | null;
  gapPct: number;
  price: number;
  ma5: number | null;
  ma20: number | null;
  ma60: number | null;
  high20: number;
  high250: number;
  low20: number;
}): { bonus: number; hits: string[] } {
  const { volRatio: vr, gapPct, price } = input;
  let bonus = 0;
  const hits: string[] = [];
  if (vr != null && vr > 10 && gapPct < 4) { bonus += 15; hits.push("蓄势爆量 +15"); }
  else if (vr != null && vr > 5 && gapPct < 5) { bonus += 10; hits.push("放量蓄势 +10"); }
  if ((vr == null || vr < 2) && gapPct > 5 && (vr == null || vr > 0)) { bonus -= 10; hits.push("无量空涨 -10"); }
  if (gapPct > 8) { bonus -= 15; hits.push("一致性陷阱(高开>8%) -15"); }
  if ((input.high20 > 0 && price < input.high20 * 0.9) || (input.high250 > 0 && price < input.high250 * 0.9)) {
    bonus -= 10; hits.push("高位压力 -10");
  }
  if (input.low20 > 0 && price >= input.low20 && price < input.low20 * 1.2) { bonus += 8; hits.push("低位启动 +8"); }
  if (input.ma5 != null && input.ma20 != null && input.ma60 != null && input.ma5 > input.ma20 && input.ma20 > input.ma60) {
    bonus += 5; hits.push("均线多头 +5");
  }
  if (input.ma20 != null && input.ma20 > 0) {
    const d = (price / input.ma20 - 1) * 100;
    if (d >= 0 && d < 3) { bonus += 5; hits.push("接近支撑 +5"); }
  }
  return { bonus, hits };
}

export interface EthanDetails {
  trend: number; capital: number; quality: number; position: number; momentum: number; safety: number;
  tech_bonus: number; bonus_hits: string[];
}

export function scoreEthanParts(dims: EthanDetails): number {
  const raw =
    dims.trend * ETHAN_WEIGHTS.trend +
    dims.capital * ETHAN_WEIGHTS.capital +
    dims.quality * ETHAN_WEIGHTS.quality +
    dims.position * ETHAN_WEIGHTS.position +
    dims.momentum * ETHAN_WEIGHTS.momentum +
    dims.safety * ETHAN_WEIGHTS.safety;
  return Math.round(clamp100(raw + dims.tech_bonus) * 100) / 100;
}

export function catalystScore(titles?: string[]): { score: number; hit: string } {
  if (!titles || titles.length === 0) return { score: 1, hit: "无公告（中性 +1）" };
  const text = titles.join(" ");
  if (/回购|增持|预增/.test(text)) return { score: 5, hit: "强催化（回购/增持/预增）+5" };
  if (/中标|订单/.test(text)) return { score: 3, hit: "中催化（中标/订单）+3" };
  return { score: 1, hit: "中性 +1" };
}

export function hasNegativeCatalyst(titles?: string[]): string | null {
  if (!titles || titles.length === 0) return null;
  const text = titles.join(" ");
  const m = text.match(/立案|减持|预亏/);
  return m ? m[0] : null;
}

export function scoreLucas(input: {
  peersSelected: number;
  sectorPct: number;
  rankInSector: number;
  hotSector: boolean;
  weakSector: boolean;
  openPct: number;
  bias5Pct: number;
  titles?: string[];
}): { score: number; hits: string[] } {
  const hits: string[] = [];
  let score = 50;
  const peers = input.peersSelected;
  if (peers >= 5) { score += 12; hits.push(`同板块入选${peers}只 +12`); }
  else if (peers >= 3) { score += 10; hits.push(`同板块入选${peers}只 +10`); }
  else if (peers >= 2) { score += 8; hits.push(`同板块入选${peers}只 +8`); }
  const sp = input.sectorPct;
  if (sp > 5) { score += 6; hits.push(`板块强度${sp.toFixed(1)}% +6`); }
  else if (sp >= 3) { score += 4; hits.push(`板块强度${sp.toFixed(1)}% +4`); }
  else if (sp >= 1) { score += 2; hits.push(`板块强度${sp.toFixed(1)}% +2`); }
  else { score += 1; hits.push("板块强度<1% +1"); }
  const rank = input.rankInSector;
  if (rank === 1) { score += 3; hits.push("板块内第1名 +3"); }
  else if (rank === 2) { score += 2; hits.push("板块内第2名 +2"); }
  else if (rank === 3) { score += 1; hits.push("板块内第3名 +1"); }
  if (input.hotSector) { score *= 1.3; hits.push("命中竞价强势板块 ×1.3"); }
  if (input.weakSector && (input.bias5Pct > 8 || input.openPct > 4)) {
    score -= 30; hits.push("弱势板块且乖离>8%/高开>4% -30");
  }
  const cat = catalystScore(input.titles);
  score += cat.score;
  hits.push(cat.hit);
  return { score: Math.round(clamp100(score) * 100) / 100, hits };
}

/** Industries in the top/bottom 20% of mean auction gap (need ≥5 industries with ≥3 stocks). */
export function classifySectorHeat(sectorPct: Map<string, { meanGapPct: number; count: number }>): { hot: Set<string>; weak: Set<string> } {
  const ranked = [...sectorPct.entries()].filter(([, v]) => v.count >= 3).sort((a, b) => b[1].meanGapPct - a[1].meanGapPct);
  const hot = new Set<string>();
  const weak = new Set<string>();
  if (ranked.length >= 5) {
    const n = Math.max(1, Math.round(ranked.length * 0.2));
    for (const [name] of ranked.slice(0, n)) hot.add(name);
    for (const [name] of ranked.slice(-n)) weak.add(name);
  }
  return { hot, weak };
}

export {
  checkSophia,
  scoreSophia,
  scoreT0,
  synthesize,
  techScore,
  LIVE_AGENT_WEIGHTS,
  type SophiaCheck,
} from "./b0-align";

export function scoreMia(openPct: number, tm: number): { score: number; excess: number } {
  const excess = openPct - tm;
  return { score: Math.round(clamp100(50 + excess * 10) * 100) / 100, excess: Math.round(excess * 100) / 100 };
}

export function titleFromStructuredAnnouncement(source: string, raw: { type?: string | null; inDe?: string | null; proc?: string | null }): string | null {
  if (source === "repurchase") return "回购";
  if (source === "holdertrade") {
    const side = (raw.inDe ?? "").toUpperCase();
    if (side === "IN") return "增持";
    if (side === "DE") return "减持";
    return null;
  }
  if (source === "forecast") {
    const type = raw.type ?? "";
    if (/预增|略增|续盈/.test(type)) return "预增";
    if (/预亏|首亏|续亏|略减|预减/.test(type)) return "预亏";
    return type || null;
  }
  return null;
}
