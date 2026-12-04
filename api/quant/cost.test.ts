import { describe, expect, it } from "vitest";
import { DEFAULT_COST } from "@contracts/quant";
import { buyCost, netReturn, sellCost } from "./cost";
import { configHash } from "./strategy";
describe("cost and deterministic config", () => {
  it("applies minimum commission on both sides", () => { expect(buyCost(1000, 20_000_000, DEFAULT_COST)).toBeGreaterThanOrEqual(5); expect(sellCost(1000, 20_000_000, DEFAULT_COST)).toBeGreaterThan(5); });
  it("charges net costs when gross return is zero", () => expect(netReturn(10, 10, 100_000, { buyRefAmount: 20_000_000, sellRefAmount: 20_000_000 }, DEFAULT_COST)).toBeLessThan(0));
  it("hash is key-order stable", () => expect(configHash({ b: 2, a: { y: 1, x: 2 } })).toBe(configHash({ a: { x: 2, y: 1 }, b: 2 })));
});
