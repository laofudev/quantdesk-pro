import { describe, expect, it } from "vitest";
import { IS_OPEN_SOURCE, OPEN_SOURCE_BLOCKED_PATHS, OPEN_SOURCE_NAV_PATHS } from "./edition";

describe("open-source edition", () => {
  it("keeps only workbench, journal, and settings in the nav", () => {
    expect(IS_OPEN_SOURCE).toBe(true);
    expect([...OPEN_SOURCE_NAV_PATHS]).toEqual(["/", "/journal", "/settings"]);
  });

  it("blocks research routes including backtest", () => {
    expect(OPEN_SOURCE_BLOCKED_PATHS).toContain("/backtest");
    expect(OPEN_SOURCE_BLOCKED_PATHS).toContain("/factors");
    expect(OPEN_SOURCE_BLOCKED_PATHS).toContain("/data");
    expect(OPEN_SOURCE_BLOCKED_PATHS).toContain("/rules");
  });
});
