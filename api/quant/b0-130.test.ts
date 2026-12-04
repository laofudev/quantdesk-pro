import { describe, expect, it } from "vitest";
import { comparisonCsv, exposureForMode, marketBreaker, noEntryReason, resolvePositionMode, skippedEntryNote, summarizeMode, type ModeDay } from "./breaker";

describe("B0 1.3.0 market breaker", () => {
  it("matches the live thresholds, including 2026-12-01", () => {
    expect(marketBreaker({ tm: -0.63, downRatio: 0.716, regime: "下跌" }).status).toBe("RISK_REDUCE");
    expect(marketBreaker({ tm: -1.6, downRatio: 0.4, regime: "震荡均衡" }).status).toBe("RISK_OFF");
    expect(marketBreaker({ tm: -0.9, downRatio: 0.72, regime: "下跌" }).status).toBe("RISK_OFF");
    expect(marketBreaker({ tm: -1.1, downRatio: 0.4, regime: "大跌" }).status).toBe("RISK_OFF");
    expect(marketBreaker({ tm: -0.4, downRatio: 0.4, regime: "下跌" }).status).toBe("RISK_REDUCE");
    expect(marketBreaker({ tm: -0.2, downRatio: 0.8, regime: "震荡均衡" }).status).toBe("NORMAL");
  });

  it("checks RISK_OFF before RISK_REDUCE and treats 大跌 as weak", () => {
    const off = marketBreaker({ tm: -1.6, downRatio: 0.9, regime: "下跌" });
    expect(off.status).toBe("RISK_OFF");
    expect(off.reason).toContain("-1.5%");
    expect(marketBreaker({ tm: -0.4, downRatio: 0.2, regime: "大跌" }).status).toBe("RISK_REDUCE");
  });
});

describe("position modes", () => {
  it("defaults to skip_both and lets a saved mode beat the env", () => {
    expect(resolvePositionMode({}, undefined)).toBe("skip_both");
    expect(resolvePositionMode({}, "always")).toBe("always");
    expect(resolvePositionMode({ positionMode: "skip_off" }, "always")).toBe("skip_off");
    expect(resolvePositionMode({}, "nope")).toBe("skip_both");
  });

  it("skips 2026-12-01 under the default mode", () => {
    const row = marketBreaker({ tm: -0.63, downRatio: 0.716, regime: "下跌" });
    expect(row.status).toBe("RISK_REDUCE");
    const mode = resolvePositionMode({}, undefined);
    expect(exposureForMode(mode, row.status, 1)).toBe(0);
    expect(noEntryReason(0)).toBe("NO_ENTRY_BREAKER");
    expect(skippedEntryNote(row.status)).toBe("熔断: RISK_REDUCE, 不开仓");
  });

  it("maps each mode onto exposure and records a flat book as no entry", () => {
    expect(exposureForMode("always", "RISK_OFF", 0.3)).toBe(1);
    expect(exposureForMode("skip_reduce", "RISK_REDUCE", 1)).toBe(0);
    expect(exposureForMode("skip_reduce", "RISK_OFF", 1)).toBe(1);
    expect(exposureForMode("skip_off", "RISK_OFF", 1)).toBe(0);
    expect(exposureForMode("skip_off", "RISK_REDUCE", 1)).toBe(1);
    expect(exposureForMode("skip_both", "RISK_REDUCE", 1)).toBe(0);
    expect(exposureForMode("skip_both", "NORMAL", 0)).toBe(1);
    expect(exposureForMode("regime_exposure", "NORMAL", 0.6)).toBe(0.6);
    expect(exposureForMode("regime_exposure", "RISK_OFF", 0)).toBe(0);
    const flat = exposureForMode("skip_both", "RISK_OFF", 1);
    expect(flat).toBe(0);
    expect(noEntryReason(flat / 8)).toBe("NO_ENTRY_BREAKER");
    expect(noEntryReason(1 / 8)).toBeNull();
  });
});

describe("five-mode comparison", () => {
  it("summarizes return, drawdown, win rate, trade days and the two slices", () => {
    const days: ModeDay[] = [
      { date: "2026-12-01", regime: "下跌", breaker: "RISK_REDUCE", ret: 0.01, filled: 2, wins: 1 },
      { date: "2026-12-02", regime: "大跌", breaker: "RISK_OFF", ret: -0.02, filled: 0, wins: 0 },
    ];
    const summary = summarizeMode("always", days);
    expect(summary.cumulative).toBeCloseTo(1.01 * 0.98 - 1, 6);
    expect(summary.maxDrawdown).not.toBeNull();
    expect(summary.winRate).toBe(0.5);
    expect(summary.tradeDays).toBe(1);
    expect(summary.byRegime).toEqual([
      { key: "下跌", days: 1, avgNet: 0.01, winRate: 1 },
      { key: "大跌", days: 1, avgNet: -0.02, winRate: 0 },
    ]);
    expect(summary.byBreaker.map((row) => row.key)).toEqual(["RISK_REDUCE", "RISK_OFF"]);
    const csv = comparisonCsv([summary]);
    expect(csv.split("\n")[0]).toBe("mode,cumulative,annualized,maxDrawdown,winRate,tradeDays");
    expect(csv).toContain("always,");
    expect(csv).toContain("regime,always:下跌,1,0.01,1");
    expect(csv).toContain("breaker,always:RISK_OFF,1,-0.02,0");
  });
});
