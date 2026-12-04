import { describe, expect, it } from "vitest";
import { REGIME_WEIGHTS, judgeRegime, regimeDiagnostics, weightsForRegime } from "./b0";
import { alignBreaker } from "./breaker";
import { applyPlatformRegime, fetchAlphaXRegime, internalRegimeName, loadOfficialRegime, parseAlphaXRegime, platformRegimeCompare } from "./alphax-regime";

const DEC_02 = {
  status: "ok",
  data: {
    market_regime_cn: "震荡均衡",
    regime_0830_cn: "震荡均衡",
    regime_0925_cn: "震荡均衡",
    auction_trimmed_mean: 0.2884,
    auction_down_ratio: 0.3026,
    calibration_reason: "Trimmed Mean +0.29%未触发修正阈值(宏观信号-0.08)",
    regime_confidence_detail: "0830(neutral)+926(range_bound) 中性 score=+0.00",
  },
};

function dec02Local() {
  return judgeRegime({
    openPcts: Array(100).fill(0.2884),
    sectorAdvRatio: 1.39 / (1 + 1.39),
    stockAdvRatio: 1.61 / (1 + 1.61),
    limitDownCount: 0,
    limitUpCount: 11,
  });
}

describe("B0 1.3.2 regime source", () => {
  it("keeps 2026-12-02 local judgement at 震荡均衡 instead of flipping on one limit-up", () => {
    const row = dec02Local();
    expect(row.upConfirms).toEqual([]);
    expect(row.regime).toBe("震荡均衡");
    expect(row.label).toBe("震荡");
    expect(row.note).toBe("0830-stand-in");
    expect(row.source).toBe("LOCAL");
    expect(row.weights).toEqual(REGIME_WEIGHTS["震荡均衡"]);
    expect(weightsForRegime(row.regime).weights).toEqual({ ethan: 0.25, lucas: 0.1, edwin: 0.2, sophia: 0.3, mia: 0.15 });
    expect(regimeDiagnostics(row).map((item) => item.code)).toEqual(expect.arrayContaining(["REGIME_SOURCE", "REGIME_0830_UNAVAILABLE"]));
    expect(regimeDiagnostics(row)[0]?.detail).toBe("REGIME_SOURCE=LOCAL");
  });

  it("keeps the local regime when a platform payload is present and only writes a comparison", () => {
    const platform = parseAlphaXRegime(DEC_02);
    expect(platform?.marketRegimeCn).toBe("震荡均衡");
    expect(platform?.auctionTrimmedMean).toBeCloseTo(0.2884);
    expect(platform?.auctionDownRatio).toBeCloseTo(0.3026);
    const row = applyPlatformRegime(dec02Local(), platform);
    expect(row.source).toBe("LOCAL");
    expect(row.regime).toBe("震荡均衡");
    expect(row.calibrationReason).toBeNull();
    expect(row.weights).toEqual({ ethan: 0.25, lucas: 0.1, edwin: 0.2, sophia: 0.3, mia: 0.15 });
    const compare = platformRegimeCompare(dec02Local(), platform);
    expect(compare?.detail).toContain("REGIME_SOURCE=LOCAL");
    expect(compare?.detail).toContain("平台对照 震荡均衡");
    expect(compare?.detail).toContain("未触发修正阈值");
  });

  it("maps a display label back to the internal weight row", () => {
    expect(internalRegimeName("竞价偏弱")).toBe("下跌");
    expect(weightsForRegime(internalRegimeName("竞价偏弱")).weights).toEqual(REGIME_WEIGHTS["下跌"]);
  });

  it("feeds the platform TM, down share and circuit_breaker_status into the breaker", () => {
    const platform = parseAlphaXRegime({
      ...DEC_02,
      data: { ...DEC_02.data, circuit_breaker_status: "RISK_REDUCE", circuit_breaker_reason: "平台收缩" },
    });
    const regime = applyPlatformRegime(dec02Local(), platform);
    const row = alignBreaker({
      tm: platform?.auctionTrimmedMean ?? regime.tm,
      downRatio: platform?.auctionDownRatio ?? 0,
      regime: regime.regime,
      platformStatus: platform?.circuitBreakerStatus,
      platformReason: platform?.circuitBreakerReason,
    });
    expect(row.tm).toBeCloseTo(0.2884);
    expect(row.downRatio).toBeCloseTo(0.3026);
    expect(row.status).toBe("RISK_REDUCE");
    expect(row.reason).toBe("平台收缩");
    const local = alignBreaker({ tm: 0.2884, downRatio: 0.3026, regime: "震荡均衡" });
    expect(local.status).toBe("NORMAL");
  });

  it("returns null on a short timeout and does not call the network from the test loader", async () => {
    let called = false;
    const row = await fetchAlphaXRegime("2026-12-02", {
      timeoutMs: 15,
      fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
        called = true;
        init?.signal?.addEventListener("abort", () => reject(new Error("abort")));
      }),
    });
    expect(called).toBe(true);
    expect(row).toBeNull();
    expect(await loadOfficialRegime("2026-12-02")).toBeNull();
  });
});
