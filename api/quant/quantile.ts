export function filterByScoreQuantile<T extends { score: number }>(rows: T[], quantile: number): {
  kept: T[];
  threshold: number | null;
  removed: number;
} {
  if (!(quantile > 0) || rows.length === 0) return { kept: rows, threshold: null, removed: 0 };
  const sorted = rows.map((row) => row.score).sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.floor(sorted.length * quantile));
  const threshold = sorted[index] ?? sorted[0] ?? 0;
  const kept = rows.filter((row) => row.score >= threshold);
  return { kept, threshold, removed: rows.length - kept.length };
}

/** B0 1.2.0 turns the industry cap off and keeps a pure score sort. Q1 still diversifies. */
export function selectOfficialBook<T extends { industry: string }>(rows: T[], topK: number, enforceIndustryCap: boolean): T[] {
  if (!enforceIndustryCap) return rows.slice(0, topK);
  return diversifyTargets(rows, topK);
}

export function diversifyTargets<T extends { industry: string }>(rows: T[], topK: number): T[] {
  const selected: T[] = [];
  const maxIndustry = Math.ceil(topK / 4);
  for (const row of rows) {
    if (selected.length >= topK) break;
    const same = selected.filter((item) => item.industry === row.industry).length;
    if (same >= maxIndustry) continue;
    const distinct = new Set(selected.map((item) => item.industry)).size;
    if (selected.length < 3 && same >= 1 && distinct < selected.length) continue;
    selected.push(row);
  }
  return selected;
}
