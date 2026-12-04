import { shDate, shHMS } from "./time";

export type BarFreshness = "complete" | "partial" | "future";

export interface BarIdentity {
  date: string;
  complete: boolean;
}

/** A bar dated today is complete only at or after the Shanghai cash close. */
export function classifyDailyBar(barDate: string, asOf: number): BarFreshness {
  const today = shDate(asOf);
  if (barDate > today) return "future";
  if (barDate < today) return "complete";
  return shHMS(asOf) >= "15:00:00" ? "complete" : "partial";
}

export function mergeDailyBar<T extends BarIdentity>(existing: T | null, incoming: T): T {
  if (existing?.complete && !incoming.complete) return existing;
  return incoming;
}

export function isVisibleSignalBar(bar: BarIdentity, endExclusive: string): boolean {
  return bar.complete && bar.date < endExclusive;
}

export function addCalendarDays(date: string, days: number): string {
  const noon = Date.parse(`${date}T04:00:00Z`) + days * 86_400_000;
  return shDate(noon);
}

export function dateSpans(from: string, to: string, maxDays = 360): { from: string; to: string }[] {
  if (from > to) return [];
  const spans: { from: string; to: string }[] = [];
  let cursor = from;
  while (cursor <= to) {
    const end = addCalendarDays(cursor, maxDays - 1);
    const capped = end < to ? end : to;
    spans.push({ from: cursor, to: capped });
    if (capped >= to) break;
    cursor = addCalendarDays(capped, 1);
  }
  return spans;
}

export interface PlannedBar extends BarIdentity {
  code: string;
  open: number;
  high: number;
  low: number;
  close: number;
  preClose?: number | null;
  volume: number;
  amount?: number | null;
}

export function planBarWrites(bars: PlannedBar[], asOf: number): {
  upserts: PlannedBar[];
  droppedPartial: number;
  droppedFuture: number;
} {
  let droppedPartial = 0;
  let droppedFuture = 0;
  const upserts: PlannedBar[] = [];
  for (const bar of bars) {
    const freshness = classifyDailyBar(bar.date, asOf);
    if (freshness === "future") {
      droppedFuture += 1;
      continue;
    }
    if (freshness === "partial") {
      droppedPartial += 1;
      continue;
    }
    upserts.push({ ...bar, complete: true });
  }
  return { upserts, droppedPartial, droppedFuture };
}
