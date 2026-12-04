/**
 * Extra research-sandbox falsifications from report §8:
 * - signal_delay: later fills / +1 day → report return decay & fillability change
 * - label_shuffle: destroy label correspondence → must not keep promotable edge
 * - data_missing: mask inputs by missingness → coverage drop + explicit warn (null≠silent 0)
 *
 * Does not invent ticks, available_time, or sellRef from buy auction.
 * Does not touch official 09:26.
 */

import { mean, zscore } from "./factors";
import { bookReturn, type ResearchDay } from "./iteration";
import type { FalsificationCaseResult } from "./strict-validation";

const MIN_COMPARE_DAYS = 5;

function scoresFor(day: ResearchDay, weights: Record<string, number>): Map<string, number> {
  const ids = Object.keys(weights);
  const z = Object.fromEntries(ids.map((id) => [id, zscore(new Map(day.rows.map((row) => [row.code, row.factors[id] ?? null])))]));
  return new Map(day.rows.map((row) => [row.code, ids.reduce((sum, id) => sum + (z[id]?.get(row.code) ?? 0) * (weights[id] ?? 0), 0)]));
}

function mulberry32(seed: number) {
  let t = seed >>> 0;
  return () => {
    t += 0x6d2b79f5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

function seriesAvgNet(
  days: ResearchDay[],
  weights: Record<string, number>,
  topK: number,
  quantile: number,
): { avgNet: number | null; trades: number; daysWithTrades: number } {
  const nets: number[] = [];
  let trades = 0;
  let daysWithTrades = 0;
  for (const day of days) {
    const book = bookReturn(day, scoresFor(day, weights), topK, quantile);
    if (book.net != null) {
      nets.push(book.net);
      trades += book.trades;
      daysWithTrades += 1;
    }
  }
  return { avgNet: nets.length ? mean(nets) : null, trades, daysWithTrades };
}

/**
 * Signal delay: keep day-T scores, apply day-(T+1) fwdNet/fill for the same codes
 * (execute one session later). Must report decay and fillability change.
 */
export function falsifySignalDelay(
  days: ResearchDay[],
  weights: Record<string, number>,
  topK: number,
  quantile: number,
): FalsificationCaseResult {
  const ordered = [...days].sort((a, b) => a.date.localeCompare(b.date));
  if (ordered.length < MIN_COMPARE_DAYS + 1) {
    return {
      id: "signal_delay",
      ok: false,
      detail: `证据不足：研究日 ${ordered.length} < ${MIN_COMPARE_DAYS + 1}，无法做信号延迟对比（不编造）`,
    };
  }

  const baselineNets: number[] = [];
  const delayedNets: number[] = [];
  let baselineTrades = 0;
  let delayedTrades = 0;
  let compared = 0;

  for (let i = 0; i < ordered.length - 1; i++) {
    const day = ordered[i]!;
    const next = ordered[i + 1]!;
    const scores = scoresFor(day, weights);
    const base = bookReturn(day, scores, topK, quantile);
    const remapped: ResearchDay = {
      date: day.date,
      rows: day.rows.map((row) => {
        const n = next.rows.find((r) => r.code === row.code);
        return {
          ...row,
          // Later session's label/fill only — never invent.
          fwdNet: n?.fwdNet ?? null,
          fill: n?.fill,
        };
      }),
    };
    const delayed = bookReturn(remapped, scores, topK, quantile);
    if (base.net != null) {
      baselineNets.push(base.net);
      baselineTrades += base.trades;
    }
    if (delayed.net != null) {
      delayedNets.push(delayed.net);
      delayedTrades += delayed.trades;
    }
    if (base.net != null || delayed.net != null) compared += 1;
  }

  if (compared < MIN_COMPARE_DAYS || !baselineNets.length) {
    return {
      id: "signal_delay",
      ok: false,
      detail: `证据不足：可对比日 ${compared}／基线有成交日 ${baselineNets.length}，无法报告延迟衰减`,
    };
  }

  const baseAvg = mean(baselineNets)!;
  const delayAvg = delayedNets.length ? mean(delayedNets)! : null;
  const decay = delayAvg == null ? null : delayAvg - baseAvg;
  const fillDelta = delayedTrades - baselineTrades;
  const warn = delayAvg != null && delayAvg > baseAvg + 1e-12
    ? "注意：延迟一日收益高于基线，需人工复核是否依赖不可实现的即时成交"
    : "延迟未优于基线";
  const detail = [
    `基线 avgNet=${baseAvg.toFixed(6)} trades=${baselineTrades}`,
    delayAvg == null ? "延迟一日无可用成交" : `延迟一日 avgNet=${delayAvg.toFixed(6)} trades=${delayedTrades}`,
    decay == null ? "衰减=n/a" : `收益变化(延迟−基线)=${decay.toFixed(6)}`,
    `可成交变化 Δtrades=${fillDelta}`,
    warn,
  ].join("；");

  // Pass when decay/fillability are reported (report §8). Insufficient already returned above.
  return { id: "signal_delay", ok: true, detail: `${detail}；已报告衰减与可成交变化` };
}

/**
 * Shuffle fwdNet within each day (fixed seed). Shuffled book must not keep a promotable edge over real labels.
 */
export function falsifyLabelShuffle(
  days: ResearchDay[],
  weights: Record<string, number>,
  topK: number,
  quantile: number,
  seed = 42,
): FalsificationCaseResult {
  const ordered = [...days].sort((a, b) => a.date.localeCompare(b.date));
  const real = seriesAvgNet(ordered, weights, topK, quantile);
  if (real.daysWithTrades < MIN_COMPARE_DAYS || real.avgNet == null) {
    return {
      id: "label_shuffle",
      ok: false,
      detail: `证据不足：有标签成交日 ${real.daysWithTrades}，无法做打乱标签反证`,
    };
  }

  const rand = mulberry32(seed);
  const shuffled: ResearchDay[] = ordered.map((day) => {
    const labeled = day.rows.map((r) => r.fwdNet).filter((v): v is number => v != null && Number.isFinite(v));
    // Fisher–Yates on a copy of labeled nets
    const pool = [...labeled];
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [pool[i], pool[j]] = [pool[j]!, pool[i]!];
    }
    let k = 0;
    return {
      date: day.date,
      rows: day.rows.map((row) => {
        if (row.fwdNet == null || !Number.isFinite(row.fwdNet)) return { ...row, fwdNet: null };
        const fwdNet = pool[k++] ?? null;
        return { ...row, fwdNet, fill: undefined };
      }),
    };
  });

  const fake = seriesAvgNet(shuffled, weights, topK, quantile);
  const detail = [
    `真实 avgNet=${real.avgNet.toFixed(6)} trades=${real.trades}`,
    fake.avgNet == null ? "打乱后无成交" : `打乱 avgNet=${fake.avgNet.toFixed(6)} trades=${fake.trades}`,
    `seed=${seed}`,
  ].join("；");

  // Promotable advantage under shuffle ⇒ leakage / broken evaluation.
  if (fake.avgNet != null && fake.avgNet > real.avgNet + 1e-9) {
    return {
      id: "label_shuffle",
      ok: false,
      detail: `${detail}；打乱标签后仍优于真实对应，可能存在评估泄漏`,
    };
  }
  return {
    id: "label_shuffle",
    ok: true,
    detail: `${detail}；打乱后未持续得到可晋升优势`,
  };
}

function factorCoverage(days: ResearchDay[]): { cells: number; present: number; rate: number } {
  let cells = 0;
  let present = 0;
  for (const day of days) {
    for (const row of day.rows) {
      for (const v of Object.values(row.factors)) {
        cells += 1;
        if (v != null && Number.isFinite(v)) present += 1;
      }
    }
  }
  return { cells, present, rate: cells ? present / cells : 0 };
}

/**
 * Mask factor cells (seeded). Must report coverage drop and warn if null is coerced to 0 in zscore.
 */
export function falsifyDataMissing(
  days: ResearchDay[],
  weights: Record<string, number>,
  maskRate = 0.35,
  seed = 7,
): FalsificationCaseResult {
  const ordered = [...days].sort((a, b) => a.date.localeCompare(b.date));
  if (!ordered.length) {
    return { id: "data_missing", ok: false, detail: "证据不足：无研究日，无法做缺失遮蔽" };
  }
  const before = factorCoverage(ordered);
  if (before.present < 50) {
    return {
      id: "data_missing",
      ok: false,
      detail: `证据不足：非空因子格 ${before.present}，不足以抽样遮蔽`,
    };
  }

  const rand = mulberry32(seed);
  const masked: ResearchDay[] = ordered.map((day) => ({
    date: day.date,
    rows: day.rows.map((row) => {
      const factors: Record<string, number | null> = {};
      for (const [id, value] of Object.entries(row.factors)) {
        if (value != null && Number.isFinite(value) && rand() < maskRate) factors[id] = null;
        else factors[id] = value;
      }
      return { ...row, factors };
    }),
  }));
  const after = factorCoverage(masked);
  const drop = before.rate - after.rate;

  // Probe whether zscore silently maps null → 0 (current pipeline does).
  const probe = new Map<string, number | null>([["a", 1], ["b", null], ["c", 3]]);
  const z = zscore(probe);
  const nullBecameZero = z.get("b") === 0;
  const warn = nullBecameZero
    ? "告警：zscore 将 null 映射为 0（缺失可能被静默当作中性值）；研究须显式报告覆盖率，不得假装无缺失"
    : "缺失未映射为 0";

  if (!(drop > 1e-9) || after.present >= before.present) {
    return {
      id: "data_missing",
      ok: false,
      detail: `遮蔽后覆盖率未下降（前 ${before.rate.toFixed(4)} → 后 ${after.rate.toFixed(4)}）；缺失可能被静默忽略`,
    };
  }

  // Touch scores so we don't invent — just confirm pipeline still runs with nulls.
  void scoresFor(masked[0]!, weights);

  return {
    id: "data_missing",
    ok: true,
    detail: [
      `覆盖率 ${before.rate.toFixed(4)} → ${after.rate.toFixed(4)}（下降 ${drop.toFixed(4)}）`,
      `非空格 ${before.present} → ${after.present}`,
      `maskRate=${maskRate} seed=${seed}`,
      warn,
    ].join("；"),
  };
}

export function runResearchPanelFalsifications(opts: {
  days: ResearchDay[];
  weights: Record<string, number>;
  topK: number;
  minScoreQuantile: number;
}): FalsificationCaseResult[] {
  return [
    falsifySignalDelay(opts.days, opts.weights, opts.topK, opts.minScoreQuantile),
    falsifyLabelShuffle(opts.days, opts.weights, opts.topK, opts.minScoreQuantile),
    falsifyDataMissing(opts.days, opts.weights),
  ];
}
