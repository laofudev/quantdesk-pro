import { describe, expect, it } from "vitest";
import { REGIME_WEIGHTS, judgeRegime, regimeDiagnostics, weightsForRegime } from "./b0";

describe("B0 1.2.5 judgeRegime follows the live confirm counts", () => {
  it("2026-12-01: TM -0.63 and two down confirms is 下跌 at 20/10/25/35/10", () => {
    const row = judgeRegime({
      openPcts: Array(100).fill(-0.63),
      sectorAdvRatio: 0.14,
      stockAdvRatio: 0.19,
      limitDownCount: 0,
      limitUpCount: 0,
    });
    expect(row.tm).toBeCloseTo(-0.63, 6);
    expect(row.confirms).toEqual(["板块上涨占比<0.30", "个股上涨占比<0.30"]);
    expect(row.regime).toBe("下跌");
    expect(row.label).toBe("竞价偏弱");
    expect(weightsForRegime(row.regime).weights).toEqual(REGIME_WEIGHTS["下跌"]);
    expect(row.weights).toEqual({ ethan: 0.2, lucas: 0.1, edwin: 0.25, sophia: 0.35, mia: 0.1 });
    expect(row.unavailable).toEqual(expect.arrayContaining(["隔夜A50+纳指", "宏观正"]));
    expect(regimeDiagnostics(row).map((item) => item.code)).toEqual(["REGIME_SOURCE", "REGIME_OVERNIGHT_UNAVAILABLE", "REGIME_MACRO_UNAVAILABLE"]);
  });

  it("TM -0.28 with three confirms is 大跌, with no -0.8 gate", () => {
    const row = judgeRegime({
      openPcts: Array(100).fill(-0.28),
      sectorAdvRatio: 0.14,
      stockAdvRatio: 0.19,
      limitDownCount: 11,
      limitUpCount: 0,
    });
    expect(row.confirms).toHaveLength(3);
    expect(row.regime).toBe("大跌");
    expect(row.label).toBe("竞价极端偏弱");
    expect(weightsForRegime(row.regime).weights).toEqual({ ethan: 0.15, lucas: 0.1, edwin: 0.25, sophia: 0.4, mia: 0.1 });
  });

  it("limit-up 11 is not a confirm, limit-up 42 is, and three up confirms are 大涨", () => {
    const one = judgeRegime({
      openPcts: Array(100).fill(0.5),
      sectorAdvRatio: 0.5,
      stockAdvRatio: 0.5,
      limitDownCount: 0,
      limitUpCount: 11,
    });
    expect(one.upConfirms).toEqual([]);
    expect(one.regime).toBe("震荡均衡");
    expect(one.note).toBe("0830-stand-in");
    expect(weightsForRegime(one.regime).weights).toEqual(REGIME_WEIGHTS["震荡均衡"]);
    const wide = judgeRegime({
      openPcts: Array(100).fill(0.37),
      sectorAdvRatio: 0.5,
      stockAdvRatio: 0.5,
      limitDownCount: 0,
      limitUpCount: 42,
    });
    expect(wide.upConfirms).toEqual(["涨停>20只"]);
    expect(wide.regime).toBe("上涨");
    expect(wide.label).toBe("竞价偏强");

    const three = judgeRegime({
      openPcts: Array(100).fill(0.5),
      sectorAdvRatio: 0.9,
      stockAdvRatio: 0.9,
      limitDownCount: 0,
      limitUpCount: 42,
    });
    expect(three.upConfirms).toEqual(["板块涨多", "涨停>20只", "个股涨多"]);
    expect(three.regime).toBe("大涨");
    expect(three.label).toBe("竞价极端偏强");
    expect(weightsForRegime(three.regime).weights).toEqual(REGIME_WEIGHTS["大涨"]);
  });

  it("keeps 震荡均衡 inside ±0.25 and warns that 08:30 is missing", () => {
    const row = judgeRegime({ openPcts: Array(100).fill(0.1), limitDownCount: 0, limitUpCount: 0, sectorAdvRatio: 1, stockAdvRatio: 1 });
    expect(row.regime).toBe("震荡均衡");
    expect(row.label).toBe("震荡");
    expect(row.note).toBe("0830-stand-in");
    expect(weightsForRegime(row.regime).weights).toEqual(REGIME_WEIGHTS["震荡均衡"]);
    expect(regimeDiagnostics(row).some((item) => item.code === "REGIME_0830_UNAVAILABLE")).toBe(true);
  });

  it("keeps the down-side zero-confirm branch and sends the up side back to 震荡均衡", () => {
    const down = judgeRegime({ openPcts: Array(100).fill(-0.4), limitDownCount: 0, limitUpCount: 0, sectorAdvRatio: 0.5, stockAdvRatio: 0.5 });
    expect(down.regime).toBe("超卖反弹");
    expect(down.label).toBe("竞价偏弱（无确认）");
    expect(down.note).toBe("zero-confirm-unverified");
    const up = judgeRegime({ openPcts: Array(100).fill(1), limitDownCount: 0, limitUpCount: 0, sectorAdvRatio: 0.5, stockAdvRatio: 0.5 });
    expect(up.regime).toBe("震荡均衡");
    expect(up.label).toBe("震荡");
    expect(up.note).toBe("0830-stand-in");
    expect(regimeDiagnostics(up).some((item) => item.code === "REGIME_ZERO_CONFIRM_UNVERIFIED")).toBe(false);
    expect(regimeDiagnostics(up).some((item) => item.code === "REGIME_0830_UNAVAILABLE")).toBe(true);
    expect(regimeDiagnostics(up).find((item) => item.code === "REGIME_0830_UNAVAILABLE")?.detail).toContain("确认为 0");
  });
});
