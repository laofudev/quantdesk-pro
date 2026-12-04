import { and, asc, desc, eq, sql } from "drizzle-orm";
import { dailyBars, finance, iterationLogs, jobLogs, nameHistory, picks, providerCache, providerCapabilities, researchSettings, runs, securities, settlements, strategyProposals, tradingDays } from "@db/schema";
import { strategyConfigSchema, type StrategyConfig, type StrategyId } from "@contracts/quant";
import { getDb } from "../queries/connection";
import { DEFAULT_AUCTION_PRIMARY, parseAuctionPrimary, type AuctionPrimary } from "./data-source";
import { planBarWrites, type PlannedBar } from "./bars";
import { readCredential } from "./credentials";
import { boardOf, isAtLimitDown, isAtLimitUp, ruleFor } from "./board";
import { offlineQ1Features } from "./factors";
import { activeStrategy, effectiveConfig, logJob, replaceConfig } from "./services";
import { assessPromotion, selectResearchUniverse, runWalkForward, type ResearchDay } from "./iteration";
import { isStName, listedOn, listedTradingDays, evaluateOpenFill } from "./tradability";
import { settlePosition, type PriceBar } from "./settle";
import { createStore, pitGuard } from "./store";
import { decide } from "./strategy";
import { prefetchB0Aux, syncDailyBasics } from "./b0-prefetch";
import { dateToYmd, fromDailyRow, fromFinanceRow, fromStockBasicRow, fromTradeCalRow, tushareQuery, type TushareCache } from "./tushare";
import { nextIndustry, resolveIndustry } from "./industry";
import { addCalendarDays } from "./bars";
import { fetchTushareOpeningAuction, tushareHistCapturedAt, writeTushareAuctionSnapshot } from "./auction-tushare";
import { shAt, shDate, shHMS } from "./time";
import { canAutoPromoteToOfficial, canPromoteToOfficial, PROMOTION_PENDING_STATUS } from "./promote-gate";
import { isHumanApprovableStatus } from "./morning-select";
import { defaultExperimentLedger, ExperimentLedger } from "./experiment-ledger";
import { appendFactorEvalToLedger, evaluateFactorsOnResearchDays } from "./factor-eval";
import { evaluateIterationShadowAdmission } from "./iteration-shadow-evidence";
import { auditResearchPitReads, formatResearchPitAuditLines, type ResearchPitAudit } from "./research-pit-audit";
import { buildResearchFillAndLabel, ticksFromResearchBook } from "./research-ticks";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export { canAutoPromoteToOfficial, canPromoteToOfficial, PROMOTION_PENDING_STATUS } from "./promote-gate";

function defaultResearchLedger() {
  // Unit tests must not append into the repo's public/experiment-ledger/ledger.jsonl.
  if (process.env.VITEST) {
    return new ExperimentLedger(join(mkdtempSync(join(tmpdir(), "iter-ledger-")), "ledger.jsonl"));
  }
  return defaultExperimentLedger();
}

const RESEARCH_CAP = 250;
const FINANCE_BATCH = 20;

export function mysqlTushareCache(): TushareCache {
  const db = getDb();
  return {
    async get(key) {
      const [row] = await db.select().from(providerCache).where(eq(providerCache.cacheKey, key)).limit(1);
      return row ? { payload: row.payload, expiresAt: row.expiresAt } : null;
    },
    async set(key, payload, expiresAt) {
      await db.insert(providerCache).values({ cacheKey: key, provider: "tushare", apiName: "query", payload, storedAt: Date.now(), expiresAt }).onDuplicateKeyUpdate({ set: { payload, storedAt: Date.now(), expiresAt } });
    },
  };
}

export async function touchHeartbeat(now = Date.now()) {
  const date = shDate(now);
  await getDb().insert(jobLogs).values(jobLogsHeartbeat(date, now)).onDuplicateKeyUpdate({ set: { startedAt: now, finishedAt: now, detail: shHMS(now), status: "ok" } });
}

function jobLogsHeartbeat(date: string, now: number) {
  return { job: "worker.heartbeat", date, slot: "heartbeat", startedAt: now, finishedAt: now, status: "ok", detail: shHMS(now) };
}

/** Pure reclaim policy for job_log rows. waiting (in-window hold) is retryable after 45s. */
export function canReclaimJobLog(input: {
  status: string;
  startedAt: number;
  finishedAt: number | null | undefined;
  now: number;
  staleMs: number;
}): boolean {
  // "partial"/"ok" are finished captures; do not re-pull the universe every tick.
  if (input.status === "ok" || input.status === "partial") return false;
  if (input.status === "waiting") {
    const finished = input.finishedAt ?? input.startedAt;
    return input.now - finished >= 45_000;
  }
  if (input.status === "running") return input.now - input.startedAt >= input.staleMs;
  if (input.status === "failed") {
    if (!input.finishedAt) return true;
    return input.now - input.finishedAt >= 15 * 60_000;
  }
  return false;
}

export async function claimJob(job: string, date: string, slot: string, staleMs: number): Promise<boolean> {
  const db = getDb();
  const now = Date.now();
  const [existing] = await db.select().from(jobLogs).where(and(eq(jobLogs.job, job), eq(jobLogs.date, date), eq(jobLogs.slot, slot))).limit(1);
  if (!existing) {
    try {
      await db.insert(jobLogs).values({ job, date, slot, startedAt: now, status: "running", detail: "已领取" });
      return true;
    } catch {
      return false;
    }
  }
  if (!canReclaimJobLog({
    status: existing.status,
    startedAt: existing.startedAt,
    finishedAt: existing.finishedAt,
    now,
    staleMs,
  })) {
    return false;
  }
  await db.update(jobLogs).set({ status: "running", startedAt: now, finishedAt: null, detail: "重新领取" }).where(and(eq(jobLogs.job, job), eq(jobLogs.date, date), eq(jobLogs.slot, slot), eq(jobLogs.startedAt, existing.startedAt)));
  const [after] = await db.select().from(jobLogs).where(and(eq(jobLogs.job, job), eq(jobLogs.date, date), eq(jobLogs.slot, slot))).limit(1);
  return after?.status === "running" && after.startedAt === now;
}

export async function upsertDailyBars(rows: PlannedBar[], src: string) {
  if (!rows.length) return 0;
  const db = getDb();
  const keep = "IF(complete = 1 AND VALUES(complete) = 0";
  for (let i = 0; i < rows.length; i += 400) {
    const chunk = rows.slice(i, i + 400).map((row) => ({
      code: row.code, date: row.date, open: row.open, high: row.high, low: row.low, close: row.close,
      preClose: row.preClose ?? null, volume: row.volume, amount: row.amount ?? null,
      adjust: "raw", complete: row.complete, src, suspended: row.volume <= 0,
    }));
    await db.insert(dailyBars).values(chunk).onDuplicateKeyUpdate({
      set: {
        open: sql.raw(`${keep}, open, VALUES(open))`),
        high: sql.raw(`${keep}, high, VALUES(high))`),
        low: sql.raw(`${keep}, low, VALUES(low))`),
        close: sql.raw(`${keep}, close, VALUES(close))`),
        preClose: sql.raw(`${keep}, pre_close, VALUES(pre_close))`),
        volume: sql.raw(`${keep}, volume, VALUES(volume))`),
        amount: sql.raw(`${keep}, amount, VALUES(amount))`),
        complete: sql.raw(`${keep}, complete, VALUES(complete))`),
        src: sql.raw(`${keep}, src, VALUES(src))`),
        suspended: sql.raw(`${keep}, suspended, VALUES(suspended))`),
      },
    });
  }
  return rows.length;
}

export async function setCapability(userId: number, capability: string, ok: boolean, detail: string) {
  await getDb().insert(providerCapabilities).values({ userId, provider: "tushare", capability, ok, detail: detail.slice(0, 240), checkedAt: Date.now() }).onDuplicateKeyUpdate({ set: { ok, detail: detail.slice(0, 240), checkedAt: Date.now() } });
}

async function rememberNames(rows: { code: string; name: string }[], validFrom: string) {
  if (!rows.length) return;
  for (let i = 0; i < rows.length; i += 400) {
    const chunk = rows.slice(i, i + 400);
    await getDb().insert(nameHistory).values(chunk.map((row) => ({ code: row.code, name: row.name, validFrom }))).onDuplicateKeyUpdate({ set: { name: sql`VALUES(name)` } });
  }
}

export async function syncTushareBasics(_userId: number, token: string) {
  const cache = mysqlTushareCache();
  const today = shDate(Date.now());
  let securitiesWritten = 0;
  for (const listStatus of ["L", "D", "P"]) {
    const result = await tushareQuery({ token, api: "stock_basic", params: { list_status: listStatus }, fields: "ts_code,name,industry,list_date,delist_date,list_status", cache });
    if (!result.ok) return { ok: false as const, message: result.message ?? result.fail };
    const parsed = result.data.map(fromStockBasicRow).filter((row): row is NonNullable<typeof row> => !!row);
    const existing = new Map((await getDb().select({ code: securities.code, industry: securities.industry }).from(securities)).map((row) => [row.code, row.industry]));
    const values = parsed.map((row) => ({
      code: row.code, name: row.name || row.code, exchange: row.code.slice(-2), board: boardOf(row.code),
      industry: nextIndustry(existing.get(row.code), resolveIndustry(row.industry)),
      listDate: row.listDate, delistDate: row.delistDate, updatedAt: Date.now(),
    }));
    for (let i = 0; i < values.length; i += 400) {
      const chunk = values.slice(i, i + 400);
      await getDb().insert(securities).values(chunk).onDuplicateKeyUpdate({
        set: {
          name: sql`VALUES(name)`,
          industry: sql`IF(VALUES(industry) = '未知', industry, VALUES(industry))`,
          listDate: sql`COALESCE(VALUES(list_date), list_date)`,
          delistDate: sql`COALESCE(VALUES(delist_date), delist_date)`,
          updatedAt: Date.now(),
        },
      });
    }
    await rememberNames(parsed.map((row) => ({ code: row.code, name: row.name })), today);
    securitiesWritten += parsed.length;
  }
  const calendar = await tushareQuery({ token, api: "trade_cal", params: { exchange: "SSE", start_date: "20180101", end_date: dateToYmd(addCalendarDays(today, 60)) }, fields: "cal_date,is_open", cache });
  if (!calendar.ok) return { ok: false as const, message: calendar.message ?? calendar.fail };
  const dates = calendar.data.map(fromTradeCalRow).filter((date): date is string => !!date);
  for (let i = 0; i < dates.length; i += 500) {
    const chunk = dates.slice(i, i + 500).map((date) => ({ date }));
    if (chunk.length) await getDb().insert(tradingDays).values(chunk).onDuplicateKeyUpdate({ set: { date: sql`${tradingDays.date}` } });
  }
  return { ok: true as const, securities: securitiesWritten, tradingDays: dates.length };
}

export async function syncTushareMarket(userId: number, token: string, dates: string[]) {
  const cache = mysqlTushareCache();
  let bars = 0;
  let auctionRows = 0;
  let auctionDenied = false;
  for (const date of dates) {
    await touchHeartbeat();
    const daily = await tushareQuery({ token, api: "daily", params: { trade_date: dateToYmd(date) }, fields: "ts_code,trade_date,open,high,low,close,pre_close,vol,amount", cache });
    if (!daily.ok) return { ok: false as const, message: `${date} ${daily.message ?? daily.fail}`, bars, auctionRows, auctionDenied };
    const planned = planBarWrites(daily.data.map(fromDailyRow).filter((row): row is NonNullable<typeof row> => !!row).map((row) => ({ ...row, complete: true })), Date.now());
    bars += await upsertDailyBars(planned.upserts, "tushare");
    // One permission refusal is enough for the whole run; asking again per day only burns quota.
    if (auctionDenied) continue;
    const auctionStarted = Date.now();
    const auction = await fetchTushareOpeningAuction(token, date, cache);
    if (!auction.ok) {
      if (auction.permission) {
        auctionDenied = true;
        await setCapability(userId, "auction", false, auction.message);
        continue;
      }
      continue; // keep daily bars; a single day's auction error must not abort the rest
    }
    await setCapability(userId, "auction", true, `${date} ${auction.api} ${auction.rows.length} 行`);
    const written = await writeTushareAuctionSnapshot({ date, rows: auction.rows, api: auction.api, capturedAt: tushareHistCapturedAt(date), late: false, startedAt: auctionStarted });
    auctionRows += written.got;
  }
  return { ok: true as const, bars, auctionRows, auctionDenied };
}

export function financeBackfillOrder(codes: string[], have: ReadonlySet<string>, limit: number): string[] {
  const missing = codes.filter((code) => !have.has(code));
  return (missing.length ? missing : codes).slice(0, Math.max(0, limit));
}

/** One entry per security that was queried. The sum is `fina_indicator` rows, not stocks. */
export function financeWriteTotals(writtenRows: readonly number[]): { stocks: number; rows: number } {
  return { stocks: writtenRows.length, rows: writtenRows.reduce((sum, count) => sum + count, 0) };
}

async function writeFinance(token: string, code: string, cache: TushareCache) {
  const result = await tushareQuery({ token, api: "fina_indicator", params: { ts_code: code }, fields: "ts_code,ann_date,end_date,roe,netprofit_yoy,or_yoy,netprofit_margin,debt_to_assets", cache });
  if (!result.ok) return result;
  const rows = result.data.map(fromFinanceRow).filter((row): row is NonNullable<typeof row> => !!row);
  if (rows.length) {
    await getDb().insert(finance).values(rows.map((row) => ({ ...row, annDateExact: true, fetchedAt: Date.now() }))).onDuplicateKeyUpdate({ set: { annDate: sql`VALUES(ann_date)`, roe: sql`VALUES(roe)`, yoyProfit: sql`VALUES(yoy_profit)`, yoyRevenue: sql`VALUES(yoy_revenue)`, netMargin: sql`VALUES(net_margin)`, debtRatio: sql`VALUES(debt_ratio)`, fetchedAt: Date.now() } });
  }
  return { ok: true as const, written: rows.length };
}

export async function syncFinanceSlice(userId: number, token: string) {
  const cache = mysqlTushareCache();
  const codes = (await getDb().select({ code: securities.code }).from(securities).orderBy(asc(securities.code))).map((row) => row.code);
  if (!codes.length) return { ok: true as const, stocks: 0, rows: 0 };
  const buckets = Math.max(1, Math.ceil(codes.length / FINANCE_BATCH));
  const bucket = Math.floor(Date.now() / 86_400_000) % buckets;
  const slice = codes.slice(bucket * FINANCE_BATCH, bucket * FINANCE_BATCH + FINANCE_BATCH);
  const writtenRows: number[] = [];
  for (const code of slice) {
    await touchHeartbeat();
    const result = await writeFinance(token, code, cache);
    if (!result.ok) {
      if (result.fail === "PERMISSION") {
        await setCapability(userId, "finance", false, result.message ?? "财务接口无权限");
        return { ok: true as const, ...financeWriteTotals(writtenRows), message: result.message ?? "财务接口无权限" };
      }
      return { ok: false as const, message: `${code} ${result.message ?? result.fail}`, ...financeWriteTotals(writtenRows) };
    }
    writtenRows.push(result.written);
  }
  const totals = financeWriteTotals(writtenRows);
  await setCapability(userId, "finance", true, `本批 ${totals.stocks} 只，${totals.rows} 条`);
  return { ok: true as const, ...totals };
}

export async function backfillFinance(userId: number, token: string, limit = 40) {
  const cache = mysqlTushareCache();
  const codes = (await getDb().select({ code: securities.code }).from(securities).orderBy(asc(securities.code))).map((row) => row.code);
  const have = new Set((await getDb().select({ code: finance.code }).from(finance)).map((row) => row.code));
  const slice = financeBackfillOrder(codes, have, limit);
  const writtenRows: number[] = [];
  for (const code of slice) {
    await touchHeartbeat();
    const result = await writeFinance(token, code, cache);
    if (!result.ok) {
      if (result.fail === "PERMISSION") {
        await setCapability(userId, "finance", false, result.message ?? "财务接口无权限");
        return { ok: true as const, ...financeWriteTotals(writtenRows), message: result.message ?? "财务接口无权限" };
      }
      return { ok: false as const, message: `${code} ${result.message ?? result.fail}`, ...financeWriteTotals(writtenRows) };
    }
    writtenRows.push(result.written);
  }
  const totals = financeWriteTotals(writtenRows);
  if (slice.length) await setCapability(userId, "finance", true, `补齐 ${totals.stocks} 只，${totals.rows} 条`);
  return { ok: true as const, ...totals };
}

export async function ingestFuyaoDaily(userId: number, codes: string[], from: string, to: string, background: boolean) {
  const key = await readCredential(userId, background, "fuyao");
  if (!key) return { ok: false as const, message: "未配置扶摇密钥", bars: 0 };
  const { fuyaoContext, getDailyBars } = await import("./fuyao");
  const ctx = fuyaoContext(key);
  const start = shAt(from, "00:00:00");
  const end = shAt(to, "23:59:59");
  let bars = 0;
  for (const code of codes) {
    await touchHeartbeat();
    const result = await getDailyBars(ctx, code, start, end, "none");
    if (!result.ok) continue;
    const planned = planBarWrites(result.data.map((row) => ({ ...row, code, preClose: row.preClose ?? null, amount: row.amount ?? null, complete: true })), Date.now());
    bars += await upsertDailyBars(planned.upserts, "fuyao");
  }
  return { ok: true as const, bars };
}

export async function runEodIngest(userId: number, slot = "15:10") {
  const started = Date.now();
  const date = shDate(started);
  const token = await readCredential(userId, true, "tushare");
  const store = createStore();
  const days = await store.tradingDays(addCalendarDays(date, -10), date);
  const targets = days.filter((day) => day <= date).slice(-3);
  try {
    if (token) {
      const market = await syncTushareMarket(userId, token, targets.length ? targets : [date]);
      if (!market.ok) throw new Error(market.message);
      await logJob("eodIngest", date, slot, started, "ok", `Tushare 日线 ${market.bars}，竞价 ${market.auctionRows}${market.auctionDenied ? "；竞价权限不足，未回填历史竞价" : ""}`, userId);
      return;
    }
    const codes = (await getDb().select({ code: securities.code }).from(securities).limit(800)).map((row) => row.code);
    const missing: string[] = [];
    for (const code of codes) if (!await store.bar(code, date)) missing.push(code);
    const result = await ingestFuyaoDaily(userId, missing.slice(0, 400), date, date, true);
    if (!result.ok) throw new Error(result.message);
    await logJob("eodIngest", date, slot, started, "ok", `扶摇日线 ${result.bars}，待补 ${missing.length}`, userId);
  } catch (error) {
    await logJob("eodIngest", date, slot, started, "failed", error instanceof Error ? error.message : "收盘入库失败", userId);
  }
}

export async function confirmOpens(userId: number, asOf = Date.now()) {
  const date = shDate(asOf);
  const db = getDb();
  const official = await db.select().from(runs).where(and(eq(runs.userId, userId), eq(runs.date, date), eq(runs.official, true)));
  const store = createStore();
  const calendar = await store.tradingDays("1990-01-01", date);
  let filled = 0;
  let unfilled = 0;
  for (const run of official) {
    const [config, chosen, auction, names] = await Promise.all([
      effectiveConfig(userId, run.strategyId),
      db.select().from(picks).where(eq(picks.runId, run.runId)),
      store.auction(date, { asOf, stage: "final", allowLate: false }),
      db.select().from(securities),
    ]);
    const byCode = new Map(names.map((row) => [row.code, row]));
    for (const pick of chosen) {
      const [existing] = await db.select({ status: settlements.status }).from(settlements).where(and(eq(settlements.runId, run.runId), eq(settlements.code, pick.code))).limit(1);
      if (existing && existing.status !== "nodata") continue;
      const security = byCode.get(pick.code);
      const snap = auction.find((row) => row.code === pick.code);
      const name = (await store.nameOn(pick.code, date)) ?? snap?.name ?? security?.name ?? pick.code;
      const bar = await store.bar(pick.code, date);
      const open = snap?.price ?? bar?.open ?? null;
      const blocked = !(pick.weight > 0);
      const decision = blocked ? { status: "unfilled" as const, reason: "NO_ENTRY_BREAKER" } : evaluateOpenFill({
        code: pick.code, name, preClose: snap?.preClose ?? bar?.preClose ?? null, open, auctionAmount: snap?.amount ?? bar?.amount ?? null,
        listedTradingDays: listedTradingDays(security?.listDate, date, calendar),
        notional: config.capital * pick.weight,
        config,
      });
      const row = {
        runId: run.runId, code: pick.code, userId, tradeDate: date,
        status: decision.status === "filled" ? "filled" : "unfilled",
        noBuyReason: decision.status === "unfilled" ? decision.reason : null,
        buyPx: decision.status === "filled" ? decision.buyPx : open,
        shares: decision.status === "filled" ? decision.shares : null,
        notional: decision.status === "filled" ? decision.notional : null,
        delayedDays: 0, updatedAt: Date.now(),
        detail: JSON.stringify(decision),
      };
      await db.insert(settlements).values(row).onDuplicateKeyUpdate({ set: row });
      if (decision.status === "filled") filled += 1; else unfilled += 1;
    }
  }
  return { runs: official.length, filled, unfilled };
}

export async function settleOpenPositions(userId: number, asOf = Date.now()) {
  const db = getDb();
  const asOfDate = shDate(asOf);
  const sessionComplete = shHMS(asOf) >= "15:00:00";
  const open = await db.select().from(settlements).where(and(eq(settlements.userId, userId)));
  const pending = open.filter((row) => row.status === "filled" || row.status === "deferred" || row.status === "nodata");
  const store = createStore();
  let settled = 0;
  for (const row of pending) {
    if (!row.buyPx || !row.shares) continue;
    const [security] = await db.select().from(securities).where(eq(securities.code, row.code)).limit(1);
    const name = (await store.nameOn(row.code, row.tradeDate)) ?? security?.name ?? row.code;
    const days = (await store.tradingDays(row.tradeDate, asOfDate)).filter((day) => day > row.tradeDate).slice(0, 12);
    const bars = new Map<string, PriceBar>();
    for (const day of days) {
      const bar = await store.bar(row.code, day);
      if (bar) bars.set(day, { ...bar, complete: true });
    }
    const result = settlePosition({
      code: row.code, isST: isStName(name), buyPx: row.buyPx, shares: row.shares, auctionAmount: row.notional ?? row.buyPx * row.shares,
      cost: (await effectiveConfig(userId, "b0")).cost, tradingDaysAfter: days, bars, asOfDate, sessionComplete,
    });
    await db.update(settlements).set({
      status: result.status, sellPx: result.sellPx, sellDate: result.sellDate, delayedDays: result.delayedDays,
      grossRet: result.grossRet, netRet: result.netRet, costBuy: result.costBuy, costSell: result.costSell,
      detail: result.reason ?? row.detail, updatedAt: Date.now(),
    }).where(and(eq(settlements.runId, row.runId), eq(settlements.code, row.code)));
    if (result.status === "settled") settled += 1;
  }
  return { pending: pending.length, settled };
}

async function logDecision(userId: number, kind: string, detail: string) {
  await getDb().insert(iterationLogs).values({ userId, at: Date.now(), kind, detail: detail.slice(0, 65000) });
}

export async function researchSettingsOf(userId: number) {
  const [row] = await getDb().select().from(researchSettings).where(eq(researchSettings.userId, userId)).limit(1);
  return row ? { ...row, auctionPrimary: parseAuctionPrimary(row.auctionPrimary) } : { userId, activeStrategy: "b0" as StrategyId, autoPromote: false, maxDrawdownLimit: -0.2, minOosTrades: 20, auctionPrimary: DEFAULT_AUCTION_PRIMARY, updatedAt: Date.now() };
}

/**
 * Public settings write. Does NOT accept activeStrategy — that alias may only move through
 * the independent human approve action (promoteLatest) or rollback.
 */
export async function saveResearchSettings(userId: number, patch: Partial<{ autoPromote: boolean; maxDrawdownLimit: number; minOosTrades: number; auctionPrimary: AuctionPrimary }> & { activeStrategy?: StrategyId }) {
  if (patch.activeStrategy != null) {
    throw new Error("不能通过设置接口直接改 activeStrategy。请对 promotion_pending 提案使用「确认并设为默认」（人工批准）。");
  }
  // Auto official promotion is hard-closed.
  const safePatch = { ...patch };
  delete (safePatch as { activeStrategy?: StrategyId }).activeStrategy;
  if (safePatch.autoPromote === true) {
    safePatch.autoPromote = false;
    await logDecision(userId, "auto_promote_blocked", canAutoPromoteToOfficial().reason);
  }
  const current = await researchSettingsOf(userId);
  const next = { ...current, ...safePatch, userId, updatedAt: Date.now(), autoPromote: false, activeStrategy: current.activeStrategy };
  const auctionPrimary = parseAuctionPrimary(next.auctionPrimary);
  const stored = { ...next, auctionPrimary, autoPromote: false };
  await getDb().insert(researchSettings).values(stored).onDuplicateKeyUpdate({ set: { autoPromote: stored.autoPromote, maxDrawdownLimit: stored.maxDrawdownLimit, minOosTrades: stored.minOosTrades, auctionPrimary: stored.auctionPrimary, updatedAt: stored.updatedAt } });
  await logDecision(userId, "settings", JSON.stringify({ ...safePatch, autoPromote: false }));
  return stored;
}

/** Internal: only promoteLatest / rollbackPromotion may flip the official alias. */
async function setActiveStrategyAlias(userId: number, nextActive: StrategyId) {
  const current = await researchSettingsOf(userId);
  const stored = { ...current, userId, activeStrategy: nextActive, autoPromote: false, updatedAt: Date.now() };
  const auctionPrimary = parseAuctionPrimary(stored.auctionPrimary);
  const row = { ...stored, auctionPrimary };
  await getDb().insert(researchSettings).values(row).onDuplicateKeyUpdate({ set: { activeStrategy: row.activeStrategy, autoPromote: false, updatedAt: row.updatedAt } });
  await logDecision(userId, "active_strategy_alias", JSON.stringify({ from: current.activeStrategy, to: nextActive }));
  return row;
}

async function buildResearch(userId: number): Promise<{
  days: ResearchDay[];
  note: string;
  testDates: string[];
  pitAudit: ResearchPitAudit;
}> {
  const store = createStore();
  const today = shDate(Date.now());
  const calendar = (await store.tradingDays(addCalendarDays(today, -180), today)).filter((day) => day < today).slice(-48);
  const listed = new Map((await store.universe()).map((row) => [row.code, row]));
  const perDay: { date: string; codes: string[] }[] = [];
  const snapshots = new Map<string, Awaited<ReturnType<typeof store.auction>>>();
  const pitAuctions: { date: string; code: string; capturedAt: number }[] = [];
  for (const date of calendar) {
    const rows = (await store.auction(date, { asOf: shAt(date, "23:59:59"), stage: "final", allowLate: false }))
      .filter((row) => listedOn(listed.get(row.code)?.listDate, listed.get(row.code)?.delistDate, date))
      .sort((a, b) => (b.amount ?? 0) - (a.amount ?? 0));
    snapshots.set(date, rows);
    perDay.push({ date, codes: rows.slice(0, 80).map((row) => row.code) });
    for (const row of rows.slice(0, 80)) {
      pitAuctions.push({ date, code: row.code, capturedAt: row.capturedAt });
    }
  }
  const cost = (await effectiveConfig(userId, "q1")).cost;
  const picked = await getDb().select({ code: picks.code, date: runs.date }).from(picks).innerJoin(runs, eq(picks.runId, runs.runId)).where(and(eq(runs.userId, userId), eq(runs.official, true)));
  const calendarSet = new Set(calendar);
  const universe = selectResearchUniverse(perDay.map((day) => day.codes), picked.filter((row) => calendarSet.has(row.date)).map((row) => row.code), RESEARCH_CAP);
  const allowed = new Set(universe.codes);
  const histories = new Map<string, Awaited<ReturnType<typeof store.bars>>>();
  for (const code of allowed) histories.set(code, await store.bars(code, { endExclusive: today, n: 80 }));
  const barDates = new Set<string>();
  const days: ResearchDay[] = [];
  for (let index = 0; index < calendar.length - 1; index++) {
    const date = calendar[index]!;
    const exitDate = calendar[index + 1]!;
    const rows = [];
    for (const snap of snapshots.get(date) ?? []) {
      if (!allowed.has(snap.code)) continue;
      const history = histories.get(snap.code) ?? [];
      const past = history.filter((bar) => bar.date < date);
      for (const bar of past) barDates.add(bar.date);
      const exit = history.find((bar) => bar.date === exitDate);
      const security = listed.get(snap.code);
      const stName = snap.name ?? security?.name ?? "";
      const blocked = snap.price && snap.preClose ? isAtLimitUp(snap.price, snap.preClose, ruleFor(snap.code, isStName(stName), listedTradingDays(security?.listDate, date, calendar))) : false;
      const locked = exit?.preClose ? isAtLimitDown(exit.high, exit.preClose, ruleFor(snap.code, isStName(security?.name ?? ""), 999)) : false;
      let fwdNet: number | null = null;
      let fill: import("./iteration").ResearchFill | undefined;
      if (!blocked && !locked && snap.price && exit && exit.close > 0 && (exit.volume ?? 0) > 0) {
        // Label and ticks share one sell-ref rule (no buy-auction / 100_000 fallback).
        const labeled = buildResearchFillAndLabel({
          buyPx: snap.price,
          sellPx: exit.close,
          buyAuctionAmount: snap.amount,
          sellBarAmount: exit.amount,
          exitDate,
          cost,
        });
        fwdNet = labeled.fwdNet;
        fill = labeled.fill;
      }
      rows.push({
        code: snap.code,
        industry: security?.industry ?? "未知",
        factors: offlineQ1Features(snap, past),
        fwdNet,
        fill,
      });
    }
    if (rows.length) days.push({ date, rows });
  }
  // Cap bar-date PIT samples (unique dates) — do not invent available_time.
  const barDateList = [...barDates].sort().slice(-48);
  const pitAudit = auditResearchPitReads({
    auctions: pitAuctions.filter((a) => allowed.has(a.code)),
    barDatesWithoutAvailableTime: barDateList,
    // Research panel always reads current securities.industry + name heuristics without name_history as-of.
    usedCurrentIndustry: true,
    usedStNameWithoutHistory: true,
    financeRows: [],
  });
  const withAuction = perDay.filter((day) => day.codes.length).length;
  const gap = withAuction < calendar.length ? `近 ${calendar.length} 个交易日里只有 ${withAuction} 天有 09:25 竞价快照；没有快照的日子不能研究。开通 Tushare 集合竞价权限后同步可回填，否则靠每天自动采集积累。` : "";
  const pitNote = pitAudit.evidence === "insufficient"
    ? `PIT：研究路径存在不可验证范围（行业／ST／日线 available_time 等），详见 pitAudit；未改正式 09:26。`
    : "";
  return {
    days,
    testDates: days.map((day) => day.date),
    note: `${gap}${pitNote}研究股票池按竞价额出现次数截取至 ${RESEARCH_CAP} 只，并并入窗口内实际入选的 ${universe.addedFromPicks.length} 只。这是抽样，不是全市场重跑。`,
    pitAudit,
  };
}

export async function runIteration(userId: number, slot = "20:30") {
  const started = Date.now();
  const date = shDate(started);
  const settings = await researchSettingsOf(userId);
  try {
    const research = await buildResearch(userId);
    const current = await effectiveConfig(userId, "q1");
    const walked = runWalkForward(research.days, { topK: current.topK, minScoreQuantile: current.minScoreQuantile, weights: current.factorWeights });
    if ("status" in walked) {
      await logDecision(userId, "insufficient", JSON.stringify({ reasons: walked.reasons, note: research.note }));
      await logJob("iterate", date, slot, started, "ok", [...walked.reasons, research.note.split("研究股票池")[0]].filter(Boolean).join("；"), userId);
      return;
    }
    const store = createStore();
    const baselineTrades: number[] = [];
    const active = settings.activeStrategy;
    const activeConfig = await effectiveConfig(userId, active);
    const sampleDates = research.days.slice(-Math.max(walked.proposed.days, 1)).map((day) => day.date);
    for (const sampleDate of sampleDates) {
      const capturedAt = await store.latestCapture(sampleDate, "final", shAt(sampleDate, "23:59:59"), false);
      if (!capturedAt) continue;
      const decision = await decide(pitGuard(store, capturedAt, sampleDate), sampleDate, capturedAt, active, activeConfig, false, false);
      const panel = research.days.find((day) => day.date === sampleDate);
      for (const target of decision.targets) {
        const label = panel?.rows.find((row) => row.code === target.code)?.fwdNet;
        if (label != null) baselineTrades.push(label);
      }
    }
    const panelBaseline = { avgNet: walked.reference.avgNet, maxDD: walked.reference.maxDD, trades: walked.reference.trades };
    const decideBaseline = baselineTrades.length ? {
      avgNet: baselineTrades.reduce((sum, value) => sum + value, 0) / baselineTrades.length,
      maxDD: walked.reference.maxDD,
      trades: baselineTrades.length,
    } : null;
    const baseline = decideBaseline && decideBaseline.trades >= settings.minOosTrades ? decideBaseline : panelBaseline;
    const verdict = assessPromotion({
      proposed: { avgNet: walked.proposed.avgNet, maxDD: walked.proposed.maxDD, trades: walked.proposed.trades },
      baseline, minTrades: settings.minOosTrades, maxDrawdownLimit: settings.maxDrawdownLimit, activeStrategy: active,
    });
    const proposedConfig = strategyConfigSchema.parse({
      ...current, id: "q1", topK: walked.params.topK, minScoreQuantile: walked.params.minScoreQuantile,
      factorWeights: walked.weights, coldStartPrior: walked.coldStart,
    });
    // Shadow admission from real research.days + walked OOS (report §10.2).
    // Missing ticks / insufficient folds → evidence insufficient → shadow blocked (no invented P&L).
    // Diagnostic B0 影子重跑 is separate and is not gated here. Never fail the whole iteration for this.
    let shadowAdmission: { ok: boolean; reason: string; evidenceNotes?: string[]; validationOk?: boolean; falsificationOk?: boolean } = {
      ok: false,
      reason: "shadow 准入未执行",
    };
    try {
      // Build ticks from research panel fills only — never invent blocked/missing-price trades
      // or sellRef from buy auction amount.
      const researchTicks = ticksFromResearchBook(
        research.days,
        walked.weights,
        walked.params.topK,
        walked.params.minScoreQuantile,
      );
      const evaluated = evaluateIterationShadowAdmission({
        days: research.days,
        walked,
        cost: current.cost,
        store,
        reference: { topK: current.topK, minScoreQuantile: current.minScoreQuantile, weights: current.factorWeights },
        ledger: defaultResearchLedger(),
        hypothesis: `Q1 自迭代候选 topK=${walked.params.topK} q=${walked.params.minScoreQuantile}`,
        author: `iteration:${userId}`,
        data_snapshot_id: `research:${research.days[0]?.date ?? "none"}→${research.days.at(-1)?.date ?? "none"}`,
        ticks: researchTicks.ticks.length ? researchTicks.ticks : undefined,
        // PIT quality failure independently rejects candidate shadow (not diagnostic B0).
        pitAudit: research.pitAudit,
      });
      shadowAdmission = {
        ok: evaluated.ok,
        reason: evaluated.reason,
        evidenceNotes: [
          ...researchTicks.notes,
          ...(researchTicks.evidence === "insufficient" ? ["研究 ticks 证据不足：禁止为过 shadow 编造成交"] : []),
          ...evaluated.evidenceNotes,
        ],
        validationOk: evaluated.validation.ok,
        falsificationOk: evaluated.falsification.ok,
      };
    } catch (shadowErr) {
      shadowAdmission = {
        ok: false,
        reason: `shadow 准入评估异常（不中断自迭代）：${shadowErr instanceof Error ? shadowErr.message : String(shadowErr)}`,
      };
    }
    // Factor evaluation on the same research.days panel (report Stage 2). Not factor mining.
    let factorEvalSummary: ReturnType<typeof evaluateFactorsOnResearchDays> | { ok: false; evidence: "insufficient"; reasons: string[] } = {
      ok: false,
      evidence: "insufficient",
      reasons: ["因子评估未执行"],
    };
    let factorEvalLedgerId: string | null = null;
    try {
      const factorEval = evaluateFactorsOnResearchDays(research.days);
      factorEvalSummary = {
        ...factorEval,
        reasons: [...factorEval.reasons, ...formatResearchPitAuditLines(research.pitAudit)],
      };
      try {
        factorEvalLedgerId = appendFactorEvalToLedger(defaultResearchLedger(), factorEvalSummary, {
          author: `iteration:${userId}`,
          data_snapshot_id: `research:${research.days[0]?.date ?? "none"}→${research.days.at(-1)?.date ?? "none"}`,
        }).experiment_id;
      } catch {
        // Ledger failure must not abort iteration; keep eval in summary.
        factorEvalLedgerId = null;
      }
    } catch (evalErr) {
      factorEvalSummary = {
        ok: false,
        evidence: "insufficient",
        reasons: [
          `因子评估异常（不中断自迭代）：${evalErr instanceof Error ? evalErr.message : String(evalErr)}`,
          ...formatResearchPitAuditLines(research.pitAudit),
        ],
      };
    }
    const summary = {
      verdict, walked: { folds: walked.folds, params: walked.params, weights: walked.weights, dropped: walked.dropped, coldStart: walked.coldStart, rankIc: walked.rankIc, proposed: walked.proposed, reference: walked.reference, reasons: walked.reasons },
      baselineSource: decideBaseline && decideBaseline.trades >= settings.minOosTrades ? "active-strategy-labels" : "panel-current-q1",
      note: research.note, previousActive: active, previousConfig: current,
      shadowAdmission,
      factorEval: factorEvalSummary,
      factorEvalLedgerId,
      pitAudit: research.pitAudit,
      featureParityNote: "在线/离线 Q1 特征共享 q1RawFactors，不是两套独立算法对账",
    };
    // OOS gate may still produce promotion_pending for human review, but shadow tracking is blocked when admission fails.
    const status = verdict.ok ? PROMOTION_PENDING_STATUS : "rejected";
    const decisionNote = !verdict.ok
      ? verdict.reasons.join("；")
      : [
        "样本外约束通过，进入 PROMOTION_PENDING，等待人工批准",
        shadowAdmission.ok ? "shadow 准入通过" : `shadow 准入拒绝：${shadowAdmission.reason}`,
      ].join("；");
    await getDb().insert(strategyProposals).values({
      userId, strategyId: "q1", status, baseVersion: current.version, configJson: JSON.stringify(proposedConfig),
      summaryJson: JSON.stringify(summary), createdAt: Date.now(), decisionNote,
    });
    await logDecision(userId, verdict.ok ? PROMOTION_PENDING_STATUS : "guardrail", JSON.stringify({ reasons: verdict.reasons, rankIc: walked.rankIc, proposed: walked.proposed, baseline, shadowAdmission: summary.shadowAdmission }));
    if (verdict.ok && !shadowAdmission.ok) {
      await logDecision(userId, "shadow_admission_blocked", shadowAdmission.reason);
    }
    // Auto official promotion is closed for every strategy family (including Q1).
    if (verdict.ok) {
      await logDecision(userId, "auto_promote_blocked", canAutoPromoteToOfficial().reason);
    }
    await logJob("iterate", date, slot, started, "ok", verdict.ok ? `已生成 promotion_pending 提案（需人工批准，不自动切 official；shadow=${shadowAdmission.ok ? "allowed" : "blocked"}）` : `未提升：${verdict.reasons.join("；") || "对照未战胜"}`, userId);
  } catch (error) {
    const message = error instanceof Error ? error.message : "自迭代失败";
    await logDecision(userId, "error", message);
    await logJob("iterate", date, slot, started, "failed", message, userId);
  }
}

async function latestApprovableProposal(userId: number) {
  const rows = await getDb().select().from(strategyProposals).where(eq(strategyProposals.userId, userId)).orderBy(desc(strategyProposals.id)).limit(30);
  return rows.find((row) => isHumanApprovableStatus(row.status)) ?? null;
}

/** Independent human approval action: PROMOTION_PENDING → Champion alias. Family name does not block. */
export async function promoteLatest(userId: number, note: string) {
  const proposal = await latestApprovableProposal(userId);
  if (!proposal?.configJson) throw new Error("没有 promotion_pending（或遗留 pending）的策略提案");
  const gate = canPromoteToOfficial(proposal);
  if (!gate.ok) throw new Error(gate.reason);
  const family = (proposal.strategyId === "b0" || proposal.strategyId === "q1" ? proposal.strategyId : null) as StrategyId | null;
  if (!family) throw new Error(`未知策略家族 ${proposal.strategyId}`);
  const config = strategyConfigSchema.parse(JSON.parse(proposal.configJson)) as StrategyConfig;
  const previousActive = await activeStrategy(userId);
  const previousFamilyConfig = await effectiveConfig(userId, family);
  // Human approval writes that family's config and points the official alias (activeStrategy) at it — including Q1.
  const saved = await replaceConfig(userId, family, { ...config, id: family }, note);
  await setActiveStrategyAlias(userId, family);
  const summary = JSON.parse(proposal.summaryJson) as Record<string, unknown>;
  summary.previousActive = previousActive;
  summary.previousConfig = summary.previousConfig ?? previousFamilyConfig;
  summary.promotedVersion = saved.version;
  summary.promotedFamily = family;
  summary.activeStrategy = family;
  await getDb().update(strategyProposals).set({ status: "promoted", proposedVersion: saved.version, decidedAt: Date.now(), decisionNote: note, summaryJson: JSON.stringify(summary) }).where(eq(strategyProposals.id, proposal.id));
  await logDecision(userId, "promoted", `${note}：${family.toUpperCase()} ${currentVersion(saved.version)}；activeStrategy ${previousActive} → ${family}`);
  return saved;
}

function currentVersion(version: string) { return version; }

export async function rejectLatest(userId: number, note: string) {
  const proposal = await latestApprovableProposal(userId);
  if (!proposal) throw new Error("没有 promotion_pending（或遗留 pending）的策略提案");
  await getDb().update(strategyProposals).set({ status: "rejected", decidedAt: Date.now(), decisionNote: note }).where(eq(strategyProposals.id, proposal.id));
  await logDecision(userId, "rejected", note);
  return { ok: true };
}

export async function rollbackPromotion(userId: number) {
  const [proposal] = await getDb().select().from(strategyProposals).where(and(eq(strategyProposals.userId, userId), eq(strategyProposals.status, "promoted"))).orderBy(desc(strategyProposals.id)).limit(1);
  if (!proposal) throw new Error("没有可回滚的已提升版本");
  const summary = JSON.parse(proposal.summaryJson) as { previousConfig?: StrategyConfig; previousActive?: StrategyId };
  if (!summary.previousConfig) throw new Error("该版本没有保存提升前配置，不能回滚");
  const strategyId = (proposal.strategyId === "b0" || proposal.strategyId === "q1" ? proposal.strategyId : "b0") as StrategyId;
  const restored = await replaceConfig(userId, strategyId, strategyConfigSchema.parse(summary.previousConfig), "回滚已提升版本");
  const previousActive = summary.previousActive === "b0" || summary.previousActive === "q1"
    ? summary.previousActive
    : await activeStrategy(userId);
  await setActiveStrategyAlias(userId, previousActive);
  await getDb().update(strategyProposals).set({ status: "rolled_back", decidedAt: Date.now(), decisionNote: `已回滚，${strategyId.toUpperCase()} 恢复为 ${restored.version}` }).where(eq(strategyProposals.id, proposal.id));
  await logDecision(userId, "rolled_back", `${strategyId.toUpperCase()} ${restored.version}；activeStrategy=${previousActive}`);
  return { version: restored.version, activeStrategy: previousActive };
}

export async function runTushareSync(userId: number, slot = "20:30", opts?: { token?: string; startedAt?: number; logRunning?: boolean }) {
  const started = opts?.startedAt ?? Date.now();
  const date = shDate(started);
  const token = opts?.token ?? await readCredential(userId, true, "tushare");
  if (!token) {
    await logJob("tushareSync", date, slot, started, "failed", opts?.token === undefined ? "未允许后台使用 Tushare 令牌" : "请先配置 Tushare 令牌", userId);
    return { ok: false as const, message: "未配置 Tushare 令牌" };
  }
  if (opts?.logRunning !== false) {
    await logJob("tushareSync", date, slot, started, "running", "同步进行中：证券/日历、近端日线、财务切片、B0 估值/连板/公告预取", userId);
  }
  try {
    const basics = await syncTushareBasics(userId, token);
    if (!basics.ok) throw new Error(basics.message);
    const days = (await createStore().tradingDays(addCalendarDays(date, -12), date)).slice(-3);
    const market = await syncTushareMarket(userId, token, days);
    if (!market.ok) throw new Error(market.message);
    const financeResult = await syncFinanceSlice(userId, token);
    if (!financeResult.ok) throw new Error(financeResult.message);
    const aux = await prefetchB0Aux(userId, { tradingLookback: 20, announcementLookbackDays: 14, forceToday: true, token });
    if (!aux.ok) throw new Error(aux.message);
    const detail = `证券 ${basics.securities}，日历 ${basics.tradingDays}，日线 ${market.bars}，竞价 ${market.auctionRows}，财务 ${financeResult.stocks} 只 / ${financeResult.rows} 条；B0 预取 ${aux.message}${market.auctionDenied ? "；竞价权限不足，未回填历史竞价" : ""}`;
    await logJob("tushareSync", date, slot, started, "ok", detail, userId);
    return { ok: true as const, message: detail, securities: basics.securities, tradingDays: basics.tradingDays, aux };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Tushare 同步失败";
    await logJob("tushareSync", date, slot, started, "failed", message, userId);
    return { ok: false as const, message };
  }
}

export async function coverage(userId: number) {
  const db = getDb();
  const [bars, named, financeRows, auction] = await Promise.all([
    db.select({ n: sql<number>`count(*)` }).from(dailyBars),
    db.select({ n: sql<number>`sum(industry <> '未知')` }).from(securities),
    db.select({ n: sql<number>`count(*)` }).from(finance),
    db.select().from(providerCapabilities).where(and(eq(providerCapabilities.userId, userId), eq(providerCapabilities.provider, "tushare"))),
  ]);
  return { completeBars: Number(bars[0]?.n ?? 0), mappedIndustries: Number(named[0]?.n ?? 0), financeRows: Number(financeRows[0]?.n ?? 0), capabilities: auction };
}

/** Daily bars from Tushare `daily`, one call per trading day, newest first so the strategy's 60-day window fills first. */
export async function backfillDailyBars(userId: number, token: string, dates: string[]) {
  const started = Date.now(); const today = shDate(started); const slot = `bars-${started}`;
  const ordered = [...dates].sort().reverse();
  let bars = 0; let done = 0;
  await logJob("barsBackfill", today, slot, started, "running", `回填日线 0/${ordered.length} 天`, userId);
  try {
    for (let i = 0; i < ordered.length; i += 10) {
      const result = await syncTushareMarket(userId, token, ordered.slice(i, i + 10));
      if (!result.ok) throw new Error(result.message);
      bars += result.bars; done = Math.min(ordered.length, i + 10);
      await logJob("barsBackfill", today, slot, started, "running", `回填日线 ${done}/${ordered.length} 天，写入 ${bars} 条`, userId);
    }
    await logJob("barsBackfill", today, slot, started, "ok", `回填日线 ${done}/${ordered.length} 天（${ordered.at(-1) ?? "-"} → ${ordered[0] ?? "-"}），写入 ${bars} 条`, userId);
    return { ok: true as const, days: done, bars };
  } catch (error) {
    const message = error instanceof Error ? error.message : "回填失败";
    await logJob("barsBackfill", today, slot, started, "failed", `回填日线 ${done}/${ordered.length} 天后失败：${message}`, userId);
    return { ok: false as const, days: done, bars, message };
  }
}

/** Force-refresh daily_basic (turnover_rate, pe, pe_ttm, total_mv) so the backtest can apply the T-1 liquidity and loss filters. */
export async function backfillDailyBasics(userId: number, token: string, dates: string[]) {
  const started = Date.now(); const today = shDate(started); const slot = `basics-${started}`;
  const ordered = [...dates].sort();
  await logJob("basicsBackfill", today, slot, started, "running", `回填估值 0/${ordered.length} 天`, userId);
  try {
    const result = await syncDailyBasics(token, ordered, mysqlTushareCache(), true);
    if (result.denied || result.message) {
      await logJob("basicsBackfill", today, slot, started, result.dates ? "partial" : "failed", `回填估值 ${result.dates}/${ordered.length} 天，写入 ${result.rows} 行。${result.message ?? "权限不足"}`, userId);
      return { ok: false as const, days: result.dates, rows: result.rows, message: result.message };
    }
    await logJob("basicsBackfill", today, slot, started, "ok", `回填估值 ${result.dates}/${ordered.length} 天（${ordered[0] ?? "-"} → ${ordered.at(-1) ?? "-"}），写入 ${result.rows} 行。含换手、PE、PE_TTM、总市值。`, userId);
    return { ok: true as const, days: result.dates, rows: result.rows };
  } catch (error) {
    const message = error instanceof Error ? error.message : "回填估值失败";
    await logJob("basicsBackfill", today, slot, started, "failed", message, userId);
    return { ok: false as const, days: 0, rows: 0, message };
  }
}

/** Backfill opening-auction prints for research (stk_auction_o, else stk_auction). Does not start official runs or rewrite them. */
export function summarizeAuctionBackfill(opts: { total: number; days: number; rows: number; empty: number; failed: string[]; from?: string; to?: string }): string {
  const fails = opts.failed.length ? `，失败 ${opts.failed.length} 天（${opts.failed.slice(0, 5).join("；")}${opts.failed.length > 5 ? "…" : ""}）` : "";
  return `回填竞价 ${opts.total} 天（${opts.from ?? "-"} → ${opts.to ?? "-"}），有数据 ${opts.days} 天、写入 ${opts.rows} 行、空档 ${opts.empty} 天${fails}。只追加 Tushare 快照（时点记为当日 09:25），采集耗时写入 ms，不改写已有行，也不重跑已有正式记录。`;
}

export async function backfillAuctions(userId: number, token: string, dates: string[]) {
  const started = Date.now(); const today = shDate(started); const slot = `auction-${started}`;
  const ordered = [...dates].sort();
  const cache = mysqlTushareCache();
  let days = 0; let rows = 0; let empty = 0; let denied = false;
  const failed: string[] = [];
  const progress = (done: number) => `回填竞价 ${done}/${ordered.length} 天，写入 ${rows} 行，空档 ${empty} 天，失败 ${failed.length} 天`;
  await logJob("auctionBackfill", today, slot, started, "running", `回填竞价 0/${ordered.length} 天`, userId);
  for (const date of ordered) {
    await touchHeartbeat();
    const dayStarted = Date.now();
    try {
      const auction = await fetchTushareOpeningAuction(token, date, cache);
      if (!auction.ok) {
        if (auction.permission) {
          denied = true;
          await setCapability(userId, "auction", false, auction.message);
          failed.push(`${date} ${auction.message}`);
          break;
        }
        failed.push(`${date} ${auction.message}`);
        await logJob("auctionBackfill", today, slot, started, "running", `${progress(days + empty + failed.length)}；最近失败 ${failed.at(-1)}`, userId);
        continue;
      }
      await setCapability(userId, "auction", true, `${date} ${auction.api} ${auction.rows.length} 行`);
      if (!auction.rows.length) empty++;
      else {
        const written = await writeTushareAuctionSnapshot({ date, rows: auction.rows, api: auction.api, capturedAt: tushareHistCapturedAt(date), late: false, startedAt: dayStarted });
        rows += written.got;
        days++;
      }
      const done = days + empty + failed.length;
      if (done % 10 === 0 || date === ordered.at(-1)) {
        await logJob("auctionBackfill", today, slot, started, "running", progress(done), userId);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "写入失败";
      failed.push(`${date} ${message.slice(0, 180)}`);
      await logJob("auctionBackfill", today, slot, started, "running", `${progress(days + empty + failed.length)}；最近失败 ${failed.at(-1)}`, userId);
    }
  }
  const detail = summarizeAuctionBackfill({ total: ordered.length, days, rows, empty, failed, from: ordered[0], to: ordered.at(-1) });
  const status = denied && !days ? "failed" : failed.length && !days ? "failed" : failed.length ? "partial" : "ok";
  await logJob("auctionBackfill", today, slot, started, status, detail, userId);
  return { ok: status !== "failed", days, rows, empty, failed, message: detail, denied, status };
}
