import type { CostParams } from "./cost";
import { buyCost, netReturn, sellCost } from "./cost";
import { isAtLimitDown, ruleFor } from "./board";

export interface PriceBar {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  preClose: number | null;
  volume: number;
  amount: number | null;
  complete: boolean;
  suspended?: boolean;
}

export type SellBlock = "NO_BAR" | "SUSPENDED" | "LIMIT_DOWN_LOCKED";

export function canSellAtClose(bar: PriceBar | undefined, code: string, isST: boolean): { ok: true } | { ok: false; reason: SellBlock } {
  if (!bar || !bar.complete || !(bar.close > 0)) return { ok: false, reason: "NO_BAR" };
  if (bar.suspended || bar.volume <= 0) return { ok: false, reason: "SUSPENDED" };
  if (bar.preClose && bar.preClose > 0 && isAtLimitDown(bar.high, bar.preClose, ruleFor(code, isST, 999))) {
    return { ok: false, reason: "LIMIT_DOWN_LOCKED" };
  }
  return { ok: true };
}

export interface SettlementResult {
  status: "filled" | "deferred" | "settled" | "stuck" | "nodata";
  sellPx: number | null;
  sellDate: string | null;
  delayedDays: number;
  grossRet: number | null;
  netRet: number | null;
  costBuy: number | null;
  costSell: number | null;
  /**
   * Sell-day reference amount used for sell-side slippage (same as settle.ts sellRef).
   * Prefer sell-day bar.amount when > 0; otherwise falls back to auctionAmount.
   * Exposed so backtest exports can carry sell_day_amount for independent recalc parity.
   */
  sellRefAmount: number | null;
  /** True when sellRefAmount came from sell-day bar.amount (not auction fallback). */
  sellRefFromBar: boolean;
  reason?: string;
}

export function settlePosition(input: {
  code: string;
  isST: boolean;
  buyPx: number;
  shares: number;
  auctionAmount: number;
  cost: CostParams;
  tradingDaysAfter: string[];
  bars: Map<string, PriceBar>;
  asOfDate: string;
  sessionComplete: boolean;
  maxDelayDays?: number;
}): SettlementResult {
  const limit = input.maxDelayDays ?? 10;
  let delayed = 0;
  const waiting = (status: "filled" | "deferred", reason?: string): SettlementResult => ({
    status, sellPx: null, sellDate: null, delayedDays: delayed, grossRet: null, netRet: null, costBuy: null, costSell: null, sellRefAmount: null, sellRefFromBar: false, reason,
  });
  for (const day of input.tradingDaysAfter) {
    if (day > input.asOfDate) return waiting(delayed > 0 ? "deferred" : "filled");
    if (day === input.asOfDate && !input.sessionComplete) return waiting(delayed > 0 ? "deferred" : "filled");
    const bar = input.bars.get(day);
    const decision = canSellAtClose(bar, input.code, input.isST);
    if (!decision.ok && decision.reason === "NO_BAR") {
      if (day < input.asOfDate) {
        return { status: "nodata", sellPx: null, sellDate: null, delayedDays: delayed, grossRet: null, netRet: null, costBuy: null, costSell: null, sellRefAmount: null, sellRefFromBar: false, reason: "NO_BAR" };
      }
      return waiting(delayed > 0 ? "deferred" : "filled", "NO_BAR");
    }
    if (!decision.ok) {
      delayed += 1;
      if (delayed > limit) {
        return { status: "stuck", sellPx: null, sellDate: null, delayedDays: delayed, grossRet: null, netRet: null, costBuy: null, costSell: null, sellRefAmount: null, sellRefFromBar: false, reason: decision.reason };
      }
      continue;
    }
    const sellPx = bar!.close;
    const buyNotional = input.shares * input.buyPx;
    const sellNotional = input.shares * sellPx;
    const sellRefFromBar = !!(bar!.amount && bar!.amount > 0);
    const sellRef = sellRefFromBar ? bar!.amount! : input.auctionAmount;
    return {
      status: "settled",
      sellPx,
      sellDate: day,
      delayedDays: delayed,
      grossRet: sellPx / input.buyPx - 1,
      netRet: netReturn(input.buyPx, sellPx, buyNotional, { buyRefAmount: input.auctionAmount, sellRefAmount: sellRef }, input.cost),
      costBuy: buyCost(buyNotional, input.auctionAmount, input.cost),
      costSell: sellCost(sellNotional, sellRef, input.cost),
      sellRefAmount: sellRef,
      sellRefFromBar,
    };
  }
  return waiting(delayed > 0 ? "deferred" : "filled");
}

export interface SettlementView {
  status: string;
  netRet: number | null;
  grossRet: number | null;
  noBuyReason?: string | null;
}

export function summarizeSettlements(rows: SettlementView[]) {
  const settled = rows.filter((row) => row.status === "settled" && row.netRet != null && Number.isFinite(row.netRet));
  const grossRows = settled.filter((row) => row.grossRet != null && Number.isFinite(row.grossRet));
  const wins = settled.filter((row) => (row.netRet ?? 0) > 0);
  const noBuy: Record<string, number> = {};
  for (const row of rows) {
    if (row.status !== "unfilled") continue;
    const key = row.noBuyReason ?? "UNKNOWN";
    noBuy[key] = (noBuy[key] ?? 0) + 1;
  }
  const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
  return {
    rows: rows.length,
    unfilled: rows.filter((row) => row.status === "unfilled").length,
    openFills: rows.filter((row) => row.status !== "unfilled").length,
    settled: settled.length,
    deferred: rows.filter((row) => row.status === "deferred").length,
    stuck: rows.filter((row) => row.status === "stuck").length,
    nodata: rows.filter((row) => row.status === "nodata").length,
    winRateNet: settled.length ? wins.length / settled.length : null,
    avgNet: settled.length ? mean(settled.map((row) => row.netRet!)) : null,
    avgGross: grossRows.length ? mean(grossRows.map((row) => row.grossRet!)) : null,
    noBuy,
    sampleWarning: settled.length > 0 && settled.length < 20,
  };
}
