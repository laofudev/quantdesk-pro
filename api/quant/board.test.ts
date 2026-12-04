import { describe, expect, it } from "vitest";
import { boardOf, limitPrices, normalizeCode, roundHalfUp2, ruleFor } from "./board";
describe("board and price limits", () => {
  it.each([["600000", "SH_MAIN"], ["688001", "STAR"], ["000001", "SZ_MAIN"], ["300001", "CHINEXT"], ["830001", "BSE"], ["900901", "B_SHARE"]] as const)("maps %s", (code, board) => expect(boardOf(code)).toBe(board));
  it("normalizes exchange suffixes", () => { expect(normalizeCode("600000.sh")).toBe("600000.SH"); expect(normalizeCode("000001")).toBe("000001.SZ"); });
  it("rounds half up to cents", () => { expect(limitPrices(10, ruleFor("600000", false))).toEqual({ up: 11, down: 9 }); expect(limitPrices(3.33, ruleFor("600000", false))?.up).toBe(3.66); expect(limitPrices(9.99, ruleFor("300001", false))).toEqual({ up: 11.99, down: 7.99 }); expect(limitPrices(2.05, ruleFor("600000", true))).toEqual({ up: 2.15, down: 1.95 }); expect(roundHalfUp2(1.005)).toBe(1.01); });
  it("supports no-limit listings", () => expect(limitPrices(10, ruleFor("300001", false, 3))).toBeNull());
});
