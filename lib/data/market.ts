/**
 * 市场数据装配层（纯扶摇）
 *
 * 职责：把扶摇多个端点合并成引擎可直接消费的 Quote[] 与上下文。
 *
 * 关键补齐（扶摇快照本身没有的字段）：
 * - 名称          ← meta/tickers/list（一次拿全 5578 只）
 * - 流通市值      ← auction/snapshot.float_market_cap
 * - 换手率        ← 成交额 / 流通市值 × 100（推导）
 * - 行业          ← 390 个概念板块成分反查 → 归并到 31 个一级行业
 * - 量比 / 60日涨幅 ← 候选池 K 线推导
 */
import { cached, endOfDayTTL, SNAPSHOT_TTL } from "@/lib/cache";
import {
  FuyaoCtx,
  getAuctionSnapshot,
  getIndexCatalog,
  getIndexConstituents,
  getIndexSnapshot,
  getMarketSnapshot,
  getTickerUniverse,
  getTradingDays,
  getValuations,
} from "@/lib/providers/fuyao";
import { CONCEPT_TO_INDUSTRY, FALLBACK_INDUSTRY, industryOfConcept } from "@/lib/data/industry";
import type { Quote, SnapshotResult } from "@/lib/types";

/** 行业映射结果 */
export interface IndustryMap {
  /** 个股 → 一级行业 */
  byCode: Map<string, string>;
  /** 概念名 → 指数代码（用于取板块涨幅） */
  conceptIndex: Map<string, string>;
  /** 行业 → 概念名列表（取板块涨幅时用最贴近的） */
  industryConcepts: Map<string, string[]>;
  /** 已归类个股数 */
  mapped: number;
}

/**
 * 行业归属：遍历 390 个同花顺概念板块的成分股，
 * 把每个个股归入其「最窄」概念（成分最少的概念最具体）对应的一级行业。
 *
 * 成本：390 次请求（6 路并发实测约 12s），当日缓存。
 */
export async function buildIndustryMap(ctx: FuyaoCtx): Promise<IndustryMap | null> {
  const catalog = await cached("industry_catalog", endOfDayTTL(), () => getIndexCatalog(ctx));
  if (!catalog || catalog.length === 0) return null;

  const conceptIndex = new Map<string, string>();
  const industryConcepts = new Map<string, string[]>();
  for (const item of catalog) {
    conceptIndex.set(item.name, item.code);
    const ind = industryOfConcept(item.name);
    if (!ind) continue;
    const list = industryConcepts.get(ind) ?? [];
    list.push(item.name);
    industryConcepts.set(ind, list);
  }

  // 概念 → 成分股（并发 6 路）
  const conceptStocks = new Map<string, string[]>();
  let cursor = 0;
  await Promise.all(
    Array.from({ length: 6 }, async () => {
      while (cursor < catalog.length) {
        const item = catalog[cursor++];
        const list = await getIndexConstituents(ctx, item.code);
        if (list && list.length > 0) conceptStocks.set(item.name, list.map((s) => s.code));
        await new Promise((r) => setTimeout(r, 50));
      }
    })
  );

  // 个股 → 概念集合；取最窄概念归类
  const codeConcepts = new Map<string, string[]>();
  for (const [concept, codes] of conceptStocks) {
    for (const code of codes) {
      const list = codeConcepts.get(code) ?? [];
      list.push(concept);
      codeConcepts.set(code, list);
    }
  }

  const byCode = new Map<string, string>();
  for (const [code, concepts] of codeConcepts) {
    // 优先取归入真实行业、且成分最少的概念（最具体）
    const candidates = concepts
      .map((c) => ({ c, n: conceptStocks.get(c)?.length ?? 9999, ind: industryOfConcept(c) }))
      .filter((x) => x.ind !== undefined)
      .sort((a, b) => a.n - b.n);
    byCode.set(code, candidates.length > 0 ? (candidates[0].ind as string) : FALLBACK_INDUSTRY);
  }

  return { byCode, conceptIndex, industryConcepts, mapped: byCode.size };
}

/**
 * 全市场快照装配：快照 + 名称 + 流通市值 + 换手率推导 + 行业归属。
 */
export async function loadMarket(ctx: FuyaoCtx): Promise<SnapshotResult & { industryMap: IndustryMap | null }> {
  const cachedResult = await cached<SnapshotResult>("market_snapshot", SNAPSHOT_TTL, async () => {
    const [snap, universe, industryMap] = await Promise.all([
      getMarketSnapshot(ctx),
      getTickerUniverse(ctx),
      buildIndustryMap(ctx),
    ]);
    if (!snap || snap.quotes.length === 0) {
      return {
        quotes: [],
        source: "neutral",
        degraded: true,
        message: "扶摇快照不可用（请检查 API Key 与网络）",
      } satisfies SnapshotResult;
    }

    const quotes: Quote[] = snap.quotes;
    // 名称回填
    if (universe) {
      for (const q of quotes) {
        const n = universe.get(q.code);
        if (n) q.name = n;
      }
    }
    // 行业归属
    if (industryMap) {
      for (const q of quotes) {
        const ind = industryMap.byCode.get(q.code);
        if (ind) q.industry = ind;
      }
    }
    // 换手率需要流通市值 → 走竞价快照（分批 100，全市场约 56 批）
    const codes = quotes.map((q) => q.code);
    const auction = await getAuctionSnapshot(ctx, codes);
    if (auction) {
      for (const q of quotes) {
        const a = auction.get(q.code);
        if (!a) continue;
        if (a.name) q.name = q.name ?? a.name;
        if (a.floatMcap) {
          q.floatMcap = a.floatMcap;
          q.circMcap = a.floatMcap;
          if (a.floatMcap > 0) q.turnover = (q.amount / a.floatMcap) * 100;
        }
      }
    }

    const missingNames = quotes.filter((q) => !q.name).length;
    const missingTurnover = quotes.filter((q) => q.turnover <= 0).length;
    const industryMapped = quotes.filter((q) => q.industry).length;
    const incomplete = snap.missing > 0;

    return {
      quotes,
      source: "fuyao",
      degraded: missingTurnover > quotes.length * 0.3 || incomplete,
      tradeDate: new Date().toISOString().slice(0, 10),
      message:
        missingNames > 0
          ? `${missingNames} 只缺少名称`
          : missingTurnover > quotes.length * 0.3
            ? `${missingTurnover} 只缺少流通市值（换手率无法推导），初筛可能失真`
            : incomplete
              ? `快照有 ${snap.missing} 页缺失，涨跌统计可能失真`
              : undefined,
    } satisfies SnapshotResult;
  });

  const industryMap = await cached<IndustryMap>("industry_map", endOfDayTTL(), () => buildIndustryMap(ctx));
  const base: SnapshotResult = cachedResult ?? {
    quotes: [],
    source: "neutral",
    degraded: true,
    message: "行情缓存为空，请稍后重试",
  };
  return { ...base, industryMap };
}

/** 候选股估值（PE/PB），分批 100 */
export async function loadValuations(
  ctx: FuyaoCtx,
  codes: string[]
): Promise<Map<string, { pe?: number; pb?: number; name?: string }> | null> {
  if (codes.length === 0) return null;
  return cached(`valuations_${codes.length}_${codes[0] ?? ""}`, endOfDayTTL(), () => getValuations(ctx, codes));
}

/** 行业板块涨幅：行业 → 涨幅 %（取该行业下涨幅最高概念的板块涨幅，代表最强主线） */
export async function loadSectorPerformance(
  ctx: FuyaoCtx,
  map: IndustryMap
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  // 收集所有行业对应的概念指数代码
  const codeToIndustry = new Map<string, string>();
  for (const [industry, concepts] of map.industryConcepts) {
    for (const c of concepts) {
      const code = map.conceptIndex.get(c);
      if (code) codeToIndustry.set(code, industry);
    }
  }
  if (codeToIndustry.size === 0) return out;
  const snap = await cached(`index_snap_${codeToIndustry.size}`, 30 * 60 * 1000, () =>
    getIndexSnapshot(ctx, Array.from(codeToIndustry.keys()))
  );
  if (!snap) return out;
  for (const [code, pct] of snap) {
    const ind = codeToIndustry.get(code);
    if (!ind) continue;
    const prev = out.get(ind);
    if (prev === undefined || pct > prev) out.set(ind, pct);
  }
  return out;
}

/** 交易日历 */
export async function loadTradingDays(ctx: FuyaoCtx): Promise<string[] | null> {
  return cached("trading_days", endOfDayTTL(), () => getTradingDays(ctx));
}

export { CONCEPT_TO_INDUSTRY };
