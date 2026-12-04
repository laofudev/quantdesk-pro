import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { contrastModeForDate, OFFICIAL_C_RANKING_SINCE, overlapCodes, type ContrastDayDTO, type PickDTO } from "@contracts/quant";
import { ContrastView, SIM_LABEL } from "./ContrastView";

describe("home page official ↔ C side by side", () => {
  const pk = (code: string, rank: number, score: number): PickDTO => ({ code, name: `名${code.slice(0, 3)}`, rank, score, weight: 0.125, industry: "x", board: "SH_MAIN", gap: 0.02, amount: 3e7, turnover: 0.01, volRatio: 2, tradable: true, blockReason: null, explain: { components: [], rules: [], notes: [] } });
  const dT = [pk("600001.SH", 1, 80), pk("600002.SH", 2, 70), pk("600003.SH", 3, 60)];
  const cT = [pk("600003.SH", 1, 33), pk("600009.SH", 2, 30)];
  const mkDay = (date: string): ContrastDayDTO => ({
    date, simulationOnly: true, overlap: overlapCodes(dT, cT),
    d: { runId: "d", date, asOf: 0, startedAt: 0, official: true, late: false, status: "done", strategyId: "b0", version: "1.4.0", configHash: "h", exposure: 1, targets: dT, vetoed: [], funnel: [], stages: [], degrade: [] },
    c: { runId: "c", asOf: 0, version: "1.4.0", configHash: "h", targets: cT, degrade: [], source: "测试快照" },
  });

  it("splits history vs consistency at OFFICIAL_C_RANKING_SINCE", () => {
    expect(OFFICIAL_C_RANKING_SINCE).toBe("2026-12-04");
    expect(contrastModeForDate("2026-12-03")).toBe("history");
    expect(contrastModeForDate("2026-12-04")).toBe("consistency");
  });

  it("overlapCodes returns the codes in both lists", () => expect(overlapCodes(dT, cT)).toEqual(["600003.SH"]));

  it("history day labels the left column as旧 D, not today's C ledger", () => {
    const html = renderToStaticMarkup(createElement(ContrastView, { day: mkDay("2026-12-03") }));
    expect(html).toContain('data-contrast-mode="history"');
    expect(html).toContain("钉死前历史对照");
    expect(html).toContain("旧 D · 九档权重正式");
    expect(html).toContain('data-testid="ledger-badge-D">历史正式（旧 D）');
    expect(html).toContain('data-testid="sim-badge-C">' + SIM_LABEL);
    expect(html).not.toContain("正式 · C 钉死");
    expect(html).toContain("重合 1 / 旧D 3 / C 2");
    expect(html).not.toMatch(/<button/);
  });

  it("post-pin day labels the left column as C-pinned official ledger", () => {
    const html = renderToStaticMarkup(createElement(ContrastView, { day: mkDay("2026-12-04") }));
    expect(html).toContain('data-contrast-mode="consistency"');
    expect(html).toContain("钉死后一致性校验");
    expect(html).toContain("正式账本 · C 排序");
    expect(html).toContain('data-testid="ledger-badge-D">正式 · C 钉死');
    expect(html).toContain("09:41 C 重算对照");
    expect(html).not.toContain("旧 D · 九档权重正式");
    expect(html).toContain("重合 1 / 正式 3 / 对照 2");
  });

  it("shows an explicit empty state for a day with no C record", () => {
    const html = renderToStaticMarkup(createElement(ContrastView, { day: { ...mkDay("2026-12-03"), c: null, overlap: [] } }));
    expect(html).toContain("这一天没有 C 的记录");
    expect(html).toContain('data-testid="sim-badge-C"');
  });

  it("open-source morning C↔D uses dContrast and labels both columns as simulation", () => {
    const day: ContrastDayDTO = {
      ...mkDay("2026-12-04"),
      dContrast: { runId: "dpath", asOf: 0, version: "1.4.0", configHash: "h", targets: dT, degrade: [], source: "测试快照" },
      overlap: overlapCodes(cT, dT),
    };
    const html = renderToStaticMarkup(createElement(ContrastView, { day }));
    expect(html).toContain('data-contrast-mode="cd"');
    expect(html).toContain("公式合成排序");
    expect(html).toContain("九档权重排序");
    expect(html).toContain('data-testid="sim-badge-C"');
    expect(html).toContain('data-testid="sim-badge-D"');
  });
});
