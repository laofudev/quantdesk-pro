import type { StrategyConfig } from "@contracts/quant";
import { boardOf, isAtLimitUp, ruleFor } from "./board";

export type BuyBlock =
  | "SUSPENDED"
  | "LIMIT_UP_OPEN"
  | "NO_AUCTION_TRADE"
  | "BSE_EXCLUDED"
  | "B_SHARE_EXCLUDED"
  | "NEW_STOCK_EXCLUDED"
  | "ST_EXCLUDED"
  | "CAPACITY_ZERO"
  | "LOT_UNAFFORDABLE";

export function lotSize(code: string): number {
  return boardOf(code) === "STAR" ? 200 : 100;
}

export function listedOn(listDate: string | null | undefined, delistDate: string | null | undefined, asOfDate: string): boolean {
  if (listDate && listDate > asOfDate) return false;
  if (delistDate && delistDate <= asOfDate) return false;
  return true;
}

export function listedTradingDays(listDate: string | null | undefined, asOfDate: string, tradingDays: readonly string[]): number {
  if (!listDate) return 999;
  return tradingDays.filter((day) => day >= listDate && day <= asOfDate).length;
}

export function isStName(name: string): boolean {
  return /ST|退/.test(name);
}

export type OpenFill =
  | { status: "filled"; shares: number; buyPx: number; notional: number; fillRatio: number }
  | { status: "unfilled"; reason: BuyBlock };

export function evaluateOpenFill(input: {
  code: string;
  name: string;
  preClose: number | null;
  open: number | null;
  auctionAmount: number | null;
  listedTradingDays: number;
  notional: number;
  config: Pick<StrategyConfig, "excludeST" | "excludeBSE" | "cost">;
}): OpenFill {
  const board = boardOf(input.code);
  if (board === "B_SHARE") return { status: "unfilled", reason: "B_SHARE_EXCLUDED" };
  if (input.config.excludeST && isStName(input.name)) return { status: "unfilled", reason: "ST_EXCLUDED" };
  if (input.config.excludeBSE && board === "BSE") return { status: "unfilled", reason: "BSE_EXCLUDED" };
  if (input.listedTradingDays < 5) return { status: "unfilled", reason: "NEW_STOCK_EXCLUDED" };
  if (!input.open || input.open <= 0 || !input.preClose || input.preClose <= 0 || !input.auctionAmount || input.auctionAmount <= 0) {
    return { status: "unfilled", reason: "NO_AUCTION_TRADE" };
  }
  const rule = ruleFor(input.code, isStName(input.name), input.listedTradingDays);
  if (isAtLimitUp(input.open, input.preClose, rule)) return { status: "unfilled", reason: "LIMIT_UP_OPEN" };
  if (!(input.notional > 0)) return { status: "unfilled", reason: "CAPACITY_ZERO" };
  const capacity = input.auctionAmount * input.config.cost.capacityRatio;
  if (!(capacity > 0)) return { status: "unfilled", reason: "CAPACITY_ZERO" };
  const tradable = Math.min(input.notional, capacity);
  const lot = lotSize(input.code);
  const shares = board === "STAR"
    ? Math.floor(tradable / input.open)
    : Math.floor(tradable / input.open / lot) * lot;
  if (shares < lot) return { status: "unfilled", reason: "LOT_UNAFFORDABLE" };
  const notional = shares * input.open;
  return { status: "filled", shares, buyPx: input.open, notional, fillRatio: notional / input.notional };
}
