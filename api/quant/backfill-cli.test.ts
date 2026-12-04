import { describe, expect, it } from "vitest";
import { backfillFinance, financeBackfillOrder, financeWriteTotals } from "./jobs";

describe("finance backfill command", () => {
  it("prefers codes that have no indicator rows", () => {
    expect(financeBackfillOrder(["600000.SH", "000001.SZ"], new Set(["600000.SH"]), 40)).toEqual(["000001.SZ"]);
  });

  it("counts securities separately from indicator rows", () => {
    expect(financeWriteTotals([8, 12])).toEqual({ stocks: 2, rows: 20 });
    expect(financeWriteTotals([])).toEqual({ stocks: 0, rows: 0 });
  });

  it("pulls a bounded batch when invoked as npm run backfill:finance", async () => {
    if (process.env.BACKFILL_FINANCE !== "1") return;
    const token = process.env.TUSHARE_TOKEN ?? "";
    const userId = Number(process.env.BACKFILL_USER_ID);
    const result = await backfillFinance(userId, token, Number(process.env.BACKFILL_LIMIT ?? 40));
    expect(result.ok).toBe(true);
  });
});
