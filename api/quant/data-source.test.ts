import { describe, expect, it } from "vitest";
import { eligibleBookSize, officialAuctionChoice, officialTapeDecision, parseAuctionPrimary, jobProviderNeed, pickJobOwner, tushareAuctionIsComplete, waitUntilHms, TUSHARE_OFFICIAL_DEADLINE, TUSHARE_OFFICIAL_POLL_START } from "./data-source";
import { nonCommonStock } from "./board";
import { isOfficialRun } from "./official";
import { dueJobs } from "./schedule";

describe("Tushare-first official auction policy", () => {
  it("defaults an unknown setting to tushare", () => {
    expect(parseAuctionPrimary(undefined)).toBe("tushare");
    expect(parseAuctionPrimary("fuyao")).toBe("fuyao");
  });

  it("treats today's 6110-row stk_auction as complete and a 94.2% tape as not", () => {
    expect(tushareAuctionIsComplete(6110, 5927)).toBe(true);
    expect(tushareAuctionIsComplete(5584, 5927)).toBe(false);
    expect(tushareAuctionIsComplete(6110, 0)).toBe(true);
    expect(tushareAuctionIsComplete(100, 0)).toBe(false);
  });

  it("measures the 98% line on common stocks, so funds in the universe do not keep Tushare incomplete", () => {
    const stocks: string[] = [];
    let n = 600000;
    while (stocks.length < 5800 && n < 690000) {
      const code = `${String(n).padStart(6, "0")}.SH`;
      if (!nonCommonStock(code)) stocks.push(code);
      n += 1;
    }
    const funds = Array.from({ length: 127 }, (_, i) => `51${String(i).padStart(4, "0")}.SH`);
    expect(funds.every((code) => nonCommonStock(code))).toBe(true);
    const universe = [...stocks, ...funds];
    expect(universe).toHaveLength(5927);
    expect(eligibleBookSize(universe)).toBe(5800);
    expect(tushareAuctionIsComplete(5700, universe.length)).toBe(false);
    expect(tushareAuctionIsComplete(5700, eligibleBookSize(universe))).toBe(true);
    const ready = officialAuctionChoice({ primary: "tushare", hms: "09:26:00", tushare: { ok: true, got: 5700, expected: 5800 }, hasFuyao: true });
    expect(ready.use).toBe("tushare");
    expect(officialTapeDecision(ready, { tushareRows: 5700, fuyaoRows: 5816 }).source).toBe("tushare");
  });

  it("does not hand the 09:26 book to Fuyao while Tushare is still short of 98%", () => {
    const waiting = officialAuctionChoice({ primary: "tushare", hms: "09:26:00", tushare: { ok: true, got: 5700, expected: 5927 }, hasFuyao: true });
    expect(waiting.use).toBe("wait");
    expect(officialTapeDecision(waiting, { tushareRows: 5700, fuyaoRows: 5816 })).toMatchObject({ source: "hold", fillFromTushare: false });
    const deadline = officialAuctionChoice({ primary: "tushare", hms: TUSHARE_OFFICIAL_DEADLINE, tushare: { ok: true, got: 100, expected: 5800 }, hasFuyao: true });
    expect(officialTapeDecision(deadline, { tushareRows: 100, fuyaoRows: 5816 }).source).toBe("fuyao");
  });

  it("waits for Tushare until 09:26, then accepts a complete tape, and falls back after 09:28:30", () => {
    expect(officialAuctionChoice({ primary: "tushare", hms: "09:25:40", tushare: { ok: true, got: 6110, expected: 5927 }, hasFuyao: true }).use).toBe("wait");
    expect(officialAuctionChoice({ primary: "tushare", hms: TUSHARE_OFFICIAL_POLL_START, tushare: { ok: true, got: 6110, expected: 5927 }, hasFuyao: true }).use).toBe("tushare");
    expect(officialAuctionChoice({ primary: "tushare", hms: TUSHARE_OFFICIAL_DEADLINE, tushare: { ok: true, got: 100, expected: 5927 }, hasFuyao: true }).use).toBe("fuyao");
    expect(officialAuctionChoice({ primary: "fuyao", hms: "09:26:10", tushare: { ok: true, got: 6110, expected: 5927 }, hasFuyao: true }).use).toBe("fuyao");
  });

  it("still lists captureFinal at 09:25:05 so the job can wait for Tushare", () => {
    expect(dueJobs("09:25:05", true).map((job) => job.id)).toContain("captureFinal");
  });

  it("keeps a 09:26:30 auto run official", () => {
    expect(isOfficialRun({ trigger: "auto", late: false, hms: "09:26:30", strategyId: "b0", activeStrategy: "b0" })).toBe(true);
  });

  it("lets official capture and prefetch run with only Tushare", () => {
    expect(jobProviderNeed("captureFinal")).toBe("tushare-or-fuyao");
    expect(jobProviderNeed("prefetch")).toBe("tushare-or-fuyao");
    expect(jobProviderNeed("calendarSync")).toBe("tushare-or-fuyao");
    expect(jobProviderNeed("captureLive")).toBe("fuyao");
    expect(jobProviderNeed("captureOpen")).toBeNull();
    const users: Array<[number, Set<string>]> = [[1, new Set(["tushare"])], [2, new Set(["fuyao"])]];
    expect(pickJobOwner(users, "tushare-or-fuyao")).toBe(1);
    expect(pickJobOwner([[2, new Set(["fuyao"])]], "tushare-or-fuyao")).toBe(2);
    expect(pickJobOwner([[1, new Set(["tushare"])]], "fuyao")).toBeUndefined();
  });

  it("stops waiting when Date.now is frozen so unit tests cannot hang", async () => {
    const frozen = 1_000;
    const hms = await waitUntilHms("09:26:00", "09:28:30", { now: () => frozen, sleep: async () => undefined, intervalMs: 1 });
    expect(typeof hms).toBe("string");
  });
});
