import { describe, expect, it } from "vitest";
import { shAt, shDate, shHMS, sessionPhase } from "./time";
describe("Shanghai time", () => {
  const d = "2026-11-30";
  it("round-trips Shanghai timestamps", () => { const t = shAt(d, "09:25:05"); expect(shDate(t)).toBe(d); expect(shHMS(t)).toBe("09:25:05"); });
  it.each([["09:14:59", "premarket"], ["09:15:00", "auction_cancellable"], ["09:19:59", "auction_cancellable"], ["09:20:00", "auction_locked"], ["09:24:59", "auction_locked"], ["09:25:00", "auction_matched"], ["09:29:59", "auction_matched"], ["09:30:00", "am"], ["11:30:00", "am"], ["13:00:00", "pm"], ["14:57:00", "close_auction"], ["15:00:00", "after"]] as const)("phase %s", (hms, phase) => expect(sessionPhase(shAt(d, hms), true)).toBe(phase));
  it("closed days stay closed", () => expect(sessionPhase(shAt(d, "09:25:00"), false)).toBe("closed"));
});
