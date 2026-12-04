/**
 * Strategy family (B0 / Q1 / …) is metadata only.
 * Auto official promotion is always closed; switching Champion requires human approval
 * of a PROMOTION_PENDING (or legacy pending) proposal via the independent approve action.
 */

import { isHumanApprovableStatus } from "./morning-select";

/** Machine-writable status after OOS gates pass; never means Champion. */
export const PROMOTION_PENDING_STATUS = "promotion_pending" as const;

export function canAutoPromoteToOfficial(): { ok: false; reason: string } {
  return { ok: false, reason: "自动晋升已关闭：切换 official 必须人工批准，AI 与自迭代不得改正式默认。" };
}

/**
 * Human-approve gate. Does not reject by strategy family name.
 * Only PROMOTION_PENDING (and legacy pending) may be approved.
 */
export function canPromoteToOfficial(proposal: {
  strategyId: string;
  status?: string | null;
}): { ok: true } | { ok: false; reason: string } {
  if (proposal.status != null && !isHumanApprovableStatus(proposal.status)) {
    return { ok: false, reason: `提案状态为 ${proposal.status}，只有 promotion_pending（或遗留 pending）才能人工晋升。` };
  }
  if (proposal.strategyId !== "b0" && proposal.strategyId !== "q1") {
    return { ok: false, reason: `未知策略家族 ${proposal.strategyId}，无法晋升。` };
  }
  return { ok: true };
}
