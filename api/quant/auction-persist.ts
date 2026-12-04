import { and, eq, sql } from "drizzle-orm";
import { auctionCaptures, auctionSnapshots } from "@db/schema";
import { createConnection } from "mysql2/promise";
import { env } from "../lib/env";
import { getDb } from "../queries/connection";

/** Append-only: never change columns of a snapshot that already exists. */
export function snapshotNoopUpdate() {
  return { date: sql`${auctionSnapshots.date}` };
}

export async function allocateCaptureTime(date: string, stage: "live" | "final", capturedAt: number): Promise<number> {
  const db = getDb();
  let next = capturedAt;
  for (let i = 0; i < 25; i++) {
    const [row] = await db.select({ capturedAt: auctionCaptures.capturedAt }).from(auctionCaptures).where(and(eq(auctionCaptures.date, date), eq(auctionCaptures.stage, stage), eq(auctionCaptures.capturedAt, next))).limit(1);
    if (!row) return next;
    next += 1;
  }
  return next;
}

export async function insertAuctionSnapshotsAppendOnly(values: (typeof auctionSnapshots.$inferInsert)[]): Promise<{ written: number }> {
  if (!values.length) return { written: 0 };
  const db = getDb();
  let written = 0;
  for (let i = 0; i < values.length; i += 500) {
    const chunk = values.slice(i, i + 500);
    await db.insert(auctionSnapshots).values(chunk).onDuplicateKeyUpdate({ set: snapshotNoopUpdate() });
    written += chunk.length;
  }
  return { written };
}

export async function withNamedLock<T>(name: string, timeoutSec: number, fn: () => Promise<T>): Promise<T> {
  const lockName = name.slice(0, 64);
  // Hold one connection for the lock lifetime. GET_LOCK is per-session; a pooled query would release the connection (and the lock) too early.
  const conn = await createConnection(env.databaseUrl);
  try {
    const [rows] = await conn.query("SELECT GET_LOCK(?, ?) AS taken", [lockName, timeoutSec]);
    const taken = Array.isArray(rows) ? Number((rows[0] as { taken: number | null }).taken) : 0;
    if (taken !== 1) throw new Error("影子重跑正在进行，请稍后再试");
    return await fn();
  } finally {
    try { await conn.query("SELECT RELEASE_LOCK(?)", [lockName]); } catch { /* ignore */ }
    await conn.end().catch(() => undefined);
  }
}

/** MySQL signed INT upper bound used by auction_captures.ms. */
export const MYSQL_SIGNED_INT_MAX = 2_147_483_647;

/** Elapsed fetch/write time for a capture header. Never pass a historical snapshot timestamp as startedAt. */
export function captureElapsedMs(startedAt: number | undefined, endedAt = Date.now()): number {
  if (startedAt == null || !Number.isFinite(startedAt) || !Number.isFinite(endedAt)) return 0;
  const ms = Math.round(endedAt - startedAt);
  if (!Number.isFinite(ms) || ms < 0) return 0;
  return Math.min(ms, MYSQL_SIGNED_INT_MAX);
}
