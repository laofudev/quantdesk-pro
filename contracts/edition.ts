/**
 * Open-source edition flag for this branch.
 *
 * When true:
 * - Nav keeps only 今日工作台 / 选股日志 / 设置
 * - Backtest / factor / data-health / rules routes and APIs are unavailable
 * - Morning CTA runs C + D from the same stored 09:25 tape
 *
 * Does not change C_RANKING_PINS or the official 09:26 ranking formula.
 */
export const IS_OPEN_SOURCE = true as const;

export const OPEN_SOURCE_NAV_PATHS = ["/", "/journal", "/settings"] as const;

export const OPEN_SOURCE_BLOCKED_PATHS = [
  "/backtest",
  "/factors",
  "/data",
  "/rules",
] as const;
