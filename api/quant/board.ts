export type Board = "SH_MAIN" | "SZ_MAIN" | "CHINEXT" | "STAR" | "BSE" | "B_SHARE" | "UNKNOWN";
export interface LimitRule { up: number; down: number; noLimit: boolean }
export function normalizeCode(raw: string): string {
  const code = raw.trim().toUpperCase();
  if (/^\d{6}\.(SH|SZ|BJ)$/.test(code)) return code;
  const six = code.replace(/\D/g, "").slice(0, 6);
  if (/^(60|68|90)/.test(six)) return `${six}.SH`;
  if (/^(00|30|20)/.test(six)) return `${six}.SZ`;
  if (/^(8|4|92)/.test(six)) return `${six}.BJ`;
  return code;
}
export function boardOf(raw: string): Board {
  const code = normalizeCode(raw); const n = code.slice(0, 6);
  if (code.endsWith(".BJ") || /^(8|4|920)/.test(n)) return "BSE";
  if (/^(900|200)/.test(n)) return "B_SHARE";
  if (/^(688|689)/.test(n)) return "STAR";
  if (/^(300|301)/.test(n)) return "CHINEXT";
  if (/^(600|601|603|605)/.test(n)) return "SH_MAIN";
  if (/^(000|001|002|003)/.test(n)) return "SZ_MAIN";
  return "UNKNOWN";
}

/**
 * True for funds, ETFs, LOFs, REITs, bonds, convertibles and indices.
 * A-share common stocks, BSE and B-shares return false so the existing
 * ST / BSE / B-share switches still own those codes.
 * stock_basic only lists stocks; fund codes arrive on the auction tape.
 * Prefix is the fallback when the security list has no asset-type column.
 */
export function nonCommonStock(raw: string): boolean {
  const code = normalizeCode(raw);
  const n = code.slice(0, 6);
  if (!/^\d{6}\.(SH|SZ|BJ)$/.test(code)) return true;
  if (code.endsWith(".BJ") || /^(8|4|920)/.test(n)) return false;
  if (/^(900|200)/.test(n)) return false;
  if (code.endsWith(".SH") && /^(600|601|603|605|688|689)/.test(n)) return false;
  if (code.endsWith(".SZ") && /^(000|001|002|003|300|301)/.test(n)) return false;
  return true;
}
export function roundHalfUp2(x: number): number { return Math.floor((x + Number.EPSILON) * 100 + 0.5) / 100; }
export function ruleFor(code: string, isST: boolean, listedTradingDays = 999): LimitRule {
  if (listedTradingDays < 5) return { up: 0, down: 0, noLimit: true };
  const board = boardOf(code);
  const rate = board === "CHINEXT" || board === "STAR" ? 0.2 : board === "BSE" ? 0.3 : isST && (board === "SH_MAIN" || board === "SZ_MAIN") ? 0.05 : 0.1;
  return { up: rate, down: rate, noLimit: false };
}
export function limitPrices(preClose: number, r: LimitRule): { up: number; down: number } | null {
  if (r.noLimit || preClose <= 0) return null;
  return { up: roundHalfUp2(preClose * (1 + r.up)), down: roundHalfUp2(preClose * (1 - r.down)) };
}
export function isAtLimitUp(px: number, preClose: number, r: LimitRule): boolean { const p = limitPrices(preClose, r); return !!p && Math.abs(px - p.up) < 0.005; }
export function isAtLimitDown(px: number, preClose: number, r: LimitRule): boolean { const p = limitPrices(preClose, r); return !!p && Math.abs(px - p.down) < 0.005; }
