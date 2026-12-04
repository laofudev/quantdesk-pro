import { eq } from "drizzle-orm";
import { credentials } from "@db/schema";
import { getDb } from "../queries/connection";
import { prefetchB0Aux } from "./b0-prefetch";
import { claimJob, confirmOpens, runEodIngest, runIteration, runTushareSync, syncFinanceSlice, touchHeartbeat } from "./jobs";
import { readCredential } from "./credentials";
import { claimStaleMs, dueJobs } from "./schedule";
import { captureAuction, logJob, sealTerminalOfficialLedger, syncCalendar, syncUniverse } from "./services";
import { createStore } from "./store";
import { shDate, shHMS } from "./time";
import { jobProviderNeed, pickJobOwner } from "./data-source";

let ticking = false;

async function dispatch(userId: number, job: ReturnType<typeof dueJobs>[number], providers: Set<string>) {
  const need = jobProviderNeed(job.id);
  if (need === "fuyao" && !providers.has("fuyao")) return;
  if (need === "tushare" && !providers.has("tushare")) return;
  if (need === "tushare-or-fuyao" && !providers.has("tushare") && !providers.has("fuyao")) return;
  if (job.id === "captureLive" || job.id === "captureFinal") await captureAuction(userId, job.stage!, "auto", job.slot);
  else if (job.id === "prefetch") {
    const universe = await syncUniverse(userId, job.slot);
    const aux = await prefetchB0Aux(userId, { tradingLookback: 20, announcementLookbackDays: 14, forceToday: false });
    await logJob("prefetch", shDate(Date.now()), `${job.slot}-b0aux`, Date.now(), aux.ok ? "ok" : "failed", aux.message, userId);
    return universe;
  }
  else if (job.id === "contrastC") {
    const started = Date.now();
    const date = shDate(started);
    const { runContrastC, liveContrastDeps } = await import("./contrast");
    const result = await runContrastC(userId, date, liveContrastDeps());
    // Idempotent backup seal if captureOpen already ran before this code shipped.
    const sealed = await sealTerminalOfficialLedger(userId, date);
    await logJob("contrastC", date, job.slot, started, result.status === "failed" ? "failed" : "ok", `C 对照（模拟，不下单）${result.status}${result.reason ? ` · ${result.reason}` : ""}${result.picks.length ? ` · ${result.picks.length} 只` : ""}${sealed ? `；终态正式账本 ${sealed.slice(0, 8)}` : ""}`, userId);
  }
  else if (job.id === "calendarSync") await syncCalendar(userId, job.slot);
  else if (job.id === "captureOpen") {
    const started = Date.now();
    const date = shDate(started);
    const result = await confirmOpens(userId);
    // No market re-pull: if captureFinal already sealed as ok/partial without a real official
    // pipeline, write the terminal empty ledger from stored records only.
    const sealed = await sealTerminalOfficialLedger(userId, date);
    await logJob("captureOpen", date, job.slot, started, "ok", `开盘确认 ${result.filled} 成交 / ${result.unfilled} 未成交${sealed ? `；终态正式账本 ${sealed.slice(0, 8)}` : ""}`, userId);
  } else if (job.id === "eodIngest") await runEodIngest(userId, job.slot);
  else if (job.id === "settle") {
    const started = Date.now();
    const { settleOpenPositions } = await import("./jobs");
    const result = await settleOpenPositions(userId);
    await logJob("settle", shDate(started), job.slot, started, "ok", `结算 ${result.settled} / 待处理 ${result.pending}`, userId);
  } else if (job.id === "tushareSync") await runTushareSync(userId, job.slot);
  else if (job.id === "iterate") await runIteration(userId, job.slot);
}

async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const now = Date.now();
    const date = shDate(now);
    const hms = shHMS(now);
    await touchHeartbeat(now);
    const rows = await getDb().select().from(credentials).where(eq(credentials.allowBackground, true));
    const users = new Map<number, Set<string>>();
    for (const row of rows) {
      const set = users.get(row.userId) ?? new Set<string>();
      set.add(row.provider);
      users.set(row.userId, set);
    }
    if (!users.size) return;
    const trading = await createStore().isTradingDay(date);
    for (const job of dueJobs(hms, trading)) {
      const needs = jobProviderNeed(job.id);
      const ownerId = pickJobOwner(users, needs);
      const owner = ownerId != null ? [ownerId, users.get(ownerId)!] as const : undefined;
      if (!owner) continue;
      if (!await claimJob(job.id, date, job.slot, claimStaleMs(job.id))) continue;
      try {
        await dispatch(owner[0], job, owner[1]);
      } catch (error) {
        await logJob(job.id, date, job.slot, now, "failed", error instanceof Error ? error.message : "任务失败", owner[0]);
      }
    }
    const tokenOwner = [...users].find(([, providers]) => providers.has("tushare"));
    if (tokenOwner && hms >= "21:10:00" && trading) {
      const token = await readCredential(tokenOwner[0], true, "tushare");
      if (token && await claimJob("financeSlice", date, "21:10", claimStaleMs("iterate"))) {
        try {
          const result = await syncFinanceSlice(tokenOwner[0], token);
          await logJob("financeSlice", date, "21:10", now, result.ok ? "ok" : "failed", result.ok ? `财务 ${result.stocks} 只 / ${result.rows} 条${"message" in result && result.message ? `；${result.message}` : ""}` : result.message, tokenOwner[0]);
        } catch (error) {
          await logJob("financeSlice", date, "21:10", now, "failed", error instanceof Error ? error.message : "财务切片失败", tokenOwner[0]);
        }
      }
    }
  } finally {
    ticking = false;
  }
}

export function startScheduler() {
  const key = "__quantdesk_scheduler__";
  const g = globalThis as typeof globalThis & { __quantdesk_scheduler__?: boolean };
  if (g[key]) return;
  g[key] = true;
  void tick().catch(() => undefined);
  setInterval(() => void tick().catch(() => undefined), 10_000);
}
