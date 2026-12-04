/** Cross-sectional cleanup used by Q1 when the matching settings are on. */

const MAD_K = 5;
const MAD_SCALE = 1.4826;
const MIN_NEUTRAL_SAMPLE = 30;

export function madClip(values: Map<string, number | null>, k = MAD_K): Map<string, number | null> {
  const valid = [...values.values()].filter((value): value is number => value !== null && Number.isFinite(value));
  if (valid.length < 3) return new Map(values);
  const med = median(valid);
  const mad = median(valid.map((value) => Math.abs(value - med)));
  const scale = MAD_SCALE * mad;
  if (scale === 0) return new Map(values);
  const low = med - k * scale;
  const high = med + k * scale;
  return new Map([...values].map(([code, value]) => [
    code,
    value === null || !Number.isFinite(value) ? null : Math.min(high, Math.max(low, value)),
  ]));
}

export function neutralize(
  values: Map<string, number | null>,
  industry: Map<string, string>,
  logMcap: Map<string, number | null>,
): { residuals: Map<string, number | null>; applied: boolean } {
  const rows = [...values.entries()].filter((entry): entry is [string, number] => entry[1] !== null && Number.isFinite(entry[1]));
  if (rows.length < MIN_NEUTRAL_SAMPLE) return { residuals: new Map(values), applied: false };
  const counts = new Map<string, number>();
  for (const [code] of rows) {
    const name = industry.get(code) || "未知";
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const base = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? "未知";
  const dummies = [...counts.keys()].filter((name) => name !== base).sort();
  const mcaps = rows.map(([code]) => logMcap.get(code)).filter((value): value is number => value !== null && value !== undefined && Number.isFinite(value));
  const useMcap = mcaps.length >= MIN_NEUTRAL_SAMPLE && variance(mcaps) > 1e-12;
  const width = 1 + dummies.length + (useMcap ? 1 : 0);
  const xtx = Array.from({ length: width }, () => Array<number>(width).fill(0));
  const xty = Array<number>(width).fill(0);
  const design = new Map<string, number[]>();
  for (const [code, value] of rows) {
    const x = Array<number>(width).fill(0);
    x[0] = 1;
    const slot = dummies.indexOf(industry.get(code) || "未知");
    if (slot >= 0) x[1 + slot] = 1;
    if (useMcap) {
      const cap = logMcap.get(code);
      x[width - 1] = cap !== null && cap !== undefined && Number.isFinite(cap) ? cap : 0;
    }
    design.set(code, x);
    for (let i = 0; i < width; i++) {
      xty[i] += x[i]! * value;
      for (let j = 0; j < width; j++) xtx[i]![j] += x[i]! * x[j]!;
    }
  }
  const beta = solve(xtx, xty);
  if (!beta) return { residuals: new Map(values), applied: false };
  const residuals = new Map<string, number | null>();
  for (const [code, value] of values) {
    const x = design.get(code);
    if (value === null || !Number.isFinite(value) || !x) {
      residuals.set(code, value === null || !Number.isFinite(value) ? null : value);
      continue;
    }
    let fitted = 0;
    for (let i = 0; i < width; i++) fitted += x[i]! * beta[i]!;
    residuals.set(code, value - fitted);
  }
  return { residuals, applied: true };
}

export function prepareFactor(
  raw: Map<string, number | null>,
  opts: { mad: boolean; neutralize: boolean; industry: Map<string, string>; logMcap: Map<string, number | null> },
): { z: Map<string, number>; coverage: number; neutralized: boolean } {
  const finite = [...raw.values()].filter((value) => value !== null && Number.isFinite(value)).length;
  const coverage = raw.size ? finite / raw.size : 0;
  if (!finite) return { z: new Map([...raw.keys()].map((code) => [code, 0])), coverage: 0, neutralized: false };
  let values: Map<string, number | null> = opts.mad ? madClip(raw) : new Map(raw);
  let neutralized = false;
  if (opts.neutralize) {
    const out = neutralize(values, opts.industry, opts.logMcap);
    values = out.residuals;
    neutralized = out.applied;
  }
  return { z: zscore(values), coverage, neutralized };
}

function zscore(values: Map<string, number | null>): Map<string, number> {
  const valid = [...values.values()].filter((value): value is number => value !== null && Number.isFinite(value));
  const avg = valid.reduce((sum, value) => sum + value, 0) / (valid.length || 1);
  const sd = Math.sqrt(valid.reduce((sum, value) => sum + (value - avg) ** 2, 0) / (valid.length || 1)) || 1;
  return new Map([...values].map(([code, value]) => [code, value === null || !Number.isFinite(value) ? 0 : (value - avg) / sd]));
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function variance(values: number[]): number {
  const avg = values.reduce((sum, value) => sum + value, 0) / values.length;
  return values.reduce((sum, value) => sum + (value - avg) ** 2, 0) / values.length;
}

function solve(matrix: number[][], target: number[]): number[] | null {
  const n = target.length;
  const a = matrix.map((row, i) => [...row, target[i]!]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let row = col + 1; row < n; row++) if (Math.abs(a[row]![col]!) > Math.abs(a[pivot]![col]!)) pivot = row;
    if (Math.abs(a[pivot]![col]!) < 1e-12) return null;
    if (pivot !== col) [a[col], a[pivot]] = [a[pivot]!, a[col]!];
    const div = a[col]![col]!;
    for (let j = col; j <= n; j++) a[col]![j] /= div;
    for (let row = 0; row < n; row++) {
      if (row === col) continue;
      const factor = a[row]![col]!;
      for (let j = col; j <= n; j++) a[row]![j] -= factor * a[col]![j]!;
    }
  }
  return a.map((row) => row[n]!);
}
