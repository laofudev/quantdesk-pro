export interface Clock { now(): number }
export const systemClock: Clock = { now: () => Date.now() };
const dateFormatter = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" });
const timeFormatter = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
export function shDate(ts: number): string { return dateFormatter.format(ts); }
export function shHMS(ts: number): string { return timeFormatter.format(ts); }
export function shHM(ts: number): string { return shHMS(ts).slice(0, 5); }
export function shMinutes(ts: number): number { const [h = 0, m = 0] = shHM(ts).split(":").map(Number); return h * 60 + m; }
export function dateToMs(date: string): number { return shAt(date, "00:00:00"); }
export function msToDate(ms: number): string { return shDate(ms); }
export function shAt(date: string, hms: string): number {
  const [y, m, d] = date.split("-").map(Number); const [hh, mm, ss] = hms.split(":").map(Number);
  const desired = Date.UTC(y!, m! - 1, d!, hh!, mm!, ss!);
  const sample = new Date(desired);
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(sample);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const represented = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return desired + (desired - represented);
}
export function shEndOfDay(ts: number): number { return shAt(shDate(ts), "23:59:59"); }
export type SessionPhase = "closed" | "premarket" | "auction_cancellable" | "auction_locked" | "auction_matched" | "am" | "lunch" | "pm" | "close_auction" | "after";
export function sessionPhase(ts: number, isTradingDay: boolean): SessionPhase {
  if (!isTradingDay) return "closed";
  const s = shHMS(ts);
  if (s < "09:15:00") return "premarket";
  if (s < "09:20:00") return "auction_cancellable";
  if (s < "09:25:00") return "auction_locked";
  if (s < "09:30:00") return "auction_matched";
  if (s <= "11:30:00") return "am";
  if (s < "13:00:00") return "lunch";
  if (s < "14:57:00") return "pm";
  if (s < "15:00:00") return "close_auction";
  return "after";
}
