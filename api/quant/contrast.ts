import { and, eq } from "drizzle-orm";
import { auctionCaptures, auctionSnapshots, contrastPicks, contrastRuns, sectorLists } from "@db/schema";
import { C_RANKING_PINS, type RunDTO, type StrategyConfig } from "@contracts/quant";
import { getDb } from "../queries/connection";
import { loadOfficialRegime, type AlphaXRegime } from "./alphax-regime";
import { resolvePreferredFinalCapture } from "./auction-tushare";
import { officialWindowVerdict } from "./auction-window";
import { remapStoredAuction } from "./fuyao";
import { effectiveConfig } from "./services";
import { createStore, pitGuard, type DataStore, type StoreAuction } from "./store";
import { decide, configHash } from "./strategy";
import { shHMS } from "./time";

/**
 * C path (formula-composite contrast, simulation only).
 *
 * Hard rules, enforced by contrast.test.ts:
 *  - Writes only `contrast_runs`, `contrast_picks`, `sector_lists`. Never `runs`, `picks`, `settlements`.
 *  - decide() is called with official=false, so no officialKey and no open confirmation.
 *  - Never places an order and never touches the ledger.
 */
export const CONTRAST_EARLIEST = "09:41:00";
export const CONTRAST_PATH = "C" as const;

/** C = the saved B0 settings, with the 12-02 formula ranking and the research switches pinned (same pins as official 09:26). */
export function contrastConfig(saved: StrategyConfig): StrategyConfig {
  return { ...saved, ...C_RANKING_PINS };
}

export interface ContrastTape { capturedAt: number; rows: StoreAuction[]; got: number; expected: number; src: string; label: string }

export interface ContrastWriter {
  hasRun(userId: number, date: string): Promise<boolean>;
  saveRun(run: { runId: string; userId: number; date: string; asOf: number; startedAt: number; status: string; version: string; configHash: string; diagnostics: string }, picks: { rank: number; code: string; score: number; weight: number; explain: string }[]): Promise<void>;
  saveSectorList(row: { date: string; source: "ok" | "unavailable"; keywords: string[] | null; fetchedAt: number }): Promise<void>;
}

export interface ContrastDeps {
  now(): number;
  isTradingDay(date: string): Promise<boolean>;
  loadTape(date: string): Promise<ContrastTape | null>;
  baseStore(): DataStore;
  config(userId: number): Promise<StrategyConfig>;
  regime(date: string): Promise<AlphaXRegime | null>;
  writer: ContrastWriter;
}

export type ContrastResult = { status: "ok" | "skipped" | "failed"; reason?: string; runId?: string; picks: string[] };

export async function recordSectorList(date: string, deps: Pick<ContrastDeps, "now" | "regime" | "writer">): Promise<{ source: "ok" | "unavailable"; count: number }> {
  const regime = await deps.regime(date).catch(() => null);
  const keywords = regime?.miaKeywords0925 ?? null;
  const source = keywords ? "ok" : "unavailable";
  await deps.writer.saveSectorList({ date, source, keywords, fetchedAt: deps.now() });
  return { source, count: keywords?.length ?? 0 };
}

export async function runContrastC(userId: number, date: string, deps: ContrastDeps): Promise<ContrastResult> {
  const now = deps.now();
  if (!(await deps.isTradingDay(date))) return { status: "skipped", reason: "not-trading-day", picks: [] };
  if (shHMS(now) < CONTRAST_EARLIEST) return { status: "skipped", reason: "before-09:41", picks: [] };
  if (await deps.writer.hasRun(userId, date)) return { status: "skipped", reason: "already-ran", picks: [] };
  // The sector list is recorded first, independent of whether the C run itself can happen.
  try { await recordSectorList(date, deps); } catch { /* recording must never block the contrast run */ }
  const tape = await deps.loadTape(date);
  if (!tape || !tape.rows.length) return { status: "skipped", reason: "no-official-window-tape", picks: [] };
  const config = contrastConfig(await deps.config(userId));
  const base = deps.baseStore();
  const overlay: DataStore = { ...base, auction: async () => tape.rows.map((r) => ({ ...r })), latestCapture: async () => tape.capturedAt };
  const decision: RunDTO = await decide(pitGuard(overlay, tape.capturedAt, date), date, tape.capturedAt, "b0", config, false, false);
  const diagnostics = JSON.stringify({
    stages: decision.stages, funnel: decision.funnel, vetoed: decision.vetoed, degrade: decision.degrade, b0Diag: decision.b0Diag ?? null,
    snapshot: { capturedAt: tape.capturedAt, got: tape.got, expected: tape.expected, source: tape.src, sourceLabel: tape.label },
    contrast: true, simulationOnly: true,
  });
  await deps.writer.saveRun(
    { runId: decision.runId, userId, date, asOf: tape.capturedAt, startedAt: now, status: "done", version: decision.version, configHash: configHash(config), diagnostics },
    decision.targets.map((p) => ({ rank: p.rank, code: p.code, score: p.score, weight: p.weight, explain: JSON.stringify(p.explain) })),
  );
  return { status: "ok", runId: decision.runId, picks: decision.targets.map((p) => p.code) };
}

export const dbContrastWriter: ContrastWriter = {
  async hasRun(userId, date) {
    const [row] = await getDb().select({ runId: contrastRuns.runId }).from(contrastRuns).where(and(eq(contrastRuns.userId, userId), eq(contrastRuns.date, date), eq(contrastRuns.path, CONTRAST_PATH))).limit(1);
    return !!row;
  },
  async saveRun(run, pickRows) {
    const db = getDb();
    await db.transaction(async (tx) => {
      await tx.insert(contrastRuns).values({ runId: run.runId, userId: run.userId, date: run.date, path: CONTRAST_PATH, asOf: run.asOf, startedAt: run.startedAt, status: run.status, strategyVersion: run.version, configHash: run.configHash, diagnostics: run.diagnostics });
      if (pickRows.length) await tx.insert(contrastPicks).values(pickRows.map((p) => ({ runId: run.runId, ...p })));
    });
  },
  async saveSectorList(row) {
    const values = { date: row.date, source: row.source, keywords: JSON.stringify(row.keywords ?? []), fetchedAt: row.fetchedAt };
    // A good record is never overwritten by a later "unavailable" one.
    const [existing] = await getDb().select({ source: sectorLists.source }).from(sectorLists).where(eq(sectorLists.date, row.date)).limit(1);
    if (existing?.source === "ok" && row.source !== "ok") return;
    await getDb().insert(sectorLists).values(values).onDuplicateKeyUpdate({ set: { source: values.source, keywords: values.keywords, fetchedAt: values.fetchedAt } });
  },
};

/** Same official-window final tape the shadow run uses. Read-only: no vendor call. */
export async function loadContrastTape(date: string): Promise<ContrastTape | null> {
  const db = getDb();
  const tape = await resolvePreferredFinalCapture(date, { asOf: Date.now(), allowLate: false });
  if (!tape) return null;
  const stored = await db.select().from(auctionSnapshots).where(and(eq(auctionSnapshots.date, date), eq(auctionSnapshots.stage, "final"), eq(auctionSnapshots.capturedAt, tape.capturedAt)));
  const [header] = await db.select().from(auctionCaptures).where(and(eq(auctionCaptures.date, date), eq(auctionCaptures.stage, "final"), eq(auctionCaptures.capturedAt, tape.capturedAt))).limit(1);
  const verdict = officialWindowVerdict({ capturedAt: tape.capturedAt, late: false, ms: header?.ms ?? 0 }, shHMS);
  if (!verdict.eligible) return null;
  return { capturedAt: tape.capturedAt, rows: stored.map(remapStoredAuction), got: tape.got, expected: tape.expected, src: tape.src, label: tape.src === "tushare" ? "Tushare 竞价快照" : "扶摇官方窗口快照" };
}

export function liveContrastDeps(): ContrastDeps {
  return {
    now: () => Date.now(),
    isTradingDay: (d) => createStore().isTradingDay(d),
    loadTape: loadContrastTape,
    baseStore: createStore,
    config: (userId) => effectiveConfig(userId, "b0"),
    regime: loadOfficialRegime,
    writer: dbContrastWriter,
  };
}
