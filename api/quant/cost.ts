import type { StrategyConfig } from "@contracts/quant";
export type CostParams = StrategyConfig["cost"];
export function slippage(notional: number, refAmount: number, p: CostParams): number {
  const tier = p.slippageTiers.find((t) => refAmount < t.maxAmount) ?? p.slippageTiers[p.slippageTiers.length - 1]!;
  return notional * tier.rate;
}
export function buyCost(notional: number, refAmount: number, p: CostParams): number {
  return Math.max(p.minFee, notional * p.commission) + notional * p.transfer + slippage(notional, refAmount, p);
}
export function sellCost(notional: number, refAmount: number, p: CostParams): number {
  return Math.max(p.minFee, notional * p.commission) + notional * (p.transfer + p.stampSell) + slippage(notional, refAmount, p);
}
export function netReturn(buyPx: number, sellPx: number, notional: number, refs: { buyRefAmount: number; sellRefAmount: number }, p: CostParams): number {
  if (buyPx <= 0 || notional <= 0) return Number.NaN;
  const sellNotional = notional * sellPx / buyPx;
  return (sellNotional - sellCost(sellNotional, refs.sellRefAmount, p) - buyCost(notional, refs.buyRefAmount, p)) / notional - 1;
}
