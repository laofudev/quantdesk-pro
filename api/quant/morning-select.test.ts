import { describe, expect, it } from "vitest";
import {
  isOfficialPlaceholder,
  isQuoteTimeContaminated,
  LEDGER_PLACEHOLDER_KIND,
  officialLedgerMeta,
  pickHomeSelectRun,
  planAutoOfficialWrite,
  resolveOfficialKeyCollision,
  shouldWriteTerminalOfficialLedger,
  snapshotReadyForSelect,
} from "./morning-select";
import { isOfficialRun } from "./official";
import { canAutoPromoteToOfficial, canPromoteToOfficial } from "./promote-gate";

describe("snapshot readiness for one-click select", () => {
  it("disables the button when no eligible official-window tape", () => {
    const r = snapshotReadyForSelect({ eligible: false, got: 0, expected: 5900 });
    expect(r.ready).toBe(false);
    expect(r.reason).toMatch(/尚未入库|快照/);
  });

  it("enables when an eligible stored snapshot exists (even after 09:30 wall clock)", () => {
    const r = snapshotReadyForSelect({ eligible: true, got: 5583, expected: 5927, reason: "official-window" });
    expect(r.ready).toBe(true);
    expect(r.coverage).toBeCloseTo(5583 / 5927, 5);
  });

  it("stays disabled when the stored tape is contaminated", () => {
    expect(snapshotReadyForSelect({ eligible: true, got: 5000, expected: 5900, contaminated: true }).ready).toBe(false);
  });
});

describe("auto official is not blocked by shadow/manual", () => {
  it("writes when only a non-official run exists (caller passes null official)", () => {
    expect(planAutoOfficialWrite({
      existingOfficial: null,
      duplicate: false,
      previousGot: null,
      got: 5500,
      hms: "09:26:10",
      late: false,
      shouldRegenerate: () => false,
    }).action).toBe("write");
  });

  it("defensively writes if a shadow row is passed by mistake", () => {
    expect(planAutoOfficialWrite({
      existingOfficial: { runId: "s1", official: false, asOf: 1 },
      duplicate: false,
      previousGot: 100,
      got: 5500,
      hms: "09:26:10",
      late: false,
      shouldRegenerate: () => true,
    }).action).toBe("write");
  });

  it("skips duplicate official; regenerates thicker official", () => {
    expect(planAutoOfficialWrite({
      existingOfficial: { runId: "o1", official: true, asOf: 1, status: "done" },
      duplicate: true,
      previousGot: 4000,
      got: 5500,
      hms: "09:26:10",
      late: false,
      shouldRegenerate: () => true,
    }).action).toBe("skip");

    const regen = planAutoOfficialWrite({
      existingOfficial: { runId: "o1", official: true, asOf: 1, status: "done" },
      duplicate: false,
      previousGot: 4000,
      got: 5500,
      hms: "09:26:10",
      late: false,
      shouldRegenerate: () => true,
    });
    expect(regen.action).toBe("regen");
    expect(regen.demoteRunId).toBe("o1");
  });

  it("regens a hold/placeholder official even when tape is duplicate or previousGot is null", () => {
    expect(isOfficialPlaceholder({ status: "held", kind: LEDGER_PLACEHOLDER_KIND })).toBe(true);
    const fromHold = planAutoOfficialWrite({
      existingOfficial: { runId: "hold1", official: true, asOf: 1, status: "held", kind: LEDGER_PLACEHOLDER_KIND },
      duplicate: true,
      previousGot: null,
      got: 5500,
      hms: "09:27:10",
      late: false,
      shouldRegenerate: () => false,
    });
    expect(fromHold.action).toBe("regen");
    expect(fromHold.demoteRunId).toBe("hold1");

    const fromNoTape = planAutoOfficialWrite({
      existingOfficial: { runId: "nt1", official: true, asOf: 1, status: "no_tape" },
      duplicate: false,
      previousGot: null,
      got: 100,
      hms: "09:26:40",
      late: false,
      shouldRegenerate: () => false,
    });
    expect(fromNoTape).toEqual({ action: "regen", demoteRunId: "nt1" });
  });

  it("writes a terminal official ledger only after the window when no real official exists", () => {
    expect(shouldWriteTerminalOfficialLedger({ late: true, trigger: "auto", stage: "final", hasRealOfficial: false })).toBe(true);
    expect(shouldWriteTerminalOfficialLedger({ late: false, trigger: "auto", stage: "final", hasRealOfficial: false })).toBe(false);
    expect(shouldWriteTerminalOfficialLedger({ late: true, trigger: "auto", stage: "final", hasRealOfficial: true })).toBe(false);
    expect(shouldWriteTerminalOfficialLedger({ late: true, trigger: "manual", stage: "final", hasRealOfficial: false })).toBe(false);
  });
});

describe("manual never writes official", () => {
  it("isOfficialRun rejects manual trigger even inside the window", () => {
    expect(isOfficialRun({ trigger: "manual", late: false, hms: "09:26:00", strategyId: "b0", activeStrategy: "b0" })).toBe(false);
    expect(isOfficialRun({ trigger: "auto", late: false, hms: "09:26:00", strategyId: "b0", activeStrategy: "b0" })).toBe(true);
  });
});

describe("official ledger empty-pick reason", () => {
  it("records ran-with-zero-picks distinctly from missing run", () => {
    const meta = officialLedgerMeta({
      pickCount: 0,
      coverage: 0.95,
      got: 5600,
      expected: 5900,
      strategyVersion: "1.4.0",
      funnelTail: "风控",
    });
    expect(meta.emptyPicks).toBe(true);
    expect(meta.reason).toMatch(/无候选|无入选/);
    expect(meta.strategyVersion).toBe("1.4.0");
    expect(meta.runStatus).toBe("done");
  });

  it("records held days with an explicit reason so hold ≠ not-run", () => {
    const meta = officialLedgerMeta({
      pickCount: 0,
      coverage: 0.9,
      got: 5000,
      expected: 5900,
      strategyVersion: "1.4.0",
      runStatus: "held",
      degradeDetail: "正式决策 hold：等待 Tushare",
    });
    expect(meta.runStatus).toBe("held");
    expect(meta.reason).toMatch(/hold/);
  });
});

describe("quote contamination readiness gate", () => {
  it("matches shadowRun thresholds so a contaminated tape does not look ready", () => {
    expect(isQuoteTimeContaminated({ rowCount: 100, lateQuoteCount: 40, src: "fuyao" })).toBe(true);
    expect(isQuoteTimeContaminated({ rowCount: 100, lateQuoteCount: 40, src: "tushare" })).toBe(false);
    expect(snapshotReadyForSelect({ eligible: true, got: 5000, expected: 5900, contaminated: true }).ready).toBe(false);
  });
});

describe("waiting hold reclaim allows later official pipeline", () => {
  it("canReclaimJobLog retries waiting after 45s but never retries ok/partial", async () => {
    const { canReclaimJobLog } = await import("./jobs");
    const now = 1_000_000;
    expect(canReclaimJobLog({ status: "ok", startedAt: now - 60_000, finishedAt: now - 50_000, now, staleMs: 5 * 60_000 })).toBe(false);
    expect(canReclaimJobLog({ status: "partial", startedAt: now - 60_000, finishedAt: now - 50_000, now, staleMs: 5 * 60_000 })).toBe(false);
    expect(canReclaimJobLog({ status: "waiting", startedAt: now - 30_000, finishedAt: now - 20_000, now, staleMs: 5 * 60_000 })).toBe(false);
    expect(canReclaimJobLog({ status: "waiting", startedAt: now - 120_000, finishedAt: now - 60_000, now, staleMs: 5 * 60_000 })).toBe(true);
  });
});

describe("home select area prefers picks over empty ledger placeholders", () => {
  const placeholder = {
    runId: "ph1",
    official: true,
    kind: LEDGER_PLACEHOLDER_KIND,
    status: "held",
    targets: [] as unknown[],
  };
  const provisional = {
    runId: "prov1",
    official: false,
    kind: LEDGER_PLACEHOLDER_KIND,
    status: "held",
    targets: [] as unknown[],
  };
  const manual = {
    runId: "man1",
    official: false,
    kind: "pipeline",
    status: "done",
    targets: [{ code: "600000.SH" }],
  };
  const realEmpty = {
    runId: "real0",
    official: true,
    kind: "pipeline",
    status: "done",
    targets: [] as unknown[],
  };
  const realPicks = {
    runId: "real1",
    official: true,
    kind: "pipeline",
    status: "done",
    targets: [{ code: "000001.SZ" }],
  };

  it("keeps manual picks in the main area when official is an empty placeholder", () => {
    const picked = pickHomeSelectRun({
      view: "official",
      focused: null,
      official: placeholder,
      shadows: [provisional, manual],
    });
    expect(picked.current?.runId).toBe("man1");
    expect(picked.showingManualInMain).toBe(true);
    expect(picked.ledgerRun?.runId).toBe("ph1");
  });

  it("still prefers a real official pipeline (even with zero picks after risk filters)", () => {
    expect(pickHomeSelectRun({
      view: "official",
      focused: null,
      official: realEmpty,
      shadows: [manual],
    }).current?.runId).toBe("real0");
    expect(pickHomeSelectRun({
      view: "official",
      focused: null,
      official: realPicks,
      shadows: [manual],
    }).current?.runId).toBe("real1");
  });

  it("focusRunId still wins after one-click", () => {
    expect(pickHomeSelectRun({
      view: "official",
      focused: manual,
      official: placeholder,
      shadows: [provisional, manual],
    }).current?.runId).toBe("man1");
  });
});

describe("uq_official collision with placeholder", () => {
  it("demotes placeholders and keeps finished official rows", () => {
    expect(resolveOfficialKeyCollision({ runId: "ph", status: "held", kind: LEDGER_PLACEHOLDER_KIND })).toBe("demote_and_retry");
    expect(resolveOfficialKeyCollision({ runId: "done", status: "done", kind: "pipeline" })).toBe("keep_existing");
    expect(resolveOfficialKeyCollision(null)).toBe("none");
  });
});

describe("post-window terminal ledger seal gate", () => {
  it("only seals when late auto final and no real official yet", () => {
    expect(shouldWriteTerminalOfficialLedger({ late: true, trigger: "auto", stage: "final", hasRealOfficial: false })).toBe(true);
    // ok/partial captureFinal will not re-enter late branch; seal must run from captureOpen/contrastC instead.
    expect(shouldWriteTerminalOfficialLedger({ late: false, trigger: "auto", stage: "final", hasRealOfficial: false })).toBe(false);
  });
});

describe("promotion state machine", () => {
  it("closes auto official promotion", () => {
    expect(canAutoPromoteToOfficial().ok).toBe(false);
  });

  it("does not hard-block Q1 by family name; promotion_pending Q1 may be human-approved", () => {
    expect(canPromoteToOfficial({ strategyId: "q1", status: "promotion_pending" })).toEqual({ ok: true });
    expect(canPromoteToOfficial({ strategyId: "b0", status: "promotion_pending" })).toEqual({ ok: true });
    expect(canPromoteToOfficial({ strategyId: "q1", status: "rejected" }).ok).toBe(false);
  });
});
