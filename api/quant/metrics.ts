export interface NavPoint { date: string; nav: number }
export interface WeightPoint { code: string; weight: number }

export function maxDrawdown(points: NavPoint[]): { maxDD: number | null; start: string | null; end: string | null } {
  if (points.length < 2) return { maxDD: null, start: null, end: null };
  let peak = points[0]!.nav;
  let peakDate = points[0]!.date;
  let maxDD = 0;
  let start = points[0]!.date;
  let end = points[0]!.date;
  for (const point of points) {
    if (point.nav >= peak) {
      peak = point.nav;
      peakDate = point.date;
    }
    const dd = point.nav / peak - 1;
    if (dd < maxDD) {
      maxDD = dd;
      start = peakDate;
      end = point.date;
    }
  }
  return { maxDD, start, end };
}

export function dailyReturns(points: NavPoint[], startNav = 1): number[] {
  const returns: number[] = [];
  let prev = startNav;
  for (const point of points) {
    if (prev > 0) returns.push(point.nav / prev - 1);
    prev = point.nav;
  }
  return returns;
}

export function annualizedReturn(points: NavPoint[], periodsPerYear = 244): number | null {
  if (!points.length || !(points[0]!.nav > 0)) return null;
  const end = points[points.length - 1]!.nav;
  if (!(end > 0)) return null;
  return end ** (periodsPerYear / points.length) - 1;
}

export function sharpeRatio(returns: number[], periodsPerYear = 244): number | null {
  if (returns.length < 2) return null;
  const mean = returns.reduce((sum, value) => sum + value, 0) / returns.length;
  const variance = returns.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (returns.length - 1);
  const sd = Math.sqrt(variance);
  if (!(sd > 0)) return null;
  return mean / sd * Math.sqrt(periodsPerYear);
}

export function nameTurnover(previous: WeightPoint[], next: WeightPoint[]): number {
  const weights = new Map<string, { prev: number; next: number }>();
  for (const row of previous) weights.set(row.code, { prev: row.weight, next: 0 });
  for (const row of next) {
    const slot = weights.get(row.code) ?? { prev: 0, next: 0 };
    slot.next = row.weight;
    weights.set(row.code, slot);
  }
  let l1 = 0;
  for (const slot of weights.values()) l1 += Math.abs(slot.next - slot.prev);
  return l1 / 2;
}

export function averageTurnover(days: WeightPoint[][]): number | null {
  if (!days.length) return null;
  let sum = days[0]!.reduce((total, row) => total + row.weight, 0);
  for (let i = 1; i < days.length; i++) sum += nameTurnover(days[i - 1]!, days[i]!);
  return sum / days.length;
}

export function performanceMetrics(points: NavPoint[], tradeRets: number[], weightDays: WeightPoint[][] = []) {
  const returns = dailyReturns(points);
  const filled = tradeRets.filter((value) => Number.isFinite(value));
  const wins = filled.filter((value) => value > 0);
  const drawdown = maxDrawdown(points);
  return {
    days: points.length,
    trades: filled.length,
    annualized: annualizedReturn(points),
    totalReturn: points.length ? points[points.length - 1]!.nav - 1 : null,
    maxDD: drawdown.maxDD,
    maxDDStart: drawdown.start,
    maxDDEnd: drawdown.end,
    sharpe: sharpeRatio(returns),
    winRate: filled.length ? wins.length / filled.length : null,
    avgNet: filled.length ? filled.reduce((sum, value) => sum + value, 0) / filled.length : null,
    turnover: averageTurnover(weightDays),
  };
}
