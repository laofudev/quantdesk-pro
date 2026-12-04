/**
 * Build TradeTick[] from research panel fills for shadow admission / cost stress.
 *
 * Uses only real retained fields (buy auction price/amount, next-day close, exit bar.amount).
 * Never invents fills for blocked/locked/missing-price rows.
 * Never uses buy auction amount as sellRef — missing exit amount → sellRefSource=missing.
 *
 * Label path (fwdNet) and tick path share the same sell-ref rule via buildResearchFillAndLabel.
 */

import type { CostParams } from "./cost";
import { netReturn } from "./cost";
import { zscore } from "./factors";
import type { TradeTick } from "./independent-recalc";
import type { ResearchDay, ResearchFill } from "./iteration";
import { diversifyTargets, filterByScoreQuantile } from "./quantile";

export const RESEARCH_PANEL_NOTIONAL = 100_000;

export type ResearchLabelEvidence = "ok" | "insufficient";

export interface ResearchFillAndLabel {
  fwdNet: number | null;
  fill?: ResearchFill;
  evidence: ResearchLabelEvidence;
  note: string;
}

/**
 * Shared label + fill construction for the research panel.
 * - buyRef = auction amount only (no 100_000 invent)
 * - sellRef = exit-day bar.amount only (never buy auction / never 100_000)
 * - missing sell bar amount → fwdNet=null, fill.sellRefSource=missing (not 0, not old fallback)
 */
export function buildResearchFillAndLabel(opts: {
  buyPx: number;
  sellPx: number;
  buyAuctionAmount: number | null | undefined;
  sellBarAmount: number | null | undefined;
  exitDate: string;
  cost: CostParams;
  notional?: number;
}): ResearchFillAndLabel {
  const notional = opts.notional ?? RESEARCH_PANEL_NOTIONAL;
  if (!(opts.buyPx > 0) || !(opts.sellPx > 0) || !(notional > 0)) {
    return { fwdNet: null, evidence: "insufficient", note: "买/卖价格或名义无效，净收益不可用" };
  }
  if (!(opts.buyAuctionAmount != null && opts.buyAuctionAmount > 0)) {
    return { fwdNet: null, evidence: "insufficient", note: "缺买入竞价额，不编造 buyRef／净收益" };
  }
  const sellFromBar = opts.sellBarAmount != null && opts.sellBarAmount > 0;
  const fill: ResearchFill = {
    buyPx: opts.buyPx,
    sellPx: opts.sellPx,
    notional,
    buyRefAmount: opts.buyAuctionAmount,
    sellRefAmount: sellFromBar ? opts.sellBarAmount! : null,
    sellRefSource: sellFromBar ? "bar" : "missing",
    exitDate: opts.exitDate,
  };
  if (!sellFromBar) {
    return {
      fwdNet: null,
      fill,
      evidence: "insufficient",
      note: "缺卖出日 bar.amount：净收益记 null（不回退买入竞价额或 10 万）",
    };
  }
  const raw = netReturn(opts.buyPx, opts.sellPx, notional, {
    buyRefAmount: opts.buyAuctionAmount,
    sellRefAmount: opts.sellBarAmount!,
  }, opts.cost);
  if (!Number.isFinite(raw)) {
    return { fwdNet: null, fill, evidence: "insufficient", note: "净收益非有限数" };
  }
  return { fwdNet: raw, fill, evidence: "ok", note: "ok" };
}

export type ResearchTicksEvidence = "ok" | "insufficient";

export interface ResearchTicksResult {
  ticks: TradeTick[];
  evidence: ResearchTicksEvidence;
  notes: string[];
  daysWithTicks: number;
  pickedNames: number;
  skippedNoFill: number;
  missingSellRef: number;
}

function scoresFor(day: ResearchDay, weights: Record<string, number>): Map<string, number> {
  const ids = Object.keys(weights);
  const z = Object.fromEntries(ids.map((id) => [id, zscore(new Map(day.rows.map((row) => [row.code, row.factors[id] ?? null])))]));
  return new Map(day.rows.map((row) => [row.code, ids.reduce((sum, id) => sum + (z[id]?.get(row.code) ?? 0) * (weights[id] ?? 0), 0)]));
}

/**
 * For each research day, take the same book selection as walk-forward (weights/topK/quantile)
 * and emit ticks only for names that retained a real ResearchFill.
 */
export function ticksFromResearchBook(
  days: ResearchDay[],
  weights: Record<string, number>,
  topK: number,
  minScoreQuantile: number,
): ResearchTicksResult {
  const ticks: TradeTick[] = [];
  const notes: string[] = [];
  let daysWithTicks = 0;
  let pickedNames = 0;
  let skippedNoFill = 0;
  let missingSellRef = 0;

  for (const day of days) {
    const scores = scoresFor(day, weights);
    const ranked = day.rows
      .map((row) => ({ ...row, score: scores.get(row.code) ?? Number.NEGATIVE_INFINITY }))
      .filter((row) => Number.isFinite(row.score))
      .sort((a, b) => b.score - a.score);
    const picked = diversifyTargets(filterByScoreQuantile(ranked, minScoreQuantile).kept, topK);
    const valued = picked.filter((row) => row.fwdNet != null && Number.isFinite(row.fwdNet));
    if (!valued.length) continue;

    let dayTickCount = 0;
    const weight = 1 / valued.length;
    for (const row of valued) {
      pickedNames += 1;
      if (!row.fill) {
        skippedNoFill += 1;
        continue;
      }
      const fill = row.fill;
      ticks.push({
        date: day.date,
        code: row.code,
        buyPx: fill.buyPx,
        sellPx: fill.sellPx,
        notional: fill.notional,
        buyRefAmount: fill.buyRefAmount,
        sellRefAmount: fill.sellRefAmount,
        sellRefSource: fill.sellRefSource === "bar" ? "bar" : "missing",
        weight,
      });
      if (fill.sellRefSource === "missing" || fill.sellRefAmount == null) missingSellRef += 1;
      dayTickCount += 1;
    }
    if (dayTickCount) daysWithTicks += 1;
  }

  if (!ticks.length) {
    notes.push("研究面板未能还原任何 TradeTick（无可成交 fill，或入选名缺少竞价额/退出价）");
    return {
      ticks: [],
      evidence: "insufficient",
      notes,
      daysWithTicks: 0,
      pickedNames,
      skippedNoFill,
      missingSellRef,
    };
  }

  if (skippedNoFill) {
    notes.push(`入选但无 fill（缺竞价额或不可成交）跳过 ${skippedNoFill} 笔，不编造成交`);
  }
  if (missingSellRef) {
    notes.push(`${missingSellRef}/${ticks.length} 笔缺卖出日 bar.amount，sellRefSource=missing（不用买入竞价额冒充）`);
  }
  notes.push(`从研究面板还原 ${ticks.length} 笔 ticks，覆盖 ${daysWithTicks} 个交易日`);

  return {
    ticks,
    evidence: "ok",
    notes,
    daysWithTicks,
    pickedNames,
    skippedNoFill,
    missingSellRef,
  };
}
