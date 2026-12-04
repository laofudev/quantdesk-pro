import { describe, expect, it } from "vitest";
import { C_RANKING_PINS, D_RANKING_PINS, DEFAULT_CONFIGS } from "@contracts/quant";
import { openCdConfig } from "./open-cd-select";

describe("open-source C/D select pins", () => {
  it("C path forces formula pins without mutating C_RANKING_PINS", () => {
    const saved = { ...DEFAULT_CONFIGS.b0, alphaxSynth: false, alphaxSectorBonus: true, smallAmountByAuction: true };
    expect(openCdConfig("C", saved)).toMatchObject(C_RANKING_PINS);
    expect(C_RANKING_PINS).toEqual({ alphaxSynth: true, alphaxSectorBonus: false, smallAmountByAuction: false });
  });

  it("D path forces nine-tier pins", () => {
    const saved = { ...DEFAULT_CONFIGS.b0, alphaxSynth: true, alphaxSectorBonus: true, smallAmountByAuction: true };
    expect(openCdConfig("D", saved)).toMatchObject(D_RANKING_PINS);
    expect(D_RANKING_PINS).toEqual({ alphaxSynth: false, alphaxSectorBonus: false, smallAmountByAuction: false });
  });
});
