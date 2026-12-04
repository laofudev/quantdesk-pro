import { z } from "zod";
import { and, desc, eq, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { alerts, auctionCaptures, contrastPicks, contrastRuns, backtests, configHistory, iterationLogs, jobLogs, picks, runs, securities, settlements, strategyProposals, tradingDays } from "@db/schema";
import { IS_OPEN_SOURCE } from "@contracts/edition";
import { dateSchema, DEFAULT_CONFIGS, FACTOR_REGISTRY, overlapCodes, positionModeSchema, strategyIdSchema, type ContrastDayDTO, type RunDTO } from "@contracts/quant";
import type { StoreAuction } from "./quant/store";
import { authRouter } from "./auth-router";
import { createRouter, publicQuery, authedQuery, adminQuery } from "./middleware";
import { getDb } from "./queries/connection";
import { credentialStatus, deleteCredential, envCredential, loadCredentialRow, readCredential, restoreCredentialRow, saveCredential, setBackground } from "./quant/credentials";
import { captureAuction, effectiveConfig, logJob, officialSnapshotReadiness, runPipeline, syncCalendar, syncUniverse, updateConfig } from "./quant/services";
import { createStore } from "./quant/store";
import { alignBreaker, downRatio, exposureForMode, resolvePositionMode, skippedEntryNote } from "./quant/breaker";
import { loadOfficialRegime, platformRegimeCompare } from "./quant/alphax-regime";
import { b0AuctionRegime, displayVolRatio, fillVolumeRatio, marketState } from "./quant/strategy";
import { shAt, shDate, shHMS, sessionPhase } from "./quant/time";
import { fuyaoContext, fyGet, getDailyBars, getTradingDays, pickItems, recentProviderStats } from "./quant/fuyao";
import { queueBacktest } from "./quant/backtest";
import { backfillFinance, coverage, mysqlTushareCache, promoteLatest, rejectLatest, researchSettingsOf, rollbackPromotion, runIteration, runTushareSync, saveResearchSettings, setCapability } from "./quant/jobs";
import { runOpenCdSelect } from "./quant/open-cd-select";
import { summarizeSettlements } from "./quant/settle";
import { tushareQuery } from "./quant/tushare";
import { normalizeCode, ruleFor, limitPrices } from "./quant/board";
import { pinyin } from "pinyin-pro";

function openSourceBlocked(): never {
  throw new TRPCError({ code: "FORBIDDEN", message: "开源版不提供此功能" });
}

const inputDate = z.object({ date: dateSchema.optional() });
function safeJson(value: string | null) { if (!value) return null; try { return JSON.parse(value) as unknown; } catch { return null; } }
function providerFailure(fail: string | null | undefined, message?: string | null) {
  if (fail === "AUTH") return "密钥被拒绝，请核对后再试";
  if (fail === "RATE") return "上游限流，请稍后再试";
  if (fail === "TIMEOUT" || fail === "NETWORK") return "连不上数据源，请稍后再试";
  if (fail === "PERMISSION") return message ?? "当前令牌没有这项权限";
  return message ?? "连接失败";
}
async function verifyProvider(provider: "fuyao" | "tushare", key: string, userId: number) {
  if (provider === "fuyao") {
    const test = await getTradingDays(fuyaoContext(key));
    if (!test.ok) return { ok: false as const, fail: test.fail, message: providerFailure(test.fail, test.message), auction: null as boolean | null };
    if (test.data.length) await getDb().insert(tradingDays).values(test.data.map((date) => ({ date }))).onDuplicateKeyUpdate({ set: { date: sql`${tradingDays.date}` } });
    return { ok: true as const, fail: null, message: `交易日 ${test.data.length} 条`, auction: null as boolean | null, count: test.data.length };
  }
  const cache = mysqlTushareCache();
  const cal = await tushareQuery({ token: key, api: "trade_cal", params: { exchange: "SSE", start_date: "20240102", end_date: "20240131" }, fields: "cal_date,is_open", cache });
  if (!cal.ok) return { ok: false as const, fail: cal.fail, message: providerFailure(cal.fail, cal.message), auction: null as boolean | null };
  const auction = await tushareQuery({ token: key, api: "stk_auction_o", params: { trade_date: "20250102" }, fields: "ts_code,trade_date,close,vol,amount", cache });
  if (!auction.ok && auction.fail === "PERMISSION") {
    await setCapability(userId, "auction", false, auction.message ?? "无集合竞价权限");
    return { ok: true as const, fail: null, auction: false, message: "令牌可用，但没有集合竞价权限（stk_auction_o）。历史回测和自迭代只能用系统每天 09:25 自己采集的竞价快照；开通权限后重新测试并点同步，就能回填历史竞价。", count: cal.data.length };
  }
  if (auction.ok) {
    await setCapability(userId, "auction", true, `${auction.data.length} 行`);
    return { ok: true as const, fail: null, auction: true, message: `令牌和集合竞价权限都可用（stk_auction_o ${auction.data.length} 行）。可在数据页回填历史竞价，供回测和影子重跑。`, count: cal.data.length };
  }
  return { ok: true as const, fail: auction.fail, auction: false, message: auction.message ?? "竞价接口暂不可用", count: cal.data.length };
}
async function hydrateRun(row: typeof runs.$inferSelect, auctionCache?: Map<string, StoreAuction[]>): Promise<RunDTO> {
  const db = getDb(); const [pickRows, secRows] = await Promise.all([db.select().from(picks).where(eq(picks.runId, row.runId)), db.select().from(securities)]);
  const sec = new Map(secRows.map((s) => [s.code, s])); const store = createStore();
  const cacheKey = `${row.date}:${row.asOf}:late`;
  let auction = auctionCache?.get(cacheKey);
  if (!auction) {
    auction = await store.auction(row.date, { asOf: row.asOf, capturedAt: row.asOf, stage: "final", allowLate: true });
    await fillVolumeRatio(store, row.date, auction);
    auctionCache?.set(cacheKey, auction);
  }
  const am = new Map(auction.map((a) => [a.code, a]));
  const diag = JSON.parse(row.diagnostics) as { stages: RunDTO["stages"]; funnel: RunDTO["funnel"]; vetoed: RunDTO["vetoed"]; degrade: RunDTO["degrade"]; channels?: RunDTO["channels"]; filterStats?: RunDTO["filterStats"]; b0Diag?: RunDTO["b0Diag"]; snapshot?: { source?: string; sourceLabel?: string }; ledger?: RunDTO["ledger"] };
  const targets = pickRows.map((p) => { const s = sec.get(p.code); const a = am.get(p.code); return { code: p.code, name: a?.name ?? s?.name ?? p.code, rank: p.rank, score: p.score, weight: p.weight, industry: s?.industry ?? "未知", board: s?.board ?? "UNKNOWN", gap: a?.gap ?? null, amount: a?.amount ?? null, turnover: a?.turnover ?? null, volRatio: displayVolRatio(a?.volRatio), tradable: true, blockReason: null, explain: JSON.parse(p.explain) }; }).sort((a, b) => a.rank - b.rank);
  return { runId: row.runId, date: row.date, asOf: row.asOf, startedAt: row.startedAt, official: row.official, late: row.late, kind: row.kind, status: row.status, strategyId: row.strategyId, version: row.strategyVersion, configHash: row.configHash, exposure: row.exposure, targets, vetoed: diag.vetoed ?? [], funnel: diag.funnel ?? [], stages: diag.stages ?? [], degrade: diag.degrade ?? [], channels: diag.channels, filterStats: diag.filterStats ?? [], b0Diag: diag.b0Diag, ledger: diag.ledger ?? null, auctionSource: diag.snapshot?.source ?? null, auctionSourceLabel: diag.snapshot?.sourceLabel ?? null };
}
async function hydrateContrast(row: typeof contrastRuns.$inferSelect): Promise<NonNullable<ContrastDayDTO["c"]>> {
  const db = getDb(); const [pickRows, secRows] = await Promise.all([db.select().from(contrastPicks).where(eq(contrastPicks.runId, row.runId)), db.select().from(securities)]);
  const sec = new Map(secRows.map((s) => [s.code, s]));
  const store = createStore();
  const auction = await store.auction(row.date, { asOf: row.asOf, capturedAt: row.asOf, stage: "final", allowLate: true });
  await fillVolumeRatio(store, row.date, auction);
  const am = new Map(auction.map((a) => [a.code, a]));
  const diag = (safeJson(row.diagnostics) ?? {}) as { degrade?: RunDTO["degrade"]; snapshot?: { sourceLabel?: string } };
  const targets = pickRows.map((p) => { const s = sec.get(p.code); const a = am.get(p.code); return { code: p.code, name: a?.name ?? s?.name ?? p.code, rank: p.rank, score: p.score, weight: p.weight, industry: s?.industry ?? "未知", board: s?.board ?? "UNKNOWN", gap: a?.gap ?? null, amount: a?.amount ?? null, turnover: a?.turnover ?? null, volRatio: displayVolRatio(a?.volRatio), tradable: true, blockReason: null, explain: JSON.parse(p.explain) }; }).sort((a, b) => a.rank - b.rank);
  return { runId: row.runId, asOf: row.asOf, version: row.strategyVersion, configHash: row.configHash, targets, degrade: diag.degrade ?? [], source: diag.snapshot?.sourceLabel ?? null };
}
async function latestRows(userId: number, date: string) { return getDb().select().from(runs).where(and(eq(runs.userId, userId), eq(runs.date, date))).orderBy(desc(runs.startedAt), desc(runs.asOf)).limit(40); }
async function requireKey(userId: number, provider: "fuyao" | "tushare" = "fuyao") {
  const key = await readCredential(userId, false, provider);
  if (!key) throw new TRPCError({ code: "PRECONDITION_FAILED", message: provider === "tushare" ? "请先配置 Tushare 令牌" : "请先在设置中配置扶摇密钥" });
  return key;
}
const providerSchema = z.enum(["fuyao", "tushare"]);

export const appRouter = createRouter({
  ping: publicQuery.query(() => ({ ok: true, ts: Date.now() })),
  auth: authRouter,
  system: createRouter({
    health: authedQuery.query(async ({ ctx }) => {
      const db = getDb(); const [credential, calendar, securityRows, latestJobs] = await Promise.all([credentialStatus(ctx.user.id), db.query.tradingDays.findMany(), db.select({ code: securities.code }).from(securities).limit(6000), db.select().from(jobLogs).orderBy(desc(jobLogs.startedAt)).limit(20)]);
      const now = Date.now(); const today = shDate(now); const dates = calendar.map((d) => d.date).sort(); const isTradingDay = dates.includes(today); const lastHeartbeat = latestJobs.find((j) => j.job === "worker.heartbeat")?.startedAt ?? null;
      return { web: "ok", date: today, time: shHMS(now), phase: sessionPhase(now, isTradingDay), isTradingDay, nextTradingDay: dates.find((d) => d > today) ?? null, credential, universeCount: securityRows.length, calendarCount: dates.length, calendarRange: dates.length ? [dates[0], dates.at(-1)] : null, worker: { alive: !!lastHeartbeat && now - lastHeartbeat < 60_000, lastHeartbeat }, provider: await recentProviderStats() };
    }),
  }),
  credentials: createRouter({
    get: authedQuery.query(({ ctx }) => credentialStatus(ctx.user.id)),
    save: adminQuery.input(z.object({ provider: providerSchema.default("fuyao"), key: z.string().min(8).max(200), allowBackground: z.boolean() })).mutation(async ({ ctx, input }) => {
      const previous = await loadCredentialRow(ctx.user.id, input.provider);
      const result = await saveCredential(ctx.user.id, input.key, input.allowBackground, input.provider);
      const test = await verifyProvider(input.provider, input.key, ctx.user.id);
      if (!test.ok) {
        if (previous) await restoreCredentialRow(previous);
        else await deleteCredential(ctx.user.id, input.provider);
        throw new TRPCError({ code: "BAD_REQUEST", message: `密钥验证失败：${providerFailure(test.fail, test.message)}` });
      }
      return { ...result, auction: test.auction ?? null, message: test.message ?? null };
    }),
    adoptEnv: adminQuery.input(z.object({ provider: providerSchema, allowBackground: z.boolean() })).mutation(async ({ ctx, input }) => {
      const key = envCredential(input.provider);
      if (!key) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "服务器环境变量里没有这份密钥" });
      const previous = await loadCredentialRow(ctx.user.id, input.provider);
      const result = await saveCredential(ctx.user.id, key, input.allowBackground, input.provider);
      const test = await verifyProvider(input.provider, key, ctx.user.id);
      if (!test.ok) {
        if (previous) await restoreCredentialRow(previous);
        else await deleteCredential(ctx.user.id, input.provider);
        throw new TRPCError({ code: "BAD_REQUEST", message: `密钥验证失败：${providerFailure(test.fail, test.message)}` });
      }
      return { ...result, auction: test.auction ?? null, message: test.message ?? null };
    }),
    updateBackground: adminQuery.input(z.object({ provider: providerSchema.default("fuyao"), allow: z.boolean() })).mutation(({ ctx, input }) => setBackground(ctx.user.id, input.provider, input.allow)),
    test: adminQuery.input(z.object({ provider: providerSchema.default("fuyao") }).optional()).mutation(async ({ ctx, input }) => {
      const provider = input?.provider ?? "fuyao";
      const key = await requireKey(ctx.user.id, provider);
      return verifyProvider(provider, key, ctx.user.id);
    }),
    delete: adminQuery.input(z.object({ provider: providerSchema.default("fuyao") }).optional()).mutation(async ({ ctx, input }) => { await deleteCredential(ctx.user.id, input?.provider ?? "fuyao"); return credentialStatus(ctx.user.id); }),
  }),
  data: createRouter({
    syncCalendar: adminQuery.mutation(({ ctx }) => syncCalendar(ctx.user.id)),
    syncUniverse: adminQuery.mutation(({ ctx }) => syncUniverse(ctx.user.id)),
    capture: adminQuery.input(z.object({ stage: z.enum(["live", "final"]) })).mutation(({ ctx, input }) => captureAuction(ctx.user.id, input.stage)),
    syncTushare: adminQuery.mutation(async ({ ctx }) => {
      await requireKey(ctx.user.id, "tushare");
      const token = await readCredential(ctx.user.id, false, "tushare");
      if (!token) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "请先配置 Tushare 令牌" });
      const started = Date.now();
      const date = shDate(started);
      const slot = `manual-${started}`;
      await logJob("tushareSync", date, slot, started, "running", "手动同步已开始：证券/日历、近端日线、财务切片、B0 估值/连板/公告预取", ctx.user.id);
      void runTushareSync(ctx.user.id, slot, { token, startedAt: started, logRunning: false }).catch(() => undefined);
      return { ok: true as const, accepted: true, date, slot, message: "已开始 Tushare 同步（含 B0 预取），进度见下方任务日志 tushareSync" };
    }),
    backfill: adminQuery.input(z.object({ from: dateSchema, to: dateSchema })).mutation(async ({ ctx, input }) => {
      const token = await requireKey(ctx.user.id, "tushare");
      const dates = await createStore().tradingDays(input.from, input.to);
      const today = shDate(Date.now()); const picked = dates.filter((d) => d < today).slice(-250);
      void import("./quant/jobs").then(({ backfillDailyBars }) => backfillDailyBars(ctx.user.id, token, picked)).catch(() => undefined);
      return { started: true, days: picked.length, from: picked[0] ?? null, to: picked.at(-1) ?? null };
    }),
    /** Convenience: the last N trading days before today (default 130, enough for MA60 / 60-day momentum / 20-day high). */
    backfillRecentBars: adminQuery.input(z.object({ days: z.number().int().min(5).max(250).default(130) })).mutation(async ({ ctx, input }) => {
      const token = await requireKey(ctx.user.id, "tushare");
      const today = shDate(Date.now()); const dates = (await createStore().tradingDays("1990-01-01", today)).filter((d) => d < today).slice(-input.days);
      if (!dates.length) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "交易日历为空，请先同步 Tushare 日历" });
      void import("./quant/jobs").then(({ backfillDailyBars }) => backfillDailyBars(ctx.user.id, token, dates)).catch(() => undefined);
      return { started: true, days: dates.length, from: dates[0]!, to: dates.at(-1)! };
    }),
    /** Last N trading days including today (stk_auction_o after close; today may use stk_auction before 20:00). Does not rewrite official runs. */
    /** Last N trading days of daily_basic (turnover, pe, pe_ttm, total_mv). Force rewrite so an old field-less cache is not reused. */
    backfillBasics: adminQuery.input(z.object({ days: z.number().int().min(5).max(250).default(250) })).mutation(async ({ ctx, input }) => {
      const token = await requireKey(ctx.user.id, "tushare");
      const today = shDate(Date.now()); const dates = (await createStore().tradingDays("1990-01-01", today)).filter((d) => d < today).slice(-input.days);
      if (!dates.length) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "交易日历为空，请先同步 Tushare 日历" });
      void import("./quant/jobs").then(({ backfillDailyBasics }) => backfillDailyBasics(ctx.user.id, token, dates)).catch(() => undefined);
      return { started: true, days: dates.length, from: dates[0]!, to: dates.at(-1)! };
    }),
    backfillAuctions: adminQuery.input(z.object({ days: z.number().int().min(5).max(250).default(130) })).mutation(async ({ ctx, input }) => {
      const token = await requireKey(ctx.user.id, "tushare");
      const today = shDate(Date.now()); const dates = (await createStore().tradingDays("1990-01-01", today)).filter((d) => d <= today).slice(-input.days);
      if (!dates.length) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "交易日历为空，请先同步 Tushare 日历" });
      void import("./quant/jobs").then(({ backfillAuctions }) => backfillAuctions(ctx.user.id, token, dates)).catch(() => undefined);
      return { started: true, days: dates.length, from: dates[0]!, to: dates.at(-1)! };
    }),
    shadowRun: adminQuery.input(z.object({ date: dateSchema.optional(), strategy: strategyIdSchema.default("b0"), capturedAt: z.number().int().optional() })).mutation(async ({ ctx, input }) => {
      const { shadowRun } = await import("./quant/services");
      return shadowRun(ctx.user.id, input.date ?? shDate(Date.now()), input.strategy, input.capturedAt);
    }),
    backfillFinance: adminQuery.input(z.object({ limit: z.number().int().min(1).max(200).default(40) })).mutation(async ({ ctx, input }) => {
      const token = await requireKey(ctx.user.id, "tushare");
      return backfillFinance(ctx.user.id, token, input.limit);
    }),
    overview: authedQuery.input(inputDate).query(async ({ ctx, input }) => {
      const date = input.date ?? shDate(Date.now()); const db = getDb(); const [jobs, captures, securityRows, metrics, covered, snapshotReady] = await Promise.all([db.select().from(jobLogs).where(eq(jobLogs.date, date)).orderBy(desc(jobLogs.startedAt)).limit(100), db.select().from(auctionCaptures).where(eq(auctionCaptures.date, date)).orderBy(desc(auctionCaptures.capturedAt)).limit(30), db.select({ code: securities.code }).from(securities).limit(6000), recentProviderStats(), coverage(ctx.user.id), officialSnapshotReadiness(date)]);
      return { date, jobs, captures, universeCount: securityRows.length, provider: metrics, coverage: covered, snapshotReady };
    }),
    probe: adminQuery.input(z.object({ id: z.enum(["v1", "v2", "v3"]) })).mutation(async ({ ctx, input }) => {
      const key = await requireKey(ctx.user.id); const fy = fuyaoContext(key); const at = Date.now();
      if (input.id === "v2") { const r = await getDailyBars(fy, "600519.SH", at - 10 * 86400_000, at, "none"); return r.ok ? { id: input.id, ok: true, conclusion: "盘中日线仍由 DataStore 的 endExclusive 强制裁剪", lastBar: r.data.at(-1)?.date ?? null, bars: r.data.length } : { id: input.id, ok: false, fail: r.fail, message: r.message }; }
      if (input.id === "v1") { const r = await fyGet<unknown>(fy, "/api/a-share/special-data/limit-up-pool", { page: 1, size: 20 }); if (!r.ok) return { id: input.id, ok: false, fail: r.fail, message: r.message }; const items = pickItems(r.data) as Record<string, unknown>[]; return { id: input.id, ok: true, conclusion: "默认仍使用 T-1 涨停池；今日池仅作交叉校验", sampleCount: items.length, hasStreak: items.some((x) => x.continue_day_cnt !== undefined), sample: items.slice(0, 5).map((x) => ({ code: x.thscode, streak: x.continue_day_cnt, reason: x.limit_up_reason })) }; }
      const r = await fyGet<unknown>(fy, "/api/a-share/auction/short-term-benchmark"); if (!r.ok) return { id: input.id, ok: false, fail: r.fail, message: r.message }; const items = pickItems(r.data) as Record<string, unknown>[]; const tags = [...new Set(items.flatMap((x) => Array.isArray(x.tags) ? x.tags.map(String) : []))].filter((x) => !["高开", "低开", "放量", "缩量"].includes(x)); return { id: input.id, ok: true, conclusion: "未验证行业名称匹配前，保守使用个股标签模式", sampleCount: items.length, uniqueTags: tags.length, tags: tags.slice(0, 50) };
    }),
  }),
  pipeline: createRouter({
    latest: authedQuery.input(inputDate).query(async ({ ctx, input }) => { const rows = await latestRows(ctx.user.id, input.date ?? shDate(Date.now())); const cache = new Map(); return Promise.all(rows.map((row) => hydrateRun(row, cache))); }),
    run: adminQuery.input(z.object({ strategies: z.array(strategyIdSchema).min(1).max(2) })).mutation(async ({ ctx, input }) => { const out = []; for (const strategyId of input.strategies) out.push(await runPipeline(ctx.user.id, strategyId, "manual")); return { runIds: out.map((r) => r.runId), official: false }; }),
    /** One-click morning select: compute from the stored official-window 09:25 snapshot. Never re-fetches vendor tape; never writes official. */
    startFromSnapshot: adminQuery.input(z.object({ strategy: strategyIdSchema.default("b0"), date: dateSchema.optional() })).mutation(async ({ ctx, input }) => {
      const date = input.date ?? shDate(Date.now());
      if (IS_OPEN_SOURCE) {
        try {
          return await runOpenCdSelect(ctx.user.id, date);
        } catch (e) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: e instanceof Error ? e.message : "选股失败" });
        }
      }
      const ready = await officialSnapshotReadiness(date);
      if (!ready.ready) throw new TRPCError({ code: "PRECONDITION_FAILED", message: ready.reason });
      const { shadowRun } = await import("./quant/services");
      const result = await shadowRun(ctx.user.id, date, input.strategy);
      if (result.contaminated) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "已存快照疑似被开盘后行情污染，拒绝当作 09:25 竞价出名单。请到设置页检查数据源或回填后再试。" });
      }
      return { ...result, official: false as const, fromStoredSnapshot: true as const };
    }),
    get: authedQuery.input(z.object({ runId: z.string() })).query(async ({ ctx, input }) => { const [row] = await getDb().select().from(runs).where(and(eq(runs.userId, ctx.user.id), eq(runs.runId, input.runId))).limit(1); return row ? hydrateRun(row) : null; }),
  }),
  /** C (formula composite) beside D (official). Read-only. C never enters the ledger and never places orders. */
  contrast: createRouter({
    dates: authedQuery.query(async ({ ctx }) => {
      const db = getDb();
      const [c, d, dContrast] = await Promise.all([
        db.select({ date: contrastRuns.date, path: contrastRuns.path }).from(contrastRuns).where(eq(contrastRuns.userId, ctx.user.id)),
        db.select({ date: runs.date }).from(runs).where(and(eq(runs.userId, ctx.user.id), eq(runs.official, true), eq(runs.strategyId, "b0"))),
        Promise.resolve(null),
      ]);
      void dContrast;
      const withC = new Set(c.filter((r) => r.path === "C").map((r) => r.date));
      const withDContrast = new Set(c.filter((r) => r.path === "D").map((r) => r.date));
      return [...new Set([...c.map((r) => r.date), ...d.map((r) => r.date)])].sort().reverse().slice(0, 120).map((date) => ({ date, hasC: withC.has(date), hasD: withDContrast.has(date) }));
    }),
    day: authedQuery.input(inputDate).query(async ({ ctx, input }): Promise<ContrastDayDTO> => {
      const date = input.date ?? shDate(Date.now()); const db = getDb();
      const [dRow] = await db.select().from(runs).where(and(eq(runs.userId, ctx.user.id), eq(runs.date, date), eq(runs.official, true), eq(runs.strategyId, "b0"))).orderBy(desc(runs.asOf)).limit(1);
      const [cRow] = await db.select().from(contrastRuns).where(and(eq(contrastRuns.userId, ctx.user.id), eq(contrastRuns.date, date), eq(contrastRuns.path, "C"))).limit(1);
      const [dContrastRow] = await db.select().from(contrastRuns).where(and(eq(contrastRuns.userId, ctx.user.id), eq(contrastRuns.date, date), eq(contrastRuns.path, "D"))).limit(1);
      const d = dRow ? await hydrateRun(dRow) : null;
      const c = cRow ? await hydrateContrast(cRow) : null;
      const dContrast = dContrastRow ? await hydrateContrast(dContrastRow) : null;
      // Open-source morning C↔D: prefer overlap between contrast C and contrast D when both exist.
      const overlap = c && dContrast
        ? overlapCodes(c.targets, dContrast.targets)
        : (d && c ? overlapCodes(d.targets, c.targets) : []);
      return { date, d, c, dContrast, overlap, simulationOnly: true };
    }),
  }),
  market: createRouter({
    state: authedQuery.input(inputDate).query(async ({ ctx, input }) => {
      const date = input.date ?? shDate(Date.now()); const store = createStore(); const asOf = date === shDate(Date.now()) ? Date.now() : shAt(date, "23:59:59"); const auction = await store.auction(date, { asOf, stage: "final", allowLate: false });
      const state = marketState(auction); const secs = new Map((await store.universe()).map((s) => [s.code, s])); const grouped = new Map<string, { sum: number; n: number }>();
      for (const a of auction) { if (a.gap === null) continue; const industry = secs.get(a.code)?.industry ?? "未知"; const g = grouped.get(industry) ?? { sum: 0, n: 0 }; g.sum += a.gap; g.n++; grouped.set(industry, g); }
      const sectors = [...grouped].map(([industry, g]) => ({ industry, gap: g.sum / g.n, count: g.n })).filter((x) => x.count >= 2).sort((a, b) => b.gap - a.gap);
      const localJudged = b0AuctionRegime(auction, (code) => secs.get(code)?.industry ?? "未知", (a) => a.name ?? secs.get(a.code)?.name ?? a.code);
      const platformRegime = await loadOfficialRegime(date);
      const judged = { ...localJudged, source: "LOCAL" as const, calibrationReason: null };
      const platformCompare = platformRegimeCompare(judged, platformRegime);
      const gaps = auction.map((row) => row.gap).filter((gap): gap is number => gap !== null);
      const breaker = alignBreaker({
        tm: platformRegime?.auctionTrimmedMean ?? judged.tm,
        downRatio: platformRegime?.auctionDownRatio ?? downRatio(gaps),
        regime: judged.regime,
        platformStatus: platformRegime?.circuitBreakerStatus,
        platformReason: platformRegime?.circuitBreakerReason,
      });
      const positionMode = resolvePositionMode(await effectiveConfig(ctx.user.id, "b0"), process.env.B0_POSITION_MODE);
      const b0BookExposure = exposureForMode(positionMode, breaker.status, state.exposure);
      const entryNote = b0BookExposure === 0 ? skippedEntryNote(breaker.status) : null;
      return { ...state, regime: judged.regime, regimeLabel: judged.label, q1Regime: state.regime, q1Exposure: state.exposure, b0BookExposure, positionMode, entryNote, regimeNote: judged.note, platformCompare: platformCompare?.detail ?? null, breaker, date, asOf: auction[0]?.capturedAt ?? asOf, late: auction.some((a) => a.late), sectors: sectors.slice(0, 5), sectorBottom: sectors.slice(-5).reverse(), confirms: judged.facts.map((fact) => ({ key: fact.key, label: `${fact.side === "down" ? "跌势" : "涨势"} · ${fact.label}`, value: fact.value, hit: fact.hit })), dataStatus: auction.length ? "ok" : "empty" };
    }),
  }),
  stock: createRouter({
    detail: authedQuery.input(z.object({ code: z.string(), date: dateSchema.optional(), runId: z.string().optional() })).query(async ({ input }) => {
      const code = normalizeCode(input.code); const date = input.date ?? shDate(Date.now()); const store = createStore(); const asOf = date === shDate(Date.now()) ? Date.now() : shAt(date, "23:59:59");
      const [sec, bars, auction, live] = await Promise.all([getDb().select().from(securities).where(eq(securities.code, code)).limit(1), store.bars(code, { endExclusive: date, n: 120 }), store.auction(date, { asOf, stage: "final", allowLate: false }), store.auction(date, { asOf, stage: "live", allowLate: true })]);
      const a = auction.find((x) => x.code === code) ?? null; let explanation = null;
      if (input.runId) { const [p] = await getDb().select().from(picks).where(and(eq(picks.runId, input.runId), eq(picks.code, code))).limit(1); if (p) explanation = JSON.parse(p.explain); }
      const isST = /ST|退/.test(sec[0]?.name ?? a?.name ?? ""); const rule = ruleFor(code, isST); const financeMap = await store.financeFor([code], date); const financeRow = financeMap.get(code) ?? null; return { security: sec[0] ?? null, board: sec[0]?.board ?? "UNKNOWN", limit: a?.preClose ? limitPrices(a.preClose, rule) : null, auction: a, live: live.filter((x) => x.code === code), bars, finance: financeRow, explain: explanation, degrade: financeRow ? [] : [{ code: "FINANCE_PARTIAL", source: "financials", detail: "该时点还没有已公告的财务记录", at: Date.now() }] };
    }),
    search: authedQuery.input(z.object({ q: z.string().max(40) })).query(async ({ input }) => { const q = input.q.trim().toUpperCase(); if (!q) return []; const rows = await getDb().select().from(securities).limit(6000); return rows.filter((s) => s.code.includes(q) || s.name.toUpperCase().includes(q) || pinyin(s.name, { pattern: "first", toneType: "none", type: "array" }).join("").toUpperCase().includes(q)).slice(0, 12); }),
  }),
  journal: createRouter({
    list: authedQuery.input(z.object({ strategy: strategyIdSchema.optional(), officialOnly: z.boolean().default(true) })).query(async ({ ctx, input }) => { const rows = (await getDb().select().from(runs).where(eq(runs.userId, ctx.user.id)).orderBy(desc(runs.startedAt), desc(runs.asOf)).limit(100)).filter((r) => (!input.strategy || r.strategyId === input.strategy) && (!input.officialOnly || r.official)); const cache = new Map(); return Promise.all(rows.map((row) => hydrateRun(row, cache))); }),
    stats: authedQuery.input(z.object({ strategy: strategyIdSchema.optional(), officialOnly: z.boolean().default(true) })).query(async ({ ctx, input }) => {
      const db = getDb();
      const runRows = (await db.select().from(runs).where(eq(runs.userId, ctx.user.id))).filter((row) => (!input.strategy || row.strategyId === input.strategy) && (!input.officialOnly || row.official));
      const ids = new Set(runRows.map((row) => row.runId));
      const settled = (await db.select().from(settlements).where(eq(settlements.userId, ctx.user.id))).filter((row) => ids.has(row.runId));
      return summarizeSettlements(settled.map((row) => ({ status: row.status, netRet: row.netRet, grossRet: row.grossRet, noBuyReason: row.noBuyReason })));
    }),
    recent: authedQuery.query(async ({ ctx }) => {
      const rows = await getDb().select().from(settlements).where(eq(settlements.userId, ctx.user.id)).orderBy(desc(settlements.tradeDate)).limit(12);
      const latest = rows[0]?.tradeDate ?? null;
      const day = latest ? rows.filter((row) => row.tradeDate === latest) : [];
      return { date: latest, summary: summarizeSettlements(day.map((row) => ({ status: row.status, netRet: row.netRet, grossRet: row.grossRet, noBuyReason: row.noBuyReason }))), rows: day };
    }),
  }),
  config: createRouter({
    get: authedQuery.input(z.object({ strategy: strategyIdSchema })).query(async ({ ctx, input }) => { const [effective, history] = await Promise.all([effectiveConfig(ctx.user.id, input.strategy), getDb().select({ version: configHistory.version, hash: configHistory.hash, note: configHistory.note, at: configHistory.at }).from(configHistory).where(and(eq(configHistory.userId, ctx.user.id), eq(configHistory.strategyId, input.strategy))).orderBy(desc(configHistory.at)).limit(30)]); return { effective, defaults: DEFAULT_CONFIGS[input.strategy], history }; }),
    update: adminQuery.input(z.object({ strategy: strategyIdSchema, patch: z.record(z.string(), z.unknown()), note: z.string().trim().min(2).max(500) })).mutation(({ ctx, input }) => updateConfig(ctx.user.id, input.strategy, input.patch, input.note)),
    reset: adminQuery.input(z.object({ strategy: strategyIdSchema, note: z.string().min(2) })).mutation(({ ctx, input }) => updateConfig(ctx.user.id, input.strategy, DEFAULT_CONFIGS[input.strategy], input.note)),
  }),
  research: createRouter({
    get: authedQuery.query(async ({ ctx }) => {
      const db = getDb();
      const [settings, proposals, logs] = await Promise.all([
        researchSettingsOf(ctx.user.id),
        db.select().from(strategyProposals).where(eq(strategyProposals.userId, ctx.user.id)).orderBy(desc(strategyProposals.createdAt)).limit(20),
        db.select().from(iterationLogs).where(eq(iterationLogs.userId, ctx.user.id)).orderBy(desc(iterationLogs.at)).limit(30),
      ]);
      return { settings, proposals: proposals.map((row) => ({ ...row, summary: safeJson(row.summaryJson), config: safeJson(row.configJson) })), logs };
    }),
    /** Thresholds / auction primary only. activeStrategy must go through research.approve (human PROMOTION_PENDING approval). */
    update: adminQuery.input(z.object({ autoPromote: z.boolean().optional(), maxDrawdownLimit: z.number().min(-0.9).max(0).optional(), minOosTrades: z.number().int().min(5).max(500).optional(), auctionPrimary: z.enum(["tushare", "fuyao"]).optional() })).mutation(({ ctx, input }) => saveResearchSettings(ctx.user.id, input)),
    /** Independent human approval: promote a promotion_pending proposal to Champion (may switch activeStrategy, including to Q1). */
    approve: adminQuery.input(z.object({ note: z.string().min(2).max(200) })).mutation(({ ctx, input }) => promoteLatest(ctx.user.id, input.note)),
    approvePromotion: adminQuery.input(z.object({ note: z.string().min(2).max(200) })).mutation(({ ctx, input }) => promoteLatest(ctx.user.id, input.note)),
    reject: adminQuery.input(z.object({ note: z.string().min(2).max(200) })).mutation(({ ctx, input }) => rejectLatest(ctx.user.id, input.note)),
    rollback: adminQuery.mutation(({ ctx }) => rollbackPromotion(ctx.user.id)),
    run: adminQuery.mutation(async ({ ctx }) => { void runIteration(ctx.user.id, "manual"); return { started: true }; }),
  }),
  backtest: createRouter({
    list: authedQuery.query(async ({ ctx }) => {
      if (IS_OPEN_SOURCE) openSourceBlocked();
      const rows = await getDb().select().from(backtests).where(eq(backtests.userId, ctx.user.id)).orderBy(desc(backtests.createdAt)).limit(50);
      return rows.map((r) => ({ ...r, result: r.result ? JSON.parse(r.result) : null, config: JSON.parse(r.config) }));
    }),
    create: adminQuery.input(z.object({ strategy: strategyIdSchema, from: dateSchema, to: dateSchema, topK: z.union([z.literal(4), z.literal(8), z.literal(12)]), positionMode: positionModeSchema.optional(), compareModes: z.boolean().optional(), officialCPins: z.boolean().optional() }).refine((x) => x.from <= x.to, "开始日期不能晚于结束日期")).mutation(({ ctx, input }) => {
      if (IS_OPEN_SOURCE) openSourceBlocked();
      return queueBacktest(ctx.user.id, input.strategy, input.from, input.to, input.topK, input.positionMode, input.compareModes === true, input.officialCPins === true);
    }),
    get: authedQuery.input(z.object({ runId: z.string() })).query(async ({ ctx, input }) => {
      if (IS_OPEN_SOURCE) openSourceBlocked();
      const [r] = await getDb().select().from(backtests).where(and(eq(backtests.userId, ctx.user.id), eq(backtests.runId, input.runId))).limit(1);
      return r ? { ...r, result: r.result ? JSON.parse(r.result) : null, config: JSON.parse(r.config) } : null;
    }),
  }),
  factors: createRouter({
    report: authedQuery.query(async ({ ctx }) => {
      const store = createStore();
      const auction = await store.auction(shDate(Date.now()), { asOf: Date.now(), stage: "final", allowLate: false });
      const snapCoverage = (key: "gap" | "turnover" | "amount") => auction.length ? auction.filter((a) => a[key] !== null).length / auction.length : 0;
      // Latest iteration factor-eval (read-only). Not new factor mining.
      const { REGISTRY_TO_Q1 } = await import("./quant/factor-eval");
      const [latestProposal] = await getDb().select().from(strategyProposals).where(eq(strategyProposals.userId, ctx.user.id)).orderBy(desc(strategyProposals.createdAt)).limit(1);
      const summary = safeJson(latestProposal?.summaryJson ?? null) as {
        factorEval?: {
          ok?: boolean;
          evidence?: string;
          reasons?: string[];
          days?: number;
          labeledDays?: number;
          factors?: {
            factorId: string;
            icDays: number;
            rankIcMean: number | null;
            icIR: number | null;
            tStat: number | null;
            coverage: number | null;
            turnoverApprox: number | null;
            layerAvgNet: (number | null)[];
            longShortAvgNet: number | null;
            baselineAvgNet: number | null;
            excessVsBaseline: number | null;
            evidence: string;
            note: string;
          }[];
          note?: string;
          featureParityNote?: string;
        };
        featureParityNote?: string;
      } | null;
      const evalByQ1 = new Map((summary?.factorEval?.factors ?? []).map((row) => [row.factorId, row]));
      const reports = FACTOR_REGISTRY.map((f) => {
        const q1 = REGISTRY_TO_Q1[f.id];
        const row = q1 ? evalByQ1.get(q1) : undefined;
        const snapCov = f.id === "auction.gap" ? snapCoverage("gap") : f.id === "auction.turnover" ? snapCoverage("turnover") : f.id === "auction.amtToPrev" ? snapCoverage("amount") : null;
        if (!q1) {
          return {
            ...f,
            n: f.phase === "auction" ? auction.length : 0,
            coverage: snapCov,
            icMean: null,
            icIR: null,
            tStat: null,
            posRate: null,
            sampleWarning: true,
            evidence: "insufficient" as const,
            turnoverApprox: null,
            layerAvgNet: null as (number | null)[] | null,
            longShortAvgNet: null as number | null,
            baselineAvgNet: null as number | null,
            excessVsBaseline: null as number | null,
            evalNote: "注册表因子无对应研究面板字段，未评估（不编造）",
          };
        }
        return {
          ...f,
          n: row?.icDays ?? (f.phase === "auction" ? auction.length : 0),
          coverage: row?.coverage ?? snapCov,
          icMean: row?.rankIcMean ?? null,
          icIR: row?.icIR ?? null,
          tStat: row?.tStat ?? null,
          posRate: null,
          sampleWarning: !row || row.evidence !== "ok",
          evidence: (row?.evidence ?? "insufficient") as "ok" | "insufficient",
          turnoverApprox: row?.turnoverApprox ?? null,
          layerAvgNet: row?.layerAvgNet ?? null,
          longShortAvgNet: row?.longShortAvgNet ?? null,
          baselineAvgNet: row?.baselineAvgNet ?? null,
          excessVsBaseline: row?.excessVsBaseline ?? null,
          evalNote: row?.note ?? (summary?.factorEval ? "上次自迭代未含该因子评估" : "尚无自迭代因子评估；跑收盘后自迭代后才会出现真实 IC／分层"),
        };
      });
      return {
        reports,
        corr: null,
        factorEval: summary?.factorEval ?? null,
        featureParityNote: summary?.featureParityNote
          ?? summary?.factorEval?.featureParityNote
          ?? "在线/离线特征共享 q1RawFactors；本页是因子评估，不是新因子挖掘",
        note: "因子评估最小版：RankIC / ICIR / 五档成本后收益 / 覆盖率 / 换手近似 / 相对等权基准。口径不清或样本不足标 insufficient。",
      };
    }),
  }),
  alerts: createRouter({
    list: authedQuery.query(({ ctx }) => getDb().select().from(alerts).where(eq(alerts.userId, ctx.user.id)).orderBy(desc(alerts.at)).limit(50)),
    ack: authedQuery.input(z.object({ id: z.number() })).mutation(async ({ ctx, input }) => { await getDb().update(alerts).set({ ackedAt: Date.now() }).where(and(eq(alerts.userId, ctx.user.id), eq(alerts.id, input.id))); return { ok: true }; }),
  }),
});
export type AppRouter = typeof appRouter;
