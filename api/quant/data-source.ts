import { shHMS } from "./time";
import { MIN_COMPLETE_COVERAGE } from "./auction-window";
import { nonCommonStock } from "./board";

/** Official 09:25 auction book: Tushare first (default) or Fuyao first. */
export type AuctionPrimary = "tushare" | "fuyao";
export const DEFAULT_AUCTION_PRIMARY: AuctionPrimary = "tushare";

export function parseAuctionPrimary(value: unknown): AuctionPrimary {
  return value === "fuyao" ? "fuyao" : "tushare";
}

/** First moment we will accept a Tushare stk_auction tape as the official book (vendor window ~09:26–09:29). */
export const TUSHARE_OFFICIAL_POLL_START = "09:26:00";
/** Stop waiting for Tushare and fall back to a Fuyao official-window tape, still before the 09:30 open. */
export const TUSHARE_OFFICIAL_DEADLINE = "09:28:30";
/** If the universe is empty, a Tushare tape at least this large is treated as complete. */
export const TUSHARE_AUCTION_MIN_COMPLETE = 5000;

export function tushareAuctionIsComplete(got: number, expected: number): boolean {
  if (got <= 0) return false;
  if (expected <= 0) return got >= TUSHARE_AUCTION_MIN_COMPLETE;
  return got / expected >= MIN_COMPLETE_COVERAGE;
}

/**
 * Funds, ETFs and other non-stocks sit in the security list and on the Fuyao tape.
 * stk_auction does not publish them, so they must not sit in the 98% denominator.
 */
export function eligibleBookSize(codes: string[]): number {
  return codes.filter((code) => !nonCommonStock(code)).length;
}

export type OfficialAuctionChoice = "tushare" | "fuyao" | "wait";

/** Decide whether the official run should use Tushare, fall back to Fuyao, or keep waiting. */
export function officialAuctionChoice(input: {
  primary: AuctionPrimary;
  hms: string;
  late?: boolean;
  tushare?: { ok: boolean; got: number; expected: number } | null;
  hasFuyao?: boolean;
}): { use: OfficialAuctionChoice; reason: string } {
  if (input.late || input.hms >= "09:30:00") {
    return { use: "fuyao", reason: "已过 09:30，正式窗口关闭，仅记录兜底快照" };
  }
  if (input.primary === "fuyao") {
    return { use: input.hasFuyao ? "fuyao" : "wait", reason: input.hasFuyao ? "设置为首选扶摇" : "等待扶摇官方窗口" };
  }
  const tape = input.tushare;
  if (tape?.ok && tushareAuctionIsComplete(tape.got, tape.expected) && input.hms >= TUSHARE_OFFICIAL_POLL_START) {
    return { use: "tushare", reason: `Tushare 集合竞价已完整 ${tape.got}/${tape.expected || tape.got}` };
  }
  if (input.hms >= TUSHARE_OFFICIAL_DEADLINE) {
    return { use: input.hasFuyao ? "fuyao" : "wait", reason: tape?.ok ? `截止时 Tushare 仍不完整 ${tape.got}/${tape.expected || "?"}，改用扶摇` : "截止时 Tushare 无数据，改用扶摇" };
  }
  return { use: "wait", reason: "等待 Tushare 集合竞价完整（约 09:26 起）" };
}

/**
 * The caller must not treat "wait" as a Fuyao decision. 2026-12-02 did that at 09:26:00
 * and then filled holes from stk_auction (TUSHARE_AUCTION_FILL).
 */
export function officialTapeDecision(
  choice: { use: OfficialAuctionChoice; reason: string },
  input: { tushareRows: number; fuyaoRows: number },
): { source: "tushare" | "fuyao" | "hold"; fillFromTushare: boolean; reason: string } {
  if (choice.use === "tushare" && input.tushareRows > 0) {
    return { source: "tushare", fillFromTushare: false, reason: choice.reason };
  }
  if (choice.use === "fuyao" && input.fuyaoRows > 0) {
    return { source: "fuyao", fillFromTushare: input.tushareRows > 0, reason: choice.reason };
  }
  if (choice.use === "fuyao" && input.tushareRows > 0) {
    return { source: "tushare", fillFromTushare: false, reason: `${choice.reason}；扶摇无数据，仍用已取到的 Tushare` };
  }
  return { source: "hold", fillFromTushare: false, reason: choice.reason };
}

/** Wait until targetHms, but exit if the clock does not advance (unit tests that freeze Date.now). */
export async function waitUntilHms(
  targetHms: string,
  deadlineHms: string,
  opts: { now?: () => number; sleep?: (ms: number) => Promise<void>; intervalMs?: number } = {},
): Promise<string> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const intervalMs = opts.intervalMs ?? 500;
  let last = now();
  while (shHMS(now()) < targetHms && shHMS(now()) < deadlineHms) {
    await sleep(intervalMs);
    const t = now();
    if (t <= last) break;
    last = t;
  }
  return shHMS(now());
}

export function describeAuctionSource(source: "tushare" | "fuyao", api?: string | null): string {
  if (source === "tushare") {
    if (api === "stk_auction") return "Tushare 当日集合竞价（stk_auction）";
    if (api === "stk_auction_o") return "Tushare 历史开盘竞价（stk_auction_o）";
    return "Tushare 集合竞价";
  }
  return "扶摇官方窗口";
}

export type JobProviderNeed = "tushare" | "fuyao" | "tushare-or-fuyao" | null;

/** Which credential a scheduled job needs. Official capture and prefetch can run with only Tushare. */
export function jobProviderNeed(jobId: string): JobProviderNeed {
  if (jobId === "tushareSync") return "tushare";
  if (jobId === "captureLive") return "fuyao";
  if (jobId === "captureFinal" || jobId === "prefetch" || jobId === "calendarSync") return "tushare-or-fuyao";
  return null;
}

export function pickJobOwner<T>(users: Iterable<[T, Set<string>]>, need: JobProviderNeed): T | undefined {
  for (const [id, providers] of users) {
    if (!need) return id;
    if (need === "tushare-or-fuyao" && (providers.has("tushare") || providers.has("fuyao"))) return id;
    if (need === "tushare" && providers.has("tushare")) return id;
    if (need === "fuyao" && providers.has("fuyao")) return id;
  }
  return undefined;
}
