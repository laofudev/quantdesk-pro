import { describe, expect, it } from "vitest";
import {
  offlineQ1Features,
  onlineQ1Features,
  Q1_FEATURE_PIPELINE,
  q1RawFactors,
} from "./factors";

describe("Q1 online/offline feature pipelines", () => {
  it("documents a shared core rather than pretending two algorithms exist", () => {
    expect(Q1_FEATURE_PIPELINE.sharedCore).toBe("q1RawFactors");
    expect(Q1_FEATURE_PIPELINE.onlineEntry).toBe("onlineQ1Features");
    expect(Q1_FEATURE_PIPELINE.offlineEntry).toBe("offlineQ1Features");
    expect(Q1_FEATURE_PIPELINE.note).toMatch(/共用同一公式/);
  });

  it("online and offline entries equal q1RawFactors on the same sample", () => {
    const auction = { gap: 0.03, turnover: 0.012, amount: 25_000_000, price: 12.5 };
    const bars = Array.from({ length: 40 }, (_, i) => ({
      close: 10 + i * 0.05,
      high: 10.2 + i * 0.05,
      low: 9.8 + i * 0.05,
      amount: 8_000_000 + i * 1000,
    }));
    const core = q1RawFactors(auction, bars);
    expect(onlineQ1Features(auction, bars)).toEqual(core);
    expect(offlineQ1Features(auction, bars)).toEqual(core);
    expect(onlineQ1Features(auction, bars)).toEqual(offlineQ1Features(auction, bars));
  });
});
