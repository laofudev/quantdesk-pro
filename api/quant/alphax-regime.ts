import { REGIME_WEIGHTS, type RegimeResult } from "./b0";

/** Public market-regime read. No key. Short timeout so 09:26 is not held up. */
export const ALPHAX_REGIME_TIMEOUT_MS = 1200;
export const ALPHAX_REGIME_ORIGIN = "https://alphax-lab.com/api/market-regime";

export interface AlphaXRegime {
  marketRegimeCn: string;
  regime0830Cn: string | null;
  calibrationReason: string | null;
  /** Percent. +0.2884 means +0.29%. */
  auctionTrimmedMean: number | null;
  /** Share of names with a negative auction gap. */
  auctionDownRatio: number | null;
  circuitBreakerStatus: "RISK_OFF" | "RISK_REDUCE" | "NORMAL" | null;
  circuitBreakerReason: string | null;
  /** B0 1.4.0. The platform's 09:25 sector list, recorded only. Null when the field is absent. */
  miaKeywords0925: string[] | null;
}

const DISPLAY_TO_INTERNAL: Record<string, string> = {
  竞价极端偏弱: "大跌",
  竞价偏弱: "下跌",
  竞价极端偏强: "大涨",
  竞价偏强: "上涨",
  震荡: "震荡均衡",
};

export function alphaXRegimeUrl(date: string): string {
  return `${ALPHAX_REGIME_ORIGIN}?date=${date.replaceAll("-", "")}`;
}

export function internalRegimeName(cn: string): string {
  const text = cn.trim();
  if (REGIME_WEIGHTS[text]) return text;
  return DISPLAY_TO_INTERNAL[text] ?? "震荡均衡";
}

export function regimeLabel(regime: string): string {
  if (regime === "大跌") return "竞价极端偏弱";
  if (regime === "下跌") return "竞价偏弱";
  if (regime === "上涨") return "竞价偏强";
  if (regime === "大涨") return "竞价极端偏强";
  if (regime === "超卖反弹") return "竞价偏弱（无确认）";
  return "震荡";
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? value as Record<string, unknown> : null;
}

function finite(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

/** `mia_keywords_0925` may arrive as an array, or as one comma / 、 separated string. */
export function parseKeywordList(value: unknown): string[] | null {
  const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(/[,，、;；\s]+/) : null;
  if (!raw) return null;
  const out = raw.map((x) => (typeof x === "string" ? x.trim() : "")).filter(Boolean);
  return out.length ? [...new Set(out)] : null;
}

/** Accepts the public `{ data: {...} }` body. Missing market_regime_cn is a failed read. */
export function parseAlphaXRegime(body: unknown): AlphaXRegime | null {
  const root = asRecord(body);
  if (!root) return null;
  const data = asRecord(root.data) ?? root;
  const cn = typeof data.market_regime_cn === "string" ? data.market_regime_cn.trim() : "";
  if (!cn) return null;
  const statusRaw = typeof data.circuit_breaker_status === "string" ? data.circuit_breaker_status : "";
  const status = statusRaw === "RISK_OFF" || statusRaw === "RISK_REDUCE" || statusRaw === "NORMAL" ? statusRaw : null;
  return {
    marketRegimeCn: cn,
    regime0830Cn: typeof data.regime_0830_cn === "string" ? data.regime_0830_cn : null,
    calibrationReason: typeof data.calibration_reason === "string" ? data.calibration_reason : null,
    auctionTrimmedMean: finite(data.auction_trimmed_mean),
    auctionDownRatio: finite(data.auction_down_ratio),
    circuitBreakerStatus: status,
    circuitBreakerReason: typeof data.circuit_breaker_reason === "string" ? data.circuit_breaker_reason : null,
    miaKeywords0925: parseKeywordList(data.mia_keywords_0925),
  };
}

export async function fetchAlphaXRegime(date: string, opts?: { timeoutMs?: number; fetchImpl?: typeof fetch }): Promise<AlphaXRegime | null> {
  const timeoutMs = opts?.timeoutMs ?? ALPHAX_REGIME_TIMEOUT_MS;
  const fetchImpl = opts?.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(alphaXRegimeUrl(date), { signal: controller.signal, headers: { accept: "application/json" } });
    if (!response.ok) return null;
    return parseAlphaXRegime(await response.json());
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const cache = new Map<string, AlphaXRegime | null>();
let loaderOverride: ((date: string) => Promise<AlphaXRegime | null>) | null = null;

/** One public GET per date per process. Tests never call the network. */
export async function loadOfficialRegime(date: string): Promise<AlphaXRegime | null> {
  if (loaderOverride) return loaderOverride(date);
  if (process.env.VITEST) return null;
  if (cache.has(date)) return cache.get(date) ?? null;
  const row = await fetchAlphaXRegime(date);
  cache.set(date, row);
  return row;
}

export function setOfficialRegimeLoaderForTests(fn: ((date: string) => Promise<AlphaXRegime | null>) | null): void {
  loaderOverride = fn;
}

/**
 * Platform names are a comparison only. They do not replace the local regime or its weights.
 * 1.3.2 used this function to overwrite the decision. 1.3.3 keeps the local result.
 */
export function platformRegimeCompare(local: RegimeResult, platform: AlphaXRegime | null): { code: string; detail: string } | null {
  if (!platform) return null;
  const reason = platform.calibrationReason ?? "无 calibration_reason";
  return {
    code: "REGIME_PLATFORM_COMPARE",
    detail: `REGIME_SOURCE=LOCAL。平台对照 ${platform.marketRegimeCn}（${reason}）。本地判档 ${local.regime}，权重不用平台环境名。熔断仍可用平台 TM、下跌占比和 circuit_breaker_status。`,
  };
}

export function applyPlatformRegime(local: RegimeResult, _platform: AlphaXRegime | null): RegimeResult {
  return { ...local, source: "LOCAL", calibrationReason: null };
}
