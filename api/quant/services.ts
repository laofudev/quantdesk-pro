import { and, desc, eq, sql } from "drizzle-orm";
import { alerts, auctionCaptures, auctionSnapshots, configHistory, events, jobLogs, nameHistory, picks, researchSettings, runs, securities, tradingDays } from "@db/schema";
import { DEFAULT_CONFIGS, strategyConfigSchema, type StrategyConfig, type StrategyId } from "@contracts/quant";
import { getDb } from "../queries/connection";
import { readCredential } from "./credentials";
import { auctionSemanticHash, auctionWindow, detectGapContamination, extractQuoteAt, isAmountSparse, officialWindowVerdict, sameFootprintAsLateCapture, selectOfficialWindowCapture, SHADOW_DEDUPE_MS, SHADOW_SELECTOR_VERSION, shouldStartPipelineAfterCapture } from "./auction-window";
import { isOfficialPlaceholder, isQuoteTimeContaminated, LEDGER_PLACEHOLDER_KIND, officialLedgerMeta, planAutoOfficialWrite, resolveOfficialKeyCollision, shouldWriteTerminalOfficialLedger, snapshotReadyForSelect } from "./morning-select";
import { batchChunks, chunkCodes, fuyaoContext, getAuctionSnapshot, getTickerUniverse, getTradingDays, hasAuctionTrade, remapStoredAuction, type AuctionRow } from "./fuyao";
export { remapStoredAuction } from "./fuyao";
import { nextIndustry, resolveIndustry } from "./industry";
import { isOfficialRun } from "./official";
import { createStore, pitGuard, type DataStore, type StoreAuction } from "./store";
import { resolvePositionMode } from "./breaker";
import { configHash, decide } from "./strategy";
import { shDate, shHMS, shAt } from "./time";
import { allocateCaptureTime, insertAuctionSnapshotsAppendOnly, withNamedLock } from "./auction-persist";
import { canPullLiveStkAuction, canUseStkAuctionForOfficial, collectOfficialTushareTape, describeTushareTape, fetchTushareOpeningAuction, fillMissingAuctionRows, resolvePreferredFinalCapture, tushareRowsToStore, writeTushareAuctionSnapshot } from "./auction-tushare";
import { describeAuctionSource, eligibleBookSize, officialAuctionChoice, officialTapeDecision, parseAuctionPrimary, tushareAuctionIsComplete, TUSHARE_OFFICIAL_POLL_START, type AuctionPrimary } from "./data-source";
import { randomUUID } from "node:crypto";

export async function effectiveConfig(userId: number, strategyId: StrategyId): Promise<StrategyConfig> {
  const [row] = await getDb().select().from(configHistory).where(and(eq(configHistory.userId, userId), eq(configHistory.strategyId, strategyId))).orderBy(desc(configHistory.at)).limit(1);
  const parsed = row ? strategyConfigSchema.parse(JSON.parse(row.json)) : DEFAULT_CONFIGS[strategyId];
  if (strategyId === "b0" && !parsed.positionMode) return { ...parsed, positionMode: resolvePositionMode({}, process.env.B0_POSITION_MODE) };
  return parsed;
}
export async function updateConfig(userId: number, strategyId: StrategyId, patch: Record<string, unknown>, note: string) {
  const current = await effectiveConfig(userId, strategyId); const [a, b, c] = current.version.split(".").map(Number);
  const merged: Record<string, unknown> = { ...current, ...patch, id: strategyId, version: `${a}.${b}.${(c ?? 0) + 1}` };
  if (patch.cost && typeof patch.cost === "object") merged.cost = { ...current.cost, ...(patch.cost as object) };
  const next = strategyConfigSchema.parse(merged);
  await getDb().insert(configHistory).values({ userId, strategyId, version: next.version, hash: configHash(next), note, json: JSON.stringify(next), at: Date.now() });
  return next;
}
export async function replaceConfig(userId: number, strategyId: StrategyId, config: StrategyConfig, note: string) {
  return updateConfig(userId, strategyId, { ...config, id: strategyId }, note);
}
export async function activeStrategy(userId: number): Promise<StrategyId> {
  const [row] = await getDb().select({ activeStrategy: researchSettings.activeStrategy }).from(researchSettings).where(eq(researchSettings.userId, userId)).limit(1);
  return row?.activeStrategy ?? "b0";
}
export async function logJob(job: string, date: string, slot: string, startedAt: number, status: string, detail: string, userId?: number) {
  await getDb().insert(jobLogs).values({ job, date, slot, startedAt, finishedAt: Date.now(), status, detail: detail.slice(0, 4000) }).onDuplicateKeyUpdate({ set: { finishedAt: Date.now(), status, detail: detail.slice(0, 4000) } });
  if (status === "failed" && userId) {
    const dedupKey = `${userId}:${job}:${date}`;
    const [existing] = await getDb().select({ id: alerts.id }).from(alerts).where(and(eq(alerts.userId, userId), eq(alerts.dedupKey, dedupKey))).limit(1);
    if (!existing) await getDb().insert(alerts).values({ userId, at: Date.now(), level: "high", code: job, message: detail.slice(0, 500), dedupKey });
  }
}
export async function syncCalendar(userId: number, slot = "manual"): Promise<{ ok: boolean; count: number; message?: string; source?: "tushare" | "fuyao" }> {
  const started = Date.now(); const date = shDate(started); const background = slot !== "manual";
  const token = await readCredential(userId, background, "tushare");
  if (token) {
    const { syncTushareBasics } = await import("./jobs");
    const r = await syncTushareBasics(userId, token);
    if (!r.ok) { await logJob("calendarSync", date, slot, started, "failed", r.message); return { ok: false, count: 0, message: r.message }; }
    await logJob("calendarSync", date, slot, started, "ok", `Tushare 交易日 ${r.tradingDays} 条，证券 ${r.securities} 条`); return { ok: true, count: r.tradingDays, source: "tushare" as const };
  }
  const key = await readCredential(userId, background, "fuyao"); if (!key) return { ok: false, count: 0, message: "请先配置 Tushare 令牌或扶摇密钥" };
  const r = await getTradingDays(fuyaoContext(key));
  if (!r.ok) { await logJob("calendarSync", date, slot, started, "failed", `${r.fail}:${r.bizCode ?? r.status ?? ""}`); return { ok: false, count: 0, message: r.message ?? r.fail }; }
  if (r.data.length) await getDb().insert(tradingDays).values(r.data.map((date) => ({ date }))).onDuplicateKeyUpdate({ set: { date: sql`${tradingDays.date}` } });
  await logJob("calendarSync", date, slot, started, "ok", `扶摇交易日 ${r.data.length} 条`); return { ok: true, count: r.data.length, source: "fuyao" as const };
}
export async function syncUniverse(userId: number, slot = "manual") {
  const started = Date.now(); const date = shDate(started); const background = slot !== "manual";
  const token = await readCredential(userId, background, "tushare");
  if (token) {
    const { syncTushareBasics } = await import("./jobs");
    const r = await syncTushareBasics(userId, token);
    if (!r.ok) { await logJob("prefetch", date, slot, started, "failed", r.message); throw new Error(r.message); }
    await logJob("prefetch", date, slot, started, "ok", `Tushare 证券 ${r.securities} 条，交易日 ${r.tradingDays} 条`); return { count: r.securities, source: "tushare" as const };
  }
  const key = await readCredential(userId, background, "fuyao"); if (!key) throw new Error("请先配置 Tushare 令牌或扶摇密钥");
  const r = await getTickerUniverse(fuyaoContext(key));
  if (!r.ok) { await logJob("prefetch", date, slot, started, "failed", r.fail); throw new Error(r.message ?? `数据源 ${r.fail}`); }
  const now = Date.now();
  const existing = new Map((await getDb().select({ code: securities.code, industry: securities.industry }).from(securities)).map((row) => [row.code, row.industry]));
  const rows = r.data.map((s) => {
    const resolved = resolveIndustry(s.industryRaw);
    return { code: s.code, name: s.name || s.code, exchange: s.exchange, board: s.board, industry: nextIndustry(existing.get(s.code), resolved), listDate: s.listDate, updatedAt: now };
  });
  for (let i = 0; i < rows.length; i += 500) {
    const chunk = rows.slice(i, i + 500);
    await getDb().insert(securities).values(chunk).onDuplicateKeyUpdate({
      set: {
        name: sql`VALUES(name)`, exchange: sql`VALUES(exchange)`, board: sql`VALUES(board)`,
        industry: sql`IF(VALUES(industry) = '未知', industry, VALUES(industry))`,
        listDate: sql`COALESCE(VALUES(list_date), list_date)`, updatedAt: now,
      },
    });
    await getDb().insert(nameHistory).values(chunk.map((row) => ({ code: row.code, name: row.name, validFrom: date }))).onDuplicateKeyUpdate({ set: { name: sql`VALUES(name)` } });
  }
  await logJob("prefetch", date, slot, started, "ok", `扶摇证券 ${r.data.length} 条`); return { count: r.data.length, source: "fuyao" as const };
}
/** Official B0/Q1 waits for at least this share of universe chunks to answer. */
export const FINAL_MIN_COVERAGE = 0.98;
/** Stop retrying missing chunks here and decide with what we have (marked SNAPSHOT_PARTIAL). */
export const FINAL_RETRY_DEADLINE = "09:28:30";
/** A fuller final snapshot may replace the official run once, but only before this time. */
export const OFFICIAL_REGEN_CUTOFF = "09:29:30";
export function captureBackoffMs(round: number): number { return [3_000, 4_000, 5_000, 6_000, 8_000][round] ?? 10_000; }
/** Replace an official run when the new capture has meaningfully more rows and we are still inside the decision window. */
export function shouldRegenerateOfficial(input: { previousGot: number | null; got: number; hms: string; late: boolean }): boolean {
  if (input.late || input.hms >= OFFICIAL_REGEN_CUTOFF) return false;
  if (input.previousGot === null) return false;
  return input.got > input.previousGot * 1.02;
}
export interface SnapshotMeta { capturedAt: number; got: number; expected: number; coverage: number; missingChunks: number; fill?: { filled: number; filledAmount: number; api: string; capturedAt: number }; source?: "tushare" | "fuyao"; sourceLabel?: string; api?: string; sourceReason?: string }
async function auctionPrimaryOf(userId: number): Promise<AuctionPrimary> {
  const [row] = await getDb().select().from(researchSettings).where(eq(researchSettings.userId, userId)).limit(1);
  return parseAuctionPrimary(row?.auctionPrimary);
}

export async function captureAuction(userId: number, stage: "live" | "final", trigger: "auto" | "manual" = "manual", slot?: string) {
  const started = Date.now(); const date = shDate(started); const store = createStore(); const hms = shHMS(started);
  if (!await store.isTradingDay(date)) throw new Error("交易日历显示今日非交易日，或日历尚未同步");
  if (stage === "final" && hms < "09:25:00") throw new Error("09:25 前禁止采集 final 竞价");
  const key = await readCredential(userId, trigger === "auto", "fuyao");
  const tushareToken = await readCredential(userId, trigger === "auto", "tushare");
  const primary = await auctionPrimaryOf(userId);
  if (stage === "live" && !key) throw new Error(trigger === "auto" ? "未允许后台任务使用扶摇密钥" : "未配置扶摇密钥");
  if (stage === "final" && !key && !(trigger === "auto" && tushareToken)) throw new Error(trigger === "auto" ? "未允许后台任务使用 Tushare 或扶摇密钥" : "未配置扶摇密钥");
  const universe = await store.universe(); if (!universe.length) await syncUniverse(userId);
  const codes = (await store.universe()).map((s) => s.code); const late = hms >= "09:30:00";
  const ctx = key ? fuyaoContext(key) : null; const fetchChunk = (chunk: string[]) => getAuctionSnapshot(ctx!, chunk, stage);
  const chunks = chunkCodes(codes);
  const bookExpected = eligibleBookSize(codes);
  const preferTushareOfficial = stage === "final" && trigger === "auto" && !late && Boolean(tushareToken) && primary === "tushare";
  let tushareComplete = false;
  const tushareWork = preferTushareOfficial
    ? collectOfficialTushareTape({ token: tushareToken!, date, expected: bookExpected || codes.length || 0 }).then((result) => {
      tushareComplete = result.ok && tushareAuctionIsComplete(result.rows.length, bookExpected || result.rows.length);
      return result;
    })
    : null;
  // The final slot is claimed once. Keep that one claim alive: retry only the chunks that failed (rate limit / timeout),
  // or the whole round while the vendor is not ready or not settled, with backoff, until complete or the deadline.
  const maxRounds = key && stage === "final" && trigger === "auto" ? 12 : 1;
  const byCode = new Map<string, AuctionRow>(); let pending = key ? chunks : []; let notReady: string | undefined; let rounds = 0; let rateRounds = 0;
  for (let round = 0; key && round < maxRounds; round++) {
    rounds = round + 1;
    const r = await batchChunks(pending, fetchChunk, 2);
    if (r.stale || r.unsettled) {
      notReady = r.stale ?? r.unsettled;
      if (!byCode.size) pending = chunks;
    } else {
      notReady = undefined;
      for (const row of r.rows) byCode.set(row.code, row);
      pending = r.failedChunks;
      if (pending.length) rateRounds++;
    }
    if (!pending.length) break;
    if (tushareComplete && shHMS(Date.now()) >= TUSHARE_OFFICIAL_POLL_START) break;
    if (round + 1 >= maxRounds || shHMS(Date.now()) >= FINAL_RETRY_DEADLINE) break;
    await new Promise((resolve) => setTimeout(resolve, captureBackoffMs(round)));
  }
  // The scheduler logs the thrown message against its slot; manual callers see it as the error text.
  if (!byCode.size && notReady) throw new Error(notReady);
  const rows = [...byCode.values()];
  let capturedAt = await allocateCaptureTime(date, stage, Date.now()); const nonNullGap = rows.filter((r) => r.gap !== undefined).length;
  let status = !pending.length && rows.length ? "ok" : rows.length ? "partial" : "failed";
  const windowId = auctionWindow(hms, stage);
  const hash = auctionSemanticHash(rows);
  const db = getDb();
  const [previous] = await db.select({ capturedAt: auctionSnapshots.capturedAt }).from(auctionSnapshots).where(and(eq(auctionSnapshots.date, date), eq(auctionSnapshots.stage, stage))).orderBy(desc(auctionSnapshots.capturedAt)).limit(1);
  let duplicate = false;
  if (previous && rows.length) {
    const previousRows = await db.select({ code: auctionSnapshots.code, price: auctionSnapshots.price, gap: auctionSnapshots.gap, amount: auctionSnapshots.amount }).from(auctionSnapshots).where(and(eq(auctionSnapshots.date, date), eq(auctionSnapshots.stage, stage), eq(auctionSnapshots.capturedAt, previous.capturedAt)));
    duplicate = auctionWindow(shHMS(previous.capturedAt), stage) === windowId && auctionSemanticHash(previousRows) === hash;
  }
  const loggedSlot = slot ?? (trigger === "auto" ? windowId : `manual-${capturedAt}`);
  if (!duplicate && rows.length) {
    const payload = rows.map((r) => ({ date, stage, capturedAt, code: r.code, name: r.name, gap: r.gap, price: r.price, volume: r.volume, amount: r.amount, volRatio: r.volRatio, turnover: r.turnover, floatMcap: r.floatMcap, preClose: r.preClose, late, src: "fuyao" as const, rawJson: JSON.stringify({ ...(r.raw && typeof r.raw === "object" ? r.raw as Record<string, unknown> : { raw: r.raw }), _startedAt: started }) }));
    await insertAuctionSnapshotsAppendOnly(payload);
    await db.insert(auctionCaptures).values({ date, stage, capturedAt, expected: codes.length, got: rows.length, nonNullGap, status, late, ms: Date.now() - started });
  }
  let overlay: StoreAuction[] | undefined;
  let fill: SnapshotMeta["fill"];
  if (stage === "final" && !late && !preferTushareOfficial && canPullLiveStkAuction(shHMS(Date.now()))) {
    const token = await readCredential(userId, trigger === "auto", "tushare");
    if (token) {
      try {
        const live = await fetchTushareOpeningAuction(token, date);
        const nowHms = shHMS(Date.now());
        if (live.ok && live.rows.length) {
          const officialOk = canUseStkAuctionForOfficial(nowHms);
          const tsAt = await allocateCaptureTime(date, "final", Date.now());
          await writeTushareAuctionSnapshot({ date, rows: live.rows, api: live.api, capturedAt: tsAt, late: !officialOk, expected: codes.length });
          if (officialOk) {
            const fuyaoStore: StoreAuction[] = rows.map((r) => ({ code: r.code, name: r.name ?? r.code, gap: r.gap ?? null, price: r.price ?? null, volume: r.volume ?? null, amount: r.amount ?? null, volRatio: r.volRatio ?? null, turnover: r.turnover ?? null, floatMcap: r.floatMcap ?? null, preClose: r.preClose ?? null, capturedAt, late }));
            const merged = fillMissingAuctionRows(fuyaoStore, tushareRowsToStore(live.rows, tsAt, false));
            if (merged.filled) {
              overlay = merged.rows;
              fill = { filled: merged.filled, filledAmount: merged.filledAmount, api: live.api, capturedAt: tsAt };
            }
          }
        }
      } catch {
        // Official Fuyao path must not fail if Tushare is late or down.
      }
    }
  }
  let source: "tushare" | "fuyao" = "fuyao";
  let sourceLabel = describeAuctionSource("fuyao");
  let sourceApi: string | undefined;
  let sourceReason = primary === "fuyao"
    ? "设置为首选扶摇，09:25 起用扶摇，Tushare 只补缺"
    : preferTushareOfficial ? "等待 Tushare 集合竞价" : "本次没有轮询 Tushare（非自动、已过 09:30，或没有令牌）";
  let holdDecision = false;
  const collected = tushareWork ? await tushareWork : null;
  if (preferTushareOfficial && collected) {
    const choiceHms = shHMS(Date.now());
    const tushareGot = collected.ok ? collected.rows.length : 0;
    const choice = officialAuctionChoice({
      primary, hms: choiceHms, late,
      tushare: { ok: collected.ok, got: tushareGot, expected: bookExpected || codes.length },
      hasFuyao: rows.length > 0,
    });
    const decided = officialTapeDecision(choice, { tushareRows: tushareGot, fuyaoRows: rows.length });
    sourceReason = `${decided.reason}；决策时刻 ${choiceHms}；Tushare ${tushareGot}/${bookExpected || codes.length}（证券池 ${codes.length}，已剔除基金等非股票 ${Math.max(0, codes.length - bookExpected)} 只）`;
    if (decided.source === "tushare" && collected.ok) {
      const tsAt = await allocateCaptureTime(date, "final", Date.now());
      await writeTushareAuctionSnapshot({ date, rows: collected.rows, api: collected.api, capturedAt: tsAt, late: false, expected: bookExpected || collected.rows.length, startedAt: started });
      overlay = tushareRowsToStore(collected.rows, tsAt, false);
      capturedAt = tsAt;
      source = "tushare";
      sourceApi = collected.api;
      sourceLabel = describeAuctionSource("tushare", collected.api);
      status = collected.complete ? "ok" : "partial";
    } else if (decided.source === "fuyao" && decided.fillFromTushare && collected.ok && collected.rows.length && rows.length) {
      const merged = fillMissingAuctionRows(
        rows.map((r) => ({ code: r.code, name: r.name ?? r.code, gap: r.gap ?? null, price: r.price ?? null, volume: r.volume ?? null, amount: r.amount ?? null, volRatio: r.volRatio ?? null, turnover: r.turnover ?? null, floatMcap: r.floatMcap ?? null, preClose: r.preClose ?? null, capturedAt, late })),
        tushareRowsToStore(collected.rows, capturedAt, false),
      );
      if (merged.filled) {
        overlay = merged.rows;
        fill = { filled: merged.filled, filledAmount: merged.filledAmount, api: collected.api, capturedAt };
      }
    } else if (decided.source === "hold") {
      holdDecision = true;
      // Reclaimable: do not seal the slot as partial, or a later Tushare-ready retry cannot run.
      status = "waiting";
    }
  }
  const traded = rows.filter(hasAuctionTrade).length;
  const decisionRows = overlay?.length ? overlay : rows;
  const decisionGot = decisionRows.length;
  const decisionCoverage = codes.length ? decisionGot / codes.length : (decisionGot ? 1 : 0);
  await logJob(stage === "final" ? "captureFinal" : "captureLive", date, loggedSlot, started, status, `${duplicate ? "同窗口竞价未变化，跳过写入；" : ""}${holdDecision ? "正式决策未落地，" : ""}${sourceLabel} ${decisionGot}/${codes.length || decisionGot}；${sourceReason}；扶摇 ${rows.length}/${codes.length}，有竞价成交 ${traded}；批次 ${chunks.length - pending.length}/${chunks.length}（缺失 ${pending.length}）；轮次 ${rounds}${rateRounds ? `，补拉 ${rateRounds} 轮` : ""}；late=${late}${late && stage === "final" ? "；09:30 后的采集仅作诊断，不写入选股输入，也不自动跑策略" : ""}${fill && source === "fuyao" ? `；Tushare 补缺 ${fill.filled} 只` : ""}`, userId);
  if (!duplicate || source === "tushare") await db.insert(events).values({ at: Date.now(), type: stage === "final" ? "auction.final.ready" : "auction.live.ready", payload: JSON.stringify({ date, capturedAt, late, status, coverage: decisionCoverage, source }) });
  const decisionAt = source === "tushare" ? capturedAt : (duplicate && previous ? previous.capturedAt : capturedAt);
  const snapshot: SnapshotMeta = { capturedAt: decisionAt, got: decisionGot, expected: codes.length || decisionGot, coverage: decisionCoverage, missingChunks: source === "tushare" ? 0 : pending.length, fill: source === "tushare" ? undefined : fill, source, sourceLabel, api: sourceApi, sourceReason };
  const runIds: string[] = [];
  const startPipeline = !holdDecision && shouldStartPipelineAfterCapture({ stage, late }) && (decisionGot || (duplicate && source === "fuyao"));
  if (startPipeline) {
    for (const id of ["b0", "q1"] as const) {
      if (trigger === "auto") {
        // Only consider existing *official* rows. Shadow/manual must not block the daily official ledger.
        // Placeholder official rows (held/skipped/no_tape) must be demoted so a later real pipeline can take the key.
        const [existingOfficial] = await db.select({ runId: runs.runId, official: runs.official, asOf: runs.asOf, status: runs.status, kind: runs.kind }).from(runs).where(and(eq(runs.userId, userId), eq(runs.date, date), eq(runs.strategyId, id), eq(runs.official, true))).orderBy(desc(runs.asOf)).limit(1);
        const [prev] = existingOfficial && !isOfficialPlaceholder(existingOfficial)
          ? await db.select({ got: auctionCaptures.got }).from(auctionCaptures).where(and(eq(auctionCaptures.date, date), eq(auctionCaptures.stage, "final"), eq(auctionCaptures.capturedAt, existingOfficial.asOf))).limit(1)
          : [];
        const plan = planAutoOfficialWrite({
          existingOfficial: existingOfficial ?? null,
          duplicate,
          previousGot: prev?.got ?? null,
          got: decisionGot,
          hms: shHMS(Date.now()),
          late,
          shouldRegenerate: shouldRegenerateOfficial,
        });
        if (plan.action === "skip") continue;
        if (plan.action === "regen" && plan.demoteRunId) {
          // Demote thinner official or in-window hold placeholder; the new run takes the official key.
          await db.update(runs).set({ official: false, officialKey: null, kind: "superseded" }).where(eq(runs.runId, plan.demoteRunId));
        }
      }
      runIds.push((await runPipeline(userId, id, trigger, late, decisionAt, snapshot, overlay)).runId);
    }
  } else if (trigger === "auto" && stage === "final" && !late) {
    // In-window hold/skip: record a provisional (non-official) attempt only.
    // Do NOT occupy uq_official — a later waiting reclaim must still be able to write the real 09:26 run.
    const skipStatus = holdDecision ? "held" as const : decisionGot <= 0 ? "no_tape" as const : "skipped" as const;
    const skipReason = holdDecision
      ? `正式决策 hold（窗口内暂记，不占 official 键）：${sourceReason}`
      : decisionGot <= 0
        ? `官方窗口内无可用竞价行（暂记，不占 official 键；${sourceLabel} ${decisionGot}/${codes.length || 0}）`
        : `官方窗口内未启动选股（暂记，不占 official 键；${sourceReason}）`;
    const provisionalId = await ensureProvisionalForwardLedger(userId, {
      date,
      asOf: decisionAt,
      status: skipStatus,
      reason: skipReason,
      snapshot,
    });
    if (provisionalId) runIds.push(provisionalId);
  } else if (trigger === "auto" && stage === "final" && late) {
    // After the official window: if still no real official pipeline, write a terminal day ledger.
    const active = await activeStrategy(userId);
    const [realOfficial] = await db.select({ runId: runs.runId, status: runs.status, kind: runs.kind }).from(runs).where(and(
      eq(runs.userId, userId), eq(runs.date, date), eq(runs.strategyId, active), eq(runs.official, true),
    )).limit(1);
    const hasRealOfficial = Boolean(realOfficial && !isOfficialPlaceholder(realOfficial));
    if (shouldWriteTerminalOfficialLedger({ late, trigger, stage, hasRealOfficial })) {
      if (realOfficial && isOfficialPlaceholder(realOfficial)) {
        await db.update(runs).set({ official: false, officialKey: null, kind: "superseded" }).where(eq(runs.runId, realOfficial.runId));
      }
      const skipStatus = holdDecision ? "held" as const : decisionGot <= 0 ? "no_tape" as const : "skipped" as const;
      const skipReason = holdDecision
        ? `官方窗口已结束仍 hold：${sourceReason}`
        : decisionGot <= 0
          ? `官方窗口已结束且无可用竞价行（${sourceLabel} ${decisionGot}/${codes.length || 0}）`
          : `官方窗口已结束且当日无正式选股（${sourceReason}）`;
      const placeholderId = await ensureOfficialForwardLedger(userId, {
        date,
        asOf: decisionAt,
        status: skipStatus,
        reason: skipReason,
        snapshot,
      });
      if (placeholderId) runIds.push(placeholderId);
    }
  }
  return { capturedAt: decisionAt, got: decisionGot, expected: codes.length || decisionGot, nonNullGap, status, late, runIds, skipped: duplicate && source !== "tushare", coverage: decisionCoverage, source, sourceLabel };
}

/**
 * In-window provisional ledger: records that the system attempted a decision, but does NOT
 * set official=true / officialKey, so a later reclaim can still write the real 09:26 run.
 */
export async function ensureProvisionalForwardLedger(userId: number, input: {
  date: string;
  asOf: number;
  status: "held" | "skipped" | "no_tape";
  reason: string;
  snapshot: SnapshotMeta | null;
}): Promise<string | null> {
  const strategyId = await activeStrategy(userId);
  const db = getDb();
  const config = await effectiveConfig(userId, strategyId);
  const runId = randomUUID();
  const ledger = officialLedgerMeta({
    pickCount: 0,
    coverage: input.snapshot?.coverage ?? null,
    got: input.snapshot?.got ?? null,
    expected: input.snapshot?.expected ?? null,
    strategyVersion: config.version,
    degradeDetail: input.reason,
    runStatus: input.status,
  });
  await db.insert(runs).values({
    runId, userId, kind: LEDGER_PLACEHOLDER_KIND, date: input.date, asOf: input.asOf, startedAt: Date.now(), finishedAt: Date.now(),
    status: input.status, official: false, officialKey: null, late: false, strategyId,
    strategyVersion: config.version, configHash: configHash(config), exposure: 0,
    diagnostics: JSON.stringify({ stages: [], funnel: [], vetoed: [], degrade: [{ code: "OFFICIAL_LEDGER_PROVISIONAL", source: "capture", detail: input.reason, at: Date.now() }], snapshot: input.snapshot, ledger, provisional: true }),
  });
  await db.insert(events).values({ at: Date.now(), type: "pipeline.ledger_provisional", payload: JSON.stringify({ runId, strategyId, official: false, date: input.date, status: input.status, emptyPicks: true }) });
  return runId;
}

/**
 * Terminal official forward-ledger row after the official window when no real pipeline ran.
 * Empty picks ≠ system did not run. Prefer calling this only when late=true.
 */
export async function ensureOfficialForwardLedger(userId: number, input: {
  date: string;
  asOf: number;
  status: "held" | "skipped" | "no_tape";
  reason: string;
  snapshot: SnapshotMeta | null;
}): Promise<string | null> {
  const strategyId = await activeStrategy(userId);
  const db = getDb();
  const [existing] = await db.select({ runId: runs.runId, status: runs.status, kind: runs.kind }).from(runs).where(and(
    eq(runs.userId, userId), eq(runs.date, input.date), eq(runs.strategyId, strategyId), eq(runs.official, true),
  )).limit(1);
  if (existing && !isOfficialPlaceholder(existing)) return null;
  if (existing && isOfficialPlaceholder(existing)) {
    await db.update(runs).set({ official: false, officialKey: null, kind: "superseded" }).where(eq(runs.runId, existing.runId));
  }
  const config = await effectiveConfig(userId, strategyId);
  const runId = randomUUID();
  const key = `${userId}:${input.date}:${strategyId}`;
  const ledger = officialLedgerMeta({
    pickCount: 0,
    coverage: input.snapshot?.coverage ?? null,
    got: input.snapshot?.got ?? null,
    expected: input.snapshot?.expected ?? null,
    strategyVersion: config.version,
    degradeDetail: input.reason,
    runStatus: input.status,
  });
  try {
    await db.insert(runs).values({
      runId, userId, kind: LEDGER_PLACEHOLDER_KIND, date: input.date, asOf: input.asOf, startedAt: Date.now(), finishedAt: Date.now(),
      status: input.status, official: true, officialKey: key, late: true, strategyId,
      strategyVersion: config.version, configHash: configHash(config), exposure: 0,
      diagnostics: JSON.stringify({ stages: [], funnel: [], vetoed: [], degrade: [{ code: "OFFICIAL_LEDGER", source: "capture", detail: input.reason, at: Date.now() }], snapshot: input.snapshot, ledger, terminal: true }),
    });
    await db.insert(events).values({ at: Date.now(), type: "pipeline.ledger", payload: JSON.stringify({ runId, strategyId, official: true, date: input.date, status: input.status, emptyPicks: true, terminal: true }) });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (/Duplicate|uq_official/i.test(message)) return null;
    throw error;
  }
  return runId;
}
/** Demote an official placeholder so a real pipeline can take uq_official. */
export async function demoteOfficialPlaceholder(runId: string): Promise<void> {
  await getDb().update(runs).set({ official: false, officialKey: null, kind: "superseded" }).where(eq(runs.runId, runId));
}

/**
 * Post-window seal: write a terminal official empty ledger from *stored* records only.
 * Does not re-fetch the market tape (avoids re-pull / rate-limit from reclaiming ok/partial captureFinal).
 */
export async function sealTerminalOfficialLedger(userId: number, date: string): Promise<string | null> {
  const db = getDb();
  const active = await activeStrategy(userId);
  const [realOfficial] = await db.select({ runId: runs.runId, status: runs.status, kind: runs.kind }).from(runs).where(and(
    eq(runs.userId, userId), eq(runs.date, date), eq(runs.strategyId, active), eq(runs.official, true),
  )).limit(1);
  const hasRealOfficial = Boolean(realOfficial && !isOfficialPlaceholder(realOfficial));
  if (!shouldWriteTerminalOfficialLedger({ late: true, trigger: "auto", stage: "final", hasRealOfficial })) {
    return null;
  }
  if (realOfficial && isOfficialPlaceholder(realOfficial)) {
    await demoteOfficialPlaceholder(realOfficial.runId);
  }

  // Prefer reason/coverage from an in-window provisional row; else last stored final capture.
  const [provisional] = await db.select({
    runId: runs.runId,
    asOf: runs.asOf,
    status: runs.status,
    diagnostics: runs.diagnostics,
  }).from(runs).where(and(
    eq(runs.userId, userId), eq(runs.date, date), eq(runs.strategyId, active), eq(runs.kind, LEDGER_PLACEHOLDER_KIND),
  )).orderBy(desc(runs.startedAt)).limit(1);

  let snapshot: SnapshotMeta | null = null;
  let status: "held" | "skipped" | "no_tape" = "skipped";
  let reason = "官方窗口已结束且当日无正式选股（09:31 收口，未重拉行情）";
  if (provisional) {
    if (provisional.status === "held" || provisional.status === "skipped" || provisional.status === "no_tape") {
      status = provisional.status;
    }
    try {
      const diag = JSON.parse(provisional.diagnostics) as { snapshot?: SnapshotMeta; ledger?: { reason?: string | null } };
      if (diag.snapshot) snapshot = diag.snapshot;
      if (diag.ledger?.reason) reason = `${diag.ledger.reason}；窗口后收口写入终态账本`;
    } catch { /* ignore bad diagnostics */ }
  }
  if (!snapshot) {
    const [cap] = await db.select({
      capturedAt: auctionCaptures.capturedAt,
      got: auctionCaptures.got,
      expected: auctionCaptures.expected,
    }).from(auctionCaptures).where(and(
      eq(auctionCaptures.date, date), eq(auctionCaptures.stage, "final"),
    )).orderBy(desc(auctionCaptures.capturedAt)).limit(1);
    if (cap) {
      const got = Number(cap.got ?? 0);
      const expected = Number(cap.expected ?? 0);
      snapshot = {
        capturedAt: Number(cap.capturedAt),
        got,
        expected,
        coverage: expected > 0 ? got / expected : (got > 0 ? 1 : 0),
        missingChunks: 0,
        sourceReason: "已存 final 采集记录（收口未重拉）",
      };
      if (got <= 0) status = "no_tape";
    }
  }

  return ensureOfficialForwardLedger(userId, {
    date,
    asOf: snapshot?.capturedAt ?? provisional?.asOf ?? Date.now(),
    status,
    reason,
    snapshot,
  });
}

export async function runPipeline(userId: number, strategyId: StrategyId, trigger: "auto" | "manual" = "manual", late = false, asOf = Date.now(), snapshot?: SnapshotMeta, overlay?: StoreAuction[]) {
  const date = shDate(asOf); const hms = shHMS(asOf); const config = await effectiveConfig(userId, strategyId);
  const official = isOfficialRun({ trigger, late, hms, strategyId, activeStrategy: await activeStrategy(userId) });
  const base = createStore();
  const data: DataStore = overlay?.length ? { ...base, auction: async () => overlay.map((r) => ({ ...r })), latestCapture: async () => snapshot?.capturedAt ?? asOf } : base;
  const decision = await decide(pitGuard(data, asOf, date), date, asOf, strategyId, config, official, late);
  if (snapshot && snapshot.coverage < FINAL_MIN_COVERAGE) decision.degrade.push({ code: "SNAPSHOT_PARTIAL", source: "auction/snapshot", detail: `final 快照只拿到 ${snapshot.got}/${snapshot.expected}（批次覆盖 ${(snapshot.coverage * 100).toFixed(1)}%），已到 ${FINAL_RETRY_DEADLINE} 截止`, affected: snapshot.expected - snapshot.got, at: Date.now() });
  if (snapshot?.source) decision.degrade.push({ code: "AUCTION_SOURCE", source: "auction/snapshot", detail: `正式决策数据来自${snapshot.sourceLabel ?? snapshot.source}（${snapshot.got}/${snapshot.expected}）。${snapshot.sourceReason ?? ""}`, affected: snapshot.got, at: Date.now() });
  if (snapshot?.fill && snapshot.fill.filled) decision.degrade.push({ code: "TUSHARE_AUCTION_FILL", source: "auction/snapshot", detail: `扶摇 final 有缺口，已用窗口内 Tushare ${snapshot.fill.api} 补了 ${snapshot.fill.filled} 只（其中补成交额 ${snapshot.fill.filledAmount} 只）。Tushare 快照单独保存，没有改写扶摇行。官方截止仍是 ${FINAL_RETRY_DEADLINE}`, affected: snapshot.fill.filled, at: Date.now() });
  const db = getDb(); const key = official ? `${userId}:${date}:${strategyId}` : null;
  const ledger = officialLedgerMeta({
    pickCount: decision.targets.length,
    coverage: snapshot?.coverage ?? null,
    got: snapshot?.got ?? null,
    expected: snapshot?.expected ?? null,
    strategyVersion: decision.version,
    funnelTail: decision.funnel.at(-1)?.step ?? null,
    degradeDetail: decision.degrade[0]?.detail ?? null,
    runStatus: "done",
  });
  // Before writing a real official row, clear any leftover placeholder on uq_official
  // (race / missed demote) so the computed picks are not discarded.
  if (official && key) {
    const [blocker] = await db.select({ runId: runs.runId, status: runs.status, kind: runs.kind }).from(runs).where(eq(runs.officialKey, key)).limit(1);
    if (blocker && isOfficialPlaceholder(blocker)) {
      await demoteOfficialPlaceholder(blocker.runId);
    }
  }
  const writeOnce = async () => {
    await db.transaction(async (tx) => {
      await tx.insert(runs).values({ runId: decision.runId, userId, date, asOf, startedAt: asOf, finishedAt: Date.now(), status: "done", official, officialKey: key, late, strategyId, strategyVersion: decision.version, configHash: decision.configHash, exposure: decision.exposure, diagnostics: JSON.stringify({ stages: decision.stages, funnel: decision.funnel, vetoed: decision.vetoed, degrade: decision.degrade, channels: decision.channels ?? null, filterStats: decision.filterStats ?? null, b0Diag: decision.b0Diag ?? null, snapshot: snapshot ?? null, ledger }) });
      if (decision.targets.length) await tx.insert(picks).values(decision.targets.map((p) => ({ runId: decision.runId, rank: p.rank, code: p.code, score: p.score, weight: p.weight, explain: JSON.stringify(p.explain) })));
      await tx.insert(events).values({ at: Date.now(), type: "pipeline.done", payload: JSON.stringify({ runId: decision.runId, strategyId, official, date, emptyPicks: ledger.emptyPicks }) });
    });
  };
  try {
    await writeOnce();
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (official && key && /Duplicate|uq_official/i.test(message)) {
      const [existing] = await db.select({ runId: runs.runId, status: runs.status, kind: runs.kind }).from(runs).where(eq(runs.officialKey, key)).limit(1);
      const collision = resolveOfficialKeyCollision(existing);
      if (collision === "demote_and_retry" && existing) {
        await demoteOfficialPlaceholder(existing.runId);
        await writeOnce();
        return decision;
      }
      // Real official already owns the key — keep that row; do not pretend this decision wrote.
      if (collision === "keep_existing" && existing) return { ...decision, runId: existing.runId, official: true };
    }
    throw error;
  }
  return decision;
}


/** Homepage readiness: is today's stored official-window 09:25 tape usable for one-click select? */
export async function officialSnapshotReadiness(date: string) {
  try {
    const tape = await resolvePreferredFinalCapture(date, { asOf: Date.now(), allowLate: false });
    if (!tape) {
      return { ...snapshotReadyForSelect({ eligible: false, got: 0, expected: 0 }), capturedAt: null as number | null, source: null as string | null, api: null as string | null, contaminated: false };
    }
    let lateQuotes = 0;
    let rowCount = 0;
    if (tape.src !== "tushare") {
      const stored = await getDb().select({ rawJson: auctionSnapshots.rawJson }).from(auctionSnapshots).where(and(
        eq(auctionSnapshots.date, date), eq(auctionSnapshots.stage, "final"), eq(auctionSnapshots.capturedAt, tape.capturedAt),
      ));
      rowCount = stored.length;
      for (const row of stored) {
        const q = extractQuoteAt(row.rawJson);
        if (q != null && shHMS(q) > "09:25:59") lateQuotes++;
      }
    }
    const contaminated = isQuoteTimeContaminated({ rowCount, lateQuoteCount: lateQuotes, src: tape.src });
    return {
      ...snapshotReadyForSelect({
        eligible: true,
        got: tape.got,
        expected: tape.expected,
        contaminated,
        reason: contaminated
          ? `已存快照疑似被开盘后行情污染（${lateQuotes}/${rowCount || tape.got} 行情时点晚于 09:25:59），不能开始筛选`
          : `官方窗口快照已就绪（${tape.src}${tape.api ? `/${tape.api}` : ""}，${tape.got}/${tape.expected}）`,
      }),
      capturedAt: tape.capturedAt,
      source: tape.src,
      api: tape.api ?? null,
      contaminated,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "快照就绪检查失败";
    return { ...snapshotReadyForSelect({ eligible: false, got: 0, expected: 0, reason: message }), capturedAt: null as number | null, source: null as string | null, api: null as string | null, contaminated: false };
  }
}

/**
 * Shadow / backtest snapshot: a capture that *started* in 09:25–09:29:59, with
 * vendor quote time ≤ 09:25:59 when that time is known. Write time may slip
 * slightly past 09:30 for a 09:25 job; a legacy row with late=false that
 * started after 09:30 is still late.
 */
export async function loadOfficialWindowCapture(date: string, capturedAt?: number) {
  const db = getDb();
  const captures = await db.select().from(auctionCaptures).where(and(eq(auctionCaptures.date, date), eq(auctionCaptures.stage, "final")));
  if (!captures.length) return null;
  const tradedRows = await db.select({
    capturedAt: auctionSnapshots.capturedAt,
    traded: sql<number>`sum(case when ${auctionSnapshots.amount} > 0 then 1 else 0 end)`,
  }).from(auctionSnapshots).where(and(eq(auctionSnapshots.date, date), eq(auctionSnapshots.stage, "final"))).groupBy(auctionSnapshots.capturedAt);
  const traded = new Map(tradedRows.map((r) => [Number(r.capturedAt), Number(r.traded ?? 0)]));
  const quoteRows = await db.select({ capturedAt: auctionSnapshots.capturedAt, rawJson: auctionSnapshots.rawJson }).from(auctionSnapshots).where(and(eq(auctionSnapshots.date, date), eq(auctionSnapshots.stage, "final")));
  const quotes = new Map<number, number>();
  for (const row of quoteRows) {
    const key = Number(row.capturedAt);
    if (quotes.has(key)) continue;
    const q = extractQuoteAt(row.rawJson);
    if (q != null) quotes.set(key, q);
  }
  const ranked = captures.map((c) => {
    const captured = Number(c.capturedAt);
    const verdict = officialWindowVerdict({ capturedAt: captured, late: c.late, ms: c.ms, quoteAt: quotes.get(captured) ?? null }, shHMS);
    return { ...c, capturedAt: captured, traded: traded.get(captured) ?? 0, quoteAt: quotes.get(captured) ?? null, verdict };
  });
  const windowed = ranked.filter((c) => c.verdict.eligible);
  if (capturedAt != null) {
    const wanted = ranked.find((c) => c.capturedAt === capturedAt);
    if (!wanted) throw new Error(`${date} 没有 capturedAt=${capturedAt} 的 final 快照`);
    if (!wanted.verdict.eligible) {
      throw new Error(`不能用该快照做影子重跑或回测（${wanted.verdict.reason}）。请使用 09:25 竞价窗口的快照`);
    }
    return wanted;
  }
  const selected = selectOfficialWindowCapture(windowed);
  return selected ?? null;
}

export type ShadowRunOptions = {
  /**
   * When set, this call is treated as research-candidate shadow admission and must pass canEnterShadow.
   * Ordinary diagnostic 「影子重跑 B0」 leaves this unset and is not blocked.
   */
  candidateAdmission?: {
    validation: import("./strict-validation").StrictValidationResult;
    falsification: import("./strict-validation").FalsificationSuiteResult;
    /** Optional research PIT audit — insufficient blocks candidate shadow only. */
    pitAudit?: import("./research-pit-audit").ResearchPitAudit | null;
  };
};

/**
 * Shadow run: re-derive a day's decision from the official-window final snapshot.
 * An explicit click always writes a new run, except a double-click within 15s.
 * If the window snapshot's tape looks like later intraday data, refuse to present it as auction.
 * Candidate shadow admission (opts.candidateAdmission) is gated; diagnostic B0 re-runs are not.
 */
export async function shadowRun(userId: number, date: string, strategyId: StrategyId, capturedAt?: number, opts?: ShadowRunOptions) {
  return withNamedLock(`qd-shadow-${userId}-${date}-${strategyId}`, 20, () => shadowRunLocked(userId, date, strategyId, capturedAt, opts));
}

async function shadowRunLocked(userId: number, date: string, strategyId: StrategyId, capturedAt?: number, opts?: ShadowRunOptions) {
  if (opts?.candidateAdmission) {
    const { canEnterShadow } = await import("./strict-validation");
    const gate = canEnterShadow(opts.candidateAdmission);
    if (!gate.ok) {
      throw new Error(`候选禁止进入 shadow：${gate.reason}`);
    }
  }
  const db = getDb();
  const tape = await resolvePreferredFinalCapture(date, { asOf: Date.now(), allowLate: false, preferCapturedAt: capturedAt });
  if (!tape) throw new Error(`${date} 没有可用的 09:25 竞价快照。优先用干净的扶摇官方窗口；若扶摇行情时点已到开盘后，需先回填 Tushare 历史开盘竞价再重跑。`);
  const stored = await db.select().from(auctionSnapshots).where(and(eq(auctionSnapshots.date, date), eq(auctionSnapshots.stage, "final"), eq(auctionSnapshots.capturedAt, tape.capturedAt)));
  const rows = stored.map(remapStoredAuction);
  const header = (await db.select().from(auctionCaptures).where(and(eq(auctionCaptures.date, date), eq(auctionCaptures.stage, "final"), eq(auctionCaptures.capturedAt, tape.capturedAt))).limit(1))[0];
  const verdict = officialWindowVerdict({ capturedAt: tape.capturedAt, late: false, ms: header?.ms ?? 0, quoteAt: extractQuoteAt(stored[0]?.rawJson ?? null) ?? undefined }, shHMS);
  const capture = { capturedAt: tape.capturedAt, got: tape.got, expected: tape.expected, traded: rows.filter((r) => (r.amount ?? 0) > 0).length, late: false, verdict, src: tape.src };
  const sourceLabel = tape.src === "tushare" ? describeTushareTape(tape.api) : "扶摇官方窗口快照";
  const config = await effectiveConfig(userId, strategyId);
  const hash = configHash(config);
  const coverage = capture.expected ? capture.got / capture.expected : 0;
  const sparse = isAmountSparse(capture);
  const snapshotHms = shHMS(capture.capturedAt);
  const startedHms = capture.verdict.startedHms;
  const quoteHms = capture.verdict.quoteHms;
  const snapshot: SnapshotMeta = { capturedAt: capture.capturedAt, got: capture.got, expected: capture.expected, coverage, missingChunks: 0 };
  const allCaps = await db.select().from(auctionCaptures).where(and(eq(auctionCaptures.date, date), eq(auctionCaptures.stage, "final")));
  const lateCaps = allCaps.filter((c) => !officialWindowVerdict({ capturedAt: Number(c.capturedAt), late: c.late, ms: c.ms }, shHMS).eligible);
  const footprint = sameFootprintAsLateCapture(capture.got, capture.expected, lateCaps.map((c) => ({ got: c.got, expected: c.expected, capturedAt: Number(c.capturedAt) })), capture.capturedAt);
  const live = await createStore().auction(date, { asOf: shAt(date, "09:25:59"), stage: "live", allowLate: false });
  const gapCheck = detectGapContamination(rows, live);
  let lateQuotes = 0;
  for (const row of stored) {
    const q = extractQuoteAt(row.rawJson);
    if (q != null && shHMS(q) > "09:25:59") lateQuotes++;
  }
  const quoteContaminated = isQuoteTimeContaminated({ rowCount: stored.length, lateQuoteCount: lateQuotes, src: tape.src });
  // LIVE can be an indicative print that differs from the official 09:25 match; do not refuse on LIVE drift alone.
  // If we already fell back to Tushare, this tape is the repair source and must be runnable.
  const contaminated = quoteContaminated;
  const commonDegrade = () => {
    const quoteText = quoteHms ? `，行情时点 ${quoteHms}` : "，原始包没有行情时点";
    const items: { code: string; source: string; detail: string; affected?: number; at: number }[] = [];
    items.push({ code: "SHADOW_RUN", source: "auction/snapshot", detail: `影子重跑：使用${sourceLabel}（写入 ${snapshotHms}，${capture.got}/${capture.expected}，采集开始 ${startedHms}${quoteText}，成交额>0 ${capture.traded} 只，来源 ${tape.src}${tape.api ? `/${tape.api}` : ""}），selector=${SHADOW_SELECTOR_VERSION}。不是正式决策，不参与开盘确认和结算`, at: Date.now() });
    if (coverage < FINAL_MIN_COVERAGE) items.push({ code: "SNAPSHOT_PARTIAL", source: "auction/snapshot", detail: `官方窗口快照不完整 ${capture.got}/${capture.expected}（${(coverage * 100).toFixed(1)}%），已如实降级，没有改用 09:30 后的盘中补采`, affected: capture.expected - capture.got, at: Date.now() });
    if (sparse) items.push({ code: "AUCTION_AMOUNT_SPARSE", source: "auction/snapshot", detail: `该快照里只有 ${capture.traded}/${capture.got} 只有竞价成交额，量能和抢筹分可能失真`, affected: capture.got - capture.traded, at: Date.now() });
    if (contaminated) {
      const bits = [];
      if (footprint) bits.push(`行数 ${capture.got}/${capture.expected} 与 09:30 后的补采一致，这份「09:25」快照很可能已被盘中数据覆盖`);
      if (gapCheck.contaminated) bits.push(`与 09:25 LIVE 相比，${gapCheck.diverged}/${gapCheck.compared} 只涨幅偏离超过 3 个百分点，例如 ${gapCheck.examples.slice(0, 3).map((e) => `${e.code} LIVE ${(e.liveGap * 100).toFixed(2)}% / 现 ${(e.finalGap * 100).toFixed(2)}%`).join("，")}`);
      if (quoteContaminated) bits.push(`${lateQuotes} 行的行情时点晚于 09:25:59`);
      bits.push("今日 09:25 final 行数据可能已无法从这张快照恢复；LIVE 预览若还在，只能作对照，不能当成正式竞价成交。影子不会把盘中行情当作 09:25 竞价来选股");
      items.push({ code: "AUCTION_CONTAMINATED", source: "auction/snapshot", detail: bits.join("。"), affected: gapCheck.diverged || lateQuotes, at: Date.now() });
    }
    return items;
  };
  const now = Date.now();
  const recent = await db.select().from(runs).where(and(eq(runs.userId, userId), eq(runs.date, date), eq(runs.strategyId, strategyId), eq(runs.kind, "shadow"), eq(runs.asOf, capture.capturedAt), eq(runs.configHash, hash))).orderBy(desc(runs.startedAt)).limit(5);
  const reusable = recent.find((row) => {
    if (now - row.startedAt > SHADOW_DEDUPE_MS) return false;
    try {
      const diag = JSON.parse(row.diagnostics) as { shadowSelector?: string };
      return diag.shadowSelector === SHADOW_SELECTOR_VERSION;
    } catch { return false; }
  });
  if (reusable) {
    const pickRows = await db.select().from(picks).where(eq(picks.runId, reusable.runId));
    const diag = JSON.parse(reusable.diagnostics) as { funnel?: { step: string; remain: number; removed: number }[]; degrade?: { code: string }[] };
    return { runId: reusable.runId, capturedAt: capture.capturedAt, snapshotHms, startedHms, quoteHms, got: capture.got, expected: capture.expected, funnel: diag.funnel ?? [], picks: pickRows.map((p) => ({ rank: p.rank, code: p.code, name: p.code, score: p.score, gap: null as number | null, amount: null as number | null })), degrade: (diag.degrade ?? []).map((d) => d.code), reused: true, contaminated: (diag.degrade ?? []).some((d) => d.code === "AUCTION_CONTAMINATED"), source: tape.src, sourceLabel };
  }
  if (contaminated) {
    const degrade = commonDegrade();
    const { randomUUID } = await import("node:crypto");
    const runId = randomUUID();
    await db.insert(runs).values({ runId, userId, kind: "shadow", date, asOf: capture.capturedAt, startedAt: now, finishedAt: Date.now(), status: "degraded", official: false, officialKey: null, late: false, strategyId, strategyVersion: config.version, configHash: hash, exposure: 0, diagnostics: JSON.stringify({ stages: [], funnel: [], vetoed: [], degrade, snapshot, shadow: true, shadowSelector: SHADOW_SELECTOR_VERSION, startedHms, quoteHms, contaminated: true }) });
    return { runId, capturedAt: capture.capturedAt, snapshotHms, startedHms, quoteHms, got: capture.got, expected: capture.expected, funnel: [], picks: [], degrade: degrade.map((d) => d.code), reused: false, contaminated: true, source: tape.src, sourceLabel };
  }
  const base = createStore();
  const overlay: DataStore = { ...base, auction: async () => rows.map((r) => ({ ...r })), latestCapture: async () => capture.capturedAt };
  const decision = await decide(pitGuard(overlay, capture.capturedAt, date), date, capture.capturedAt, strategyId, config, false, false);
  for (const item of commonDegrade()) decision.degrade.push(item);
  await db.transaction(async (tx) => {
    await tx.insert(runs).values({ runId: decision.runId, userId, kind: "shadow", date, asOf: capture.capturedAt, startedAt: now, finishedAt: Date.now(), status: "done", official: false, officialKey: null, late: false, strategyId, strategyVersion: decision.version, configHash: decision.configHash, exposure: decision.exposure, diagnostics: JSON.stringify({ stages: decision.stages, funnel: decision.funnel, vetoed: decision.vetoed, degrade: decision.degrade, channels: decision.channels ?? null, filterStats: decision.filterStats ?? null, b0Diag: decision.b0Diag ?? null, snapshot, shadow: true, shadowSelector: SHADOW_SELECTOR_VERSION, startedHms, quoteHms }) });
    if (decision.targets.length) await tx.insert(picks).values(decision.targets.map((p) => ({ runId: decision.runId, rank: p.rank, code: p.code, score: p.score, weight: p.weight, explain: JSON.stringify(p.explain) })));
  });
  return { runId: decision.runId, capturedAt: capture.capturedAt, snapshotHms, startedHms, quoteHms, got: capture.got, expected: capture.expected, funnel: decision.funnel, picks: decision.targets.map((p) => ({ rank: p.rank, code: p.code, name: p.name, score: p.score, gap: p.gap, amount: p.amount })), degrade: decision.degrade.map((d) => d.code), reused: false, contaminated: false, source: tape.src, sourceLabel };
}
