export type ScheduledJob = {
  id: "calendarSync" | "prefetch" | "captureLive" | "captureFinal" | "captureOpen" | "eodIngest" | "settle" | "tushareSync" | "iterate" | "contrastC";
  slot: string;
  stage?: "live" | "final";
};

const LIVE = [
  { slot: "09:15:05", at: "09:15:05" },
  { slot: "09:20:05", at: "09:20:05" },
  { slot: "09:24:30", at: "09:24:30" },
];

function seconds(hms: string): number {
  const [h = 0, m = 0, s = 0] = hms.split(":").map(Number);
  return h * 3600 + m * 60 + s;
}

export function dueJobs(hms: string, isTradingDay: boolean): ScheduledJob[] {
  const jobs: ScheduledJob[] = [];
  if (hms >= "06:00:00" && hms <= "06:02:00") jobs.push({ id: "calendarSync", slot: "06:00" });
  if (!isTradingDay) return jobs;
  const sec = seconds(hms);
  if (hms >= "08:30:00" && hms <= "09:24:00") jobs.push({ id: "prefetch", slot: "08:30" });
  for (const live of LIVE) {
    const at = seconds(live.at);
    if (sec >= at && sec - at < 45) jobs.push({ id: "captureLive", slot: live.slot, stage: "live" });
  }
  if (sec >= seconds("09:25:05") && hms <= "09:40:00") {
    jobs.push({ id: "captureFinal", slot: "09:25:05", stage: "final" });
  }
  if (hms >= "09:31:00") jobs.push({ id: "captureOpen", slot: "09:31" });
  // B0 1.4.0: C-path contrast (simulation only). After 09:41, once a day, never before the official 09:26 chain is done.
  if (hms >= "09:41:00" && hms <= "15:00:00") jobs.push({ id: "contrastC", slot: "09:41" });
  if (hms >= "15:10:00") {
    jobs.push({ id: "eodIngest", slot: "15:10" });
    jobs.push({ id: "settle", slot: "15:10" });
  }
  if (hms >= "20:30:00") {
    jobs.push({ id: "tushareSync", slot: "20:30" });
    jobs.push({ id: "iterate", slot: "20:30" });
  }
  return jobs;
}

export function claimStaleMs(id: ScheduledJob["id"]): number {
  if (id === "eodIngest" || id === "tushareSync" || id === "iterate") return 90 * 60_000;
  if (id === "settle") return 30 * 60_000;
  if (id === "captureFinal") return 5 * 60_000;
  if (id === "contrastC") return 10 * 60_000;
  return 2 * 60_000;
}
