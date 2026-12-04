import { describe, expect, it } from "vitest";
import { canAutoPromoteToOfficial, canPromoteToOfficial, PROMOTION_PENDING_STATUS } from "./promote-gate";

describe("promotion gate (family-decoupled, auto closed, PROMOTION_PENDING)", () => {
  it("always closes automatic official promotion", () => {
    expect(canAutoPromoteToOfficial()).toEqual({
      ok: false,
      reason: "自动晋升已关闭：切换 official 必须人工批准，AI 与自迭代不得改正式默认。",
    });
  });

  it("allows human approval for B0 and Q1 in promotion_pending (no family hardblock)", () => {
    expect(canPromoteToOfficial({ strategyId: "q1", status: PROMOTION_PENDING_STATUS })).toEqual({ ok: true });
    expect(canPromoteToOfficial({ strategyId: "b0", status: PROMOTION_PENDING_STATUS })).toEqual({ ok: true });
    expect(canPromoteToOfficial({ strategyId: "q1", status: "pending" })).toEqual({ ok: true });
  });

  it("rejects non-approvable statuses", () => {
    expect(canPromoteToOfficial({ strategyId: "b0", status: "rejected" }).ok).toBe(false);
    expect(canPromoteToOfficial({ strategyId: "b0", status: "promoted" }).ok).toBe(false);
  });
});
