/**
 * Open-source morning C/D select.
 *
 * One button → same stored official-window 09:25 tape → C pins + D pins.
 * Writes only contrast_runs / contrast_picks (paths C and D). Never official ledger.
 * Does not change C_RANKING_PINS or the formal 09:26 ranking path.
 */
import { and, eq, inArray } from "drizzle-orm";
import {
  C_RANKING_PINS,
  D_RANKING_PINS,
  overlapCodes,
  type ContrastSideDTO,
  type PickDTO,
  type StrategyConfig,
} from "@contracts/quant";
import { contrastPicks, contrastRuns } from "@db/schema";
import { getDb } from "../queries/connection";
import { loadContrastTape, type ContrastTape } from "./contrast";
import { effectiveConfig, officialSnapshotReadiness } from "./services";
import { createStore, pitGuard, type DataStore } from "./store";
import { configHash, decide } from "./strategy";

export const OPEN_CD_PATHS = ["C", "D"] as const;
export type OpenCdPath = (typeof OPEN_CD_PATHS)[number];

export function openCdConfig(path: OpenCdPath, saved: StrategyConfig): StrategyConfig {
  return { ...saved, ...(path === "C" ? C_RANKING_PINS : D_RANKING_PINS) };
}

function sideFromDecision(
  decision: Awaited<ReturnType<typeof decide>>,
  tape: ContrastTape,
): ContrastSideDTO {
  return {
    runId: decision.runId,
    asOf: tape.capturedAt,
    version: decision.version,
    configHash: decision.configHash,
    targets: decision.targets,
    degrade: decision.degrade,
    source: tape.label,
  };
}

async function savePath(
  userId: number,
  date: string,
  path: OpenCdPath,
  config: StrategyConfig,
  tape: ContrastTape,
  base: DataStore,
  now: number,
): Promise<ContrastSideDTO> {
  const overlay: DataStore = {
    ...base,
    auction: async () => tape.rows.map((r) => ({ ...r })),
    latestCapture: async () => tape.capturedAt,
  };
  const decision = await decide(pitGuard(overlay, tape.capturedAt, date), date, tape.capturedAt, "b0", config, false, false);
  const db = getDb();
  const [existing] = await db
    .select({ runId: contrastRuns.runId })
    .from(contrastRuns)
    .where(and(eq(contrastRuns.userId, userId), eq(contrastRuns.date, date), eq(contrastRuns.path, path)))
    .limit(1);
  const diagnostics = JSON.stringify({
    stages: decision.stages,
    funnel: decision.funnel,
    vetoed: decision.vetoed,
    degrade: decision.degrade,
    b0Diag: decision.b0Diag ?? null,
    snapshot: { capturedAt: tape.capturedAt, got: tape.got, expected: tape.expected, source: tape.src, sourceLabel: tape.label },
    contrast: true,
    simulationOnly: true,
    path,
    openSourceMorning: true,
  });
  await db.transaction(async (tx) => {
    if (existing) {
      await tx.delete(contrastPicks).where(eq(contrastPicks.runId, existing.runId));
      await tx.delete(contrastRuns).where(eq(contrastRuns.runId, existing.runId));
    }
    await tx.insert(contrastRuns).values({
      runId: decision.runId,
      userId,
      date,
      path,
      asOf: tape.capturedAt,
      startedAt: now,
      status: "done",
      strategyVersion: decision.version,
      configHash: configHash(config),
      diagnostics,
    });
    if (decision.targets.length) {
      await tx.insert(contrastPicks).values(
        decision.targets.map((p) => ({
          runId: decision.runId,
          rank: p.rank,
          code: p.code,
          score: p.score,
          weight: p.weight,
          explain: JSON.stringify(p.explain),
        })),
      );
    }
  });
  return sideFromDecision(decision, tape);
}

export type OpenCdSelectResult = {
  date: string;
  asOf: number;
  source: string;
  sourceLabel: string;
  got: number;
  expected: number;
  c: ContrastSideDTO;
  d: ContrastSideDTO;
  overlap: string[];
  official: false;
  fromStoredSnapshot: true;
  picks: Array<PickDTO>;
  contaminated: false;
  runId: string;
};

/** Morning CTA for the open-source edition: compute C and D from the stored 09:25 tape. */
export async function runOpenCdSelect(userId: number, date: string): Promise<OpenCdSelectResult> {
  const ready = await officialSnapshotReadiness(date);
  if (!ready.ready) {
    throw new Error(ready.reason);
  }
  const tape = await loadContrastTape(date);
  if (!tape || !tape.rows.length) {
    throw new Error("今日官方窗口 09:25 竞价快照尚未入库，无法开始筛选");
  }
  const saved = await effectiveConfig(userId, "b0");
  const base = createStore();
  const now = Date.now();
  const c = await savePath(userId, date, "C", openCdConfig("C", saved), tape, base, now);
  const d = await savePath(userId, date, "D", openCdConfig("D", saved), tape, base, now);
  return {
    date,
    asOf: tape.capturedAt,
    source: tape.src,
    sourceLabel: tape.label,
    got: tape.got,
    expected: tape.expected,
    c,
    d,
    overlap: overlapCodes(c.targets, d.targets),
    official: false,
    fromStoredSnapshot: true,
    picks: c.targets,
    contaminated: false,
    runId: c.runId,
  };
}

/** Clear helper used by tests: drop contrast rows for a day. */
export async function clearOpenCdContrast(userId: number, date: string): Promise<void> {
  const db = getDb();
  const rows = await db
    .select({ runId: contrastRuns.runId })
    .from(contrastRuns)
    .where(and(eq(contrastRuns.userId, userId), eq(contrastRuns.date, date), inArray(contrastRuns.path, [...OPEN_CD_PATHS])));
  if (!rows.length) return;
  const ids = rows.map((r) => r.runId);
  await db.delete(contrastPicks).where(inArray(contrastPicks.runId, ids));
  await db.delete(contrastRuns).where(inArray(contrastRuns.runId, ids));
}
