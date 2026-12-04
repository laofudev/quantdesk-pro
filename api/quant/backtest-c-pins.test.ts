import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { C_RANKING_PINS } from "@contracts/quant";

describe("backtest official C-pin preset", () => {
  it("keeps C_RANKING_PINS unchanged and wires officialCPins into queue/execute", () => {
    expect(C_RANKING_PINS).toEqual({ alphaxSynth: true, alphaxSectorBonus: false, smallAmountByAuction: false });
    const src = readFileSync(new URL("./backtest.ts", import.meta.url), "utf8");
    expect(src).toContain("officialCPins");
    expect(src).toContain("...C_RANKING_PINS");
    expect(src).toContain("按现行正式 C 钉死回测");
  });
});
