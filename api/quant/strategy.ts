import { createHash, randomUUID } from "node:crypto";
import { C_RANKING_PINS, type B0RunDiag, type DegradeReason, type PickDTO, type RunDTO, type StrategyConfig, type StrategyId } from "@contracts/quant";
import { alignBreaker, downRatio, exposureForMode, resolvePositionMode, skippedEntryNote } from "./breaker";
import { loadOfficialRegime, platformRegimeCompare } from "./alphax-regime";
import { B0_LOGIC_VERSION, REGIME_WEIGHTS, advShare, classifySectorHeat, grabRankByAmount, incrementalMA, judgeRegime, regimeDiagnostics, scoreCapital, scoreEthanParts, scoreLucas, scoreMia, scoreMomentum, scorePosition, scoreQuality, scoreSafety, scoreSophia, scoreT0, scoreTrend, techBonus, closeMa, weightsForRegime, type AgentWeights, type RegimeResult } from "./b0";
import {
  B0_ALIGN_GAP_DETAIL, LIVE_AGENT_WEIGHTS, LIVE_OPEN_MAX_PCT, LIVE_OPEN_MIN_PCT, PHASE1_KEEP, SECTOR_PACK_ASOF,
  applySectorPack, auctionVolumeRatio5d, auctionVolatilityPct, bestTrackScore,
  betaFromReturns, checkSophia, defenseGate, defenseIndustry, defenseScore, defenseTierForRegime,
  applyLiquidityPenalty, alphaxBoostHit, alphaxBoostPackForDate, alphaxFinal20261202, alphaxSectorBonusEnabled, b0TapeFilters, decisionAuctionRange, DEFENSE_INJECT_MAX, filterStatList, injectDefense, maxDrawdownPct, percentileMapScore, phase1Cutoff, resolveAuctionVwap, returnPct, skipWarnings, tallyFilter, vwapOpenGapStats,
  sectorPackForDate, selectElasticityByVolume, synthesize, techScore, vwapPremiumPct, type DefenseTier,
} from "./b0-align";
import { boardOf, isAtLimitDown, isAtLimitUp, nonCommonStock, ruleFor } from "./board";
import { edwinScore, onlineQ1Features, Q1_PRIORS } from "./factors";
import { prepareFactor } from "./preprocess";
import { filterByScoreQuantile, selectOfficialBook } from "./quantile";
import type { DataStore, PriorDayFact, StoreAnnouncement, StoreAuction, StoreBar, StoreValuation } from "./store";

export function configHash(config: unknown): string {
  const stable = (v: unknown): unknown => Array.isArray(v) ? v.map(stable) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, stable(x)])) : v;
  return createHash("sha1").update(JSON.stringify(stable(config))).digest("hex").slice(0, 12);
}
const clamp = (n: number, min = 0, max = 100) => Math.max(min, Math.min(max, n));
const mean = (xs: number[]) => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
const trimmedMean = (xs: number[]) => { const a = xs.filter(Number.isFinite).sort((x, y) => x - y); const k = Math.floor(a.length * 0.02); return mean(a.slice(k, a.length - k)); };
function regimeFor(tm: number | null, advRatio: number | null): string {
  if (tm === null) return "均衡"; const weak = advRatio !== null && advRatio < 0.3 ? 1 : 0;
  if (tm <= -0.0025) return weak ? (tm <= -0.008 ? "大跌" : "下跌") : "超卖反弹";
  if (tm >= 0.0025) return tm >= 0.008 ? "大涨" : weak ? "震荡偏强" : "上涨";
  return "震荡均衡";
}
export function hardBlock(code: string, name: string, a: StoreAuction, config: StrategyConfig, listed?: { name?: string | null } | null): string | null {
  // Funds/ETFs arrive on the auction tape and are not in stock_basic. Prefix first, then the security list.
  if (nonCommonStock(code)) return "NOT_COMMON_STOCK";
  if (listed !== undefined) {
    const listedName = listed?.name?.trim() ?? "";
    if (!listedName || listedName === code || listedName === code.slice(0, 6)) return "NOT_IN_UNIVERSE";
  }
  const board = boardOf(code); const isST = /ST|退/.test(name);
  if (config.excludeBSE && (board === "BSE" || board === "B_SHARE")) return "BSE_EXCLUDED";
  if (config.excludeST && isST) return "ST_EXCLUDED";
  if (!a.price || !a.preClose || !a.amount) return "NO_AUCTION_TRADE";
  const priceBand = config.priceBandEnabled ?? config.id !== "b0";
  if (priceBand && (a.price < config.minPrice || a.price > config.maxPrice)) return "PRICE_OUTSIDE";
  // B0's 500万 floor is the auction print, applied in b0TapeFilters so defense can still relax it.
  // Q1 still rejects a thin auction print here. T-1 amount is only the later ×0.5 penalty.
  if (config.id !== "b0" && a.amount < config.minAuctionAmount) return "AUCTION_AMOUNT_LOW";
  if (config.id !== "b0" && a.turnover != null && a.turnover < config.minTurnover) return "TURNOVER_LOW";
  if (config.id !== "b0" && a.volRatio != null && a.volRatio < config.minVolRatio) return "VOLUME_RATIO_LOW";
  const openBand = config.openBandEnabled ?? config.id === "b0";
  if (openBand && a.gap != null) {
    const openPct = a.gap * 100;
    if (openPct > (config.maxOpenPct ?? LIVE_OPEN_MAX_PCT)) return "OPEN_TOO_HIGH";
    if (openPct < (config.minOpenPct ?? LIVE_OPEN_MIN_PCT)) return "OPEN_TOO_LOW";
  }
  if (isAtLimitUp(a.price, a.preClose, ruleFor(code, isST))) return "LIMIT_UP_OPEN";
  return null;
}
/** 高弹性 ignores the liquidity / PE / VWAP hard filter. These reasons are still not buyable. */
const ELASTICITY_REJECT = new Set(["NOT_COMMON_STOCK", "NOT_IN_UNIVERSE", "BSE_EXCLUDED", "ST_EXCLUDED", "NO_AUCTION_TRADE", "LIMIT_UP_OPEN"]);
/** 竞价量比 = 竞价量 ÷ (近 5 日日均量 ÷ 240 分钟). Fills only rows the vendor left empty. */
export function volumeRatioFromBars(auctionVolume: number | null, avgDailyVolume: number | undefined): number | null {
  if (!auctionVolume || !avgDailyVolume || avgDailyVolume <= 0) return null;
  return auctionVolume / (avgDailyVolume / 240);
}
export function displayVolRatio(value: number | null | undefined): number | null {
  if (value != null && Number.isFinite(value) && value > 0) return value;
  return null;
}
export async function fillVolumeRatio(store: DataStore, date: string, auction: StoreAuction[]) {
  const need = auction.filter((a) => a.volRatio == null || a.volRatio <= 0);
  for (const a of need) a.volRatio = null;
  if (!need.length) return { fromBars: 0, missing: 0, missingCodes: [] as string[] };
  const avg = store.avgDailyVolume ? await store.avgDailyVolume(need.map((a) => a.code), { endExclusive: date, n: 5 }) : new Map<string, number>();
  let fromBars = 0;
  for (const a of need) { const v = volumeRatioFromBars(a.volume, avg.get(a.code)); if (v !== null) { a.volRatio = v; fromBars++; } }
  const missingCodes = need.filter((a) => a.volRatio == null || a.volRatio <= 0).map((a) => a.code);
  return { fromBars, missing: missingCodes.length, missingCodes };
}

/** (B) 竞价量比. Leaves the field null when fewer than 3 prior auction sessions exist, and the filter then skips. */
export async function fillAuctionVolumeRatio5d(store: DataStore, date: string, auction: StoreAuction[]) {
  const avg = store.avgAuctionVolume ? await store.avgAuctionVolume(auction.map((a) => a.code), { endExclusive: date, n: 5 }) : new Map<string, number>();
  let filled = 0;
  for (const row of auction) {
    const ratio = auctionVolumeRatio5d(row.volume, avg.get(row.code));
    row.auctionVolRatio5d = ratio;
    if (ratio != null) filled++;
  }
  return { filled, missing: auction.length - filled, available: !!store.avgAuctionVolume };
}

/** Human-readable degrade text so the count and why (B-shares, new listings) are visible. */
export function describeVolumeRatioMissing(codes: string[]): string {
  const unique = [...new Set(codes)];
  const bShare = unique.filter((code) => boardOf(code) === "B_SHARE");
  const other = unique.filter((code) => boardOf(code) !== "B_SHARE");
  const parts: string[] = [];
  if (bShare.length) parts.push(`B股 ${bShare.length} 只`);
  if (other.length) parts.push(`非 B 股 ${other.length} 只（多为近 5 日没有完整日线的新上市、停复牌或其他品种）`);
  const who = unique.length <= 40 ? `：${unique.join("、")}` : "";
  const why = parts.length ? `（${parts.join("，")}）` : "";
  return `有 ${unique.length} 只股票既没有竞价量比也没有近 5 日完整日线，已跳过量比过滤${why}${who}`;
}
function marketState(auction: StoreAuction[]) {
  const gaps = auction.map((a) => a.gap).filter((x): x is number => x !== null); const up = gaps.filter((x) => x > 0).length; const down = gaps.filter((x) => x < 0).length;
  const tm = trimmedMean(gaps); const advRatio = down ? up / down : up ? 1 : null;
  const sentiment = tm === null ? null : clamp(0.5 + tm * 25 + ((advRatio ?? 0.5) - 0.5) * 0.2, 0, 1);
  const exposure = tm === null || sentiment === null ? 0 : tm <= -0.015 ? 0 : sentiment < 0.2 ? 0 : sentiment < 0.4 ? 0.3 : sentiment < 0.6 ? 0.6 : 1;
  return { tm, advRatio, regime: regimeFor(tm, advRatio), sentiment, exposure, sample: gaps.length };
}
export async function decide(store: DataStore, date: string, asOf: number, strategyId: StrategyId, config: StrategyConfig, official: boolean, late: boolean): Promise<RunDTO> {
  const started = Date.now(); const stages: { name: string; ms: number }[] = []; const degrade: DegradeReason[] = [];
  let tick = Date.now(); const auction = await store.auction(date, { asOf, stage: "final", allowLate: false }); stages.push({ name: "loadAuction", ms: Date.now() - tick });
  const state = marketState(auction); const securities = new Map((await store.universe()).map((s) => [s.code, s]));
  const filled = await fillVolumeRatio(store, date, auction);
  if (filled.fromBars) degrade.push({ code: "VOL_RATIO_FROM_BARS", source: "auction/volRatio", detail: `有 ${filled.fromBars} 只股票没有现成当日量比 (A)，已按竞价量 ÷ 近 5 日每分钟均量补算。Tushare stk_auction.volume_ratio 读取时乘 2.4。这不是竞价量比 (B)`, affected: filled.fromBars, at: Date.now() });
  if (filled.missing) degrade.push({ code: "VOL_RATIO_MISSING", source: "auction/volRatio", detail: describeVolumeRatioMissing(filled.missingCodes), affected: filled.missing, at: Date.now() });
  if (strategyId === "b0") {
    const ratio5 = await fillAuctionVolumeRatio5d(store, date, auction);
    if (!ratio5.available || ratio5.filled === 0) degrade.push({ code: "AUCTION_VOL_RATIO_5D_MISSING", source: "auction/volume", detail: "没有近 5 日竞价量，竞价量比 (B) 缺失则跳过 ≥1 过滤，不拿当日量比 (A) 代替", affected: ratio5.missing, at: Date.now() });
    degrade.push({ code: "B0_ALIGN_GAPS", source: `b0/${B0_LOGIC_VERSION}`, detail: B0_ALIGN_GAP_DETAIL, at: Date.now() });
  }
  const vetoed: { code: string; reasons: string[] }[] = [];
  const industryOf = (code: string) => securities.get(code)?.industry ?? "未知";
  const nameOf = (a: StoreAuction) => a.name ?? securities.get(a.code)?.name ?? a.code;
  const openPcts = auction.map((a) => a.gap).filter((x): x is number => x !== null).map((g) => g * 100);
  const gapsByIndustry = new Map<string, number[]>();
  for (const a of auction) {
    if (a.gap == null) continue;
    const list = gapsByIndustry.get(industryOf(a.code)) ?? [];
    list.push(a.gap);
    gapsByIndustry.set(industryOf(a.code), list);
  }
  const sectorStats = new Map([...gapsByIndustry].map(([industry, gaps]) => [industry, { meanGapPct: (mean(gaps) ?? 0) * 100, count: gaps.length }]));
  const heat = classifySectorHeat(sectorStats);
  const localRegime = b0AuctionRegime(auction, industryOf, nameOf);
  const platformRegime = strategyId === "b0" ? await loadOfficialRegime(date) : null;
  const b0Regime = { ...localRegime, source: "LOCAL" as const, calibrationReason: null };
  const platformCompare = platformRegimeCompare(b0Regime, platformRegime);
  const auctionGaps = auction.map((a) => a.gap).filter((x): x is number => x !== null);
  const breaker = alignBreaker({
    tm: platformRegime?.auctionTrimmedMean ?? b0Regime.tm,
    downRatio: platformRegime?.auctionDownRatio ?? downRatio(auctionGaps),
    regime: b0Regime.regime,
    platformStatus: platformRegime?.circuitBreakerStatus,
    platformReason: platformRegime?.circuitBreakerReason,
  });
  if (strategyId === "b0") {
    for (const item of regimeDiagnostics(b0Regime)) degrade.push({ ...item, source: "b0/regime", at: Date.now() });
    if (platformCompare) degrade.push({ ...platformCompare, source: "alphax/market-regime", at: Date.now() });
  }
  const defenseTier = strategyId === "b0" ? defenseTierForRegime(b0Regime) : null;
  const filterStats = new Map<string, { rule: string; eliminated: number; skipped: number }>();
  let derivedRange = 0;
  let vwapUnitFallbacks = 0;
  const vwapOpenDiffs: number[] = [];
  for (const a of auction) {
    const resolved = resolveAuctionVwap(a.amount, a.volume, a.price);
    if (resolved.vwap != null) a.auctionVwap = resolved.vwap;
    if (resolved.unitFallback) vwapUnitFallbacks++;
    const premium = vwapPremiumPct(a.auctionVwap, a.preClose);
    if (premium != null && a.gap != null) vwapOpenDiffs.push(premium - a.gap * 100);
    const range = decisionAuctionRange(a.price);
    if (range) { a.auctionHigh = range.high; a.auctionLow = range.low; derivedRange++; }
  }
  if (strategyId === "b0" && derivedRange) degrade.push({ code: "AUCTION_RANGE_SINGLE_PRICE", source: "auction/price", detail: "09:26 的 stk_auction 和扶摇快照没有独立的竞价最高/最低。集合竞价是单一成交价，stk_auction_o 的 high/low 收盘后才有且通常等于成交价。三链都用最高=最低=成交价，波动按 0 计算，不跳过。", affected: derivedRange, at: Date.now() });
  if (strategyId === "b0" && vwapUnitFallbacks) degrade.push({ code: "VWAP_UNIT_FALLBACK", source: "auction/vwap", detail: "成交额/成交量算出的 VWAP 离竞价价超过 1%，单位对不上。这几只改用竞价价本身（集合竞价只有一个成交价，VWAP 应等于它）。", affected: vwapUnitFallbacks, at: Date.now() });
  const priorRows = new Map<string, PriorDayFact>();
  if (strategyId === "b0") {
    if (!store.priorDayFacts) degrade.push({ code: "PRIOR_DAY_UNAVAILABLE", source: "daily_basic", detail: "数据层没有昨交易日接口，全日成交额、换手、PE 和总市值无法计算", at: Date.now() });
    else {
      const loaded = await store.priorDayFacts(auction.map((a) => a.code), date);
      for (const [code, fact] of loaded.rows) priorRows.set(code, fact);
      if (!loaded.date) degrade.push({ code: "PRIOR_SESSION_MISSING", source: "trading_days", detail: "交易日历里没有决策日前一个交易日，全日成交额、换手、PE 和总市值无法计算", at: Date.now() });
      else {
        let prevN = 0;
        let earlierN = 0;
        let missingN = 0;
        for (const row of auction) {
          const fact = priorRows.get(row.code);
          if (fact?.amountSession === "earlier") earlierN += 1;
          else if (fact?.amount != null && fact.amount > 0) prevN += 1;
          else missingN += 1;
        }
        degrade.push({ code: "DAY_AMOUNT_INPUT", source: "daily_bars", detail: `昨成交额只供流动性惩罚（低于 2000 万 ×0.5），不再做 500 万硬过滤。来自 ${loaded.date} 及此前已入库日线：前一交易日 ${prevN} 只，更早会话 ${earlierN} 只，缺失 ${missingN} 只。缺失不剔除。`, affected: missingN, at: Date.now() });
      }
    }
  }
  const financeCodes = strategyId === "b0" ? auction.filter((a) => !priorRows.get(a.code)?.basicsPresent).map((a) => a.code) : [];
  const financeByNeed = new Map<string, { netMargin: number | null }>();
  for (let i = 0; i < financeCodes.length; i += 500) {
    const part = await store.financeFor(financeCodes.slice(i, i + 500), date);
    for (const [code, row] of part) financeByNeed.set(code, row);
  }
  const passed: StoreAuction[] = [];
  const defenseRelaxed: StoreAuction[] = [];
  for (const a of auction) {
    const reason = hardBlock(a.code, nameOf(a), a, config, securities.get(a.code) ?? null);
    if (reason) {
      if (strategyId === "b0") tallyFilter(filterStats, reason, "eliminated");
      vetoed.push({ code: a.code, reasons: [reason] });
      continue;
    }
    if (strategyId === "b0") {
      const fact = priorRows.get(a.code) ?? null;
      const tape = b0TapeFilters({
        openPct: a.gap == null ? null : a.gap * 100, price: a.price, preClose: a.preClose, volRatio: a.volRatio, auctionVolRatio5d: a.auctionVolRatio5d ?? null, vwap: a.auctionVwap ?? null,
        auctionAmount: a.amount,
        prior: fact ? { turnover: fact.turnover, amount: fact.amount, pe: fact.pe, peTtm: fact.peTtm, totalMcap: fact.totalMcap, basicsPresent: fact.basicsPresent } : null,
        netMargin: financeByNeed.get(a.code)?.netMargin ?? null,
        minTurnover: config.minTurnover, minAmount: config.minAuctionAmount, minVolRatio: config.minVolRatio,
      });
      for (const event of tape.events) tallyFilter(filterStats, event.rule, event.kind);
      if (tape.veto) {
        if (tape.defenseLiquidity && defenseTier && defenseIndustry(industryOf(a.code))) defenseRelaxed.push(a);
        vetoed.push({ code: a.code, reasons: [tape.veto] });
        continue;
      }
    }
    passed.push(a);
  }
  if (strategyId === "b0") degrade.push(...skipWarnings(filterStatList(filterStats)));
  const funnel = [{ step: "全市场竞价", remain: auction.length, removed: 0 }, { step: "硬过滤", remain: passed.length, removed: auction.length - passed.length }];
  if (!auction.length) degrade.push({ code: "SNAPSHOT_EMPTY", source: "auction/snapshot", detail: "该时点没有可见 final 竞价快照", at: Date.now() });
  let candidates: StoreAuction[] = [];
  let defenseSeeds: StoreAuction[] = [];
  let b0Weights: AgentWeights = LIVE_AGENT_WEIGHTS;
  let b0WeightSwitched = false;
  let b0WeightRegime = "";
  let defenseCandidateCount = 0;
  let defenseUsedCount = 0;
  let boostPack: { asOf: string; boost: readonly string[] } | null = null;
  let sectorBonusHits: string[] = [];
  const preValuations = new Map<string, StoreValuation>();
  for (const [code, fact] of priorRows) preValuations.set(code, { date: fact.date, pe: fact.pe ?? fact.peTtm, pb: fact.pb, totalMcap: fact.totalMcap });
  if (strategyId !== "b0") {
    const baseScore = (a: StoreAuction) => Math.min(a.volRatio ?? 0, 10) * 10 + Math.min((a.turnover ?? 0) * 100, 20) * 2 + ((a.gap ?? -1) >= 0 && (a.gap ?? 1) <= 0.05 ? (5 - Math.abs((a.gap ?? 0) * 100 - 2)) * 4 : (a.gap ?? 0) > 0.05 && (a.gap ?? 0) <= 0.07 ? 6 : 0);
    candidates = passed.sort((a, b) => baseScore(b) - baseScore(a)).slice(0, 200);
    funnel.push({ step: "Phase1 前 200", remain: candidates.length, removed: Math.max(0, passed.length - candidates.length) });
  } else {
    const fundamentalOk = passed;
    const tracked: { code: string; trackScore: number; row: StoreAuction }[] = [];
    for (const a of fundamentalOk) {
      const scored = bestTrackScore((a.gap ?? 0) * 100, a.volRatio);
      if (!scored) {
        const rule = a.volRatio == null ? "TRACK_VOL_MISSING" : "TRACK_REJECT";
        tallyFilter(filterStats, rule, "eliminated");
        vetoed.push({ code: a.code, reasons: [rule] });
      } else tracked.push({ code: a.code, trackScore: scored.score, row: a });
    }
    const kept = phase1Cutoff(tracked, PHASE1_KEEP);
    candidates = kept.map((row) => row.row);
    funnel.push({ step: `Phase1 轨道前 ${PHASE1_KEEP}`, remain: candidates.length, removed: Math.max(0, fundamentalOk.length - candidates.length) });
    if (defenseTier) {
      const pool = [...fundamentalOk, ...defenseRelaxed].filter((a) => defenseIndustry(industryOf(a.code)));
      const seen = new Set<string>();
      defenseSeeds = pool.filter((a) => {
        if (seen.has(a.code)) return false;
        const openPct = (a.gap ?? 0) * 100;
        if (openPct < defenseTier.openMin || openPct > defenseTier.openMaxBand) return false;
        if (a.volRatio == null || a.volRatio < defenseTier.phase1MinVr || a.volRatio > 5) return false;
        seen.add(a.code);
        return true;
      }).sort((a, b) => (priorRows.get(b.code)?.amount ?? 0) - (priorRows.get(a.code)?.amount ?? 0)).slice(0, defenseTier.maxCount);
    }
  }
  const elasticityUniverse = strategyId === "b0" ? auction.filter((a) => {
    const reason = hardBlock(a.code, nameOf(a), a, config, securities.get(a.code) ?? null);
    return !(reason && ELASTICITY_REJECT.has(reason));
  }) : [];
  const barCodes = [...new Map([...candidates, ...defenseSeeds].map((a) => [a.code, a])).values()];
  tick = Date.now(); const barPanel = new Map<string, StoreBar[]>();
  await Promise.all(barCodes.map(async (a) => barPanel.set(a.code, await store.bars(a.code, { endExclusive: date, n: 250 })))); stages.push({ name: "loadBarsPIT", ms: Date.now() - tick });
  if (candidates.length && [...barPanel.values()].every((b) => !b.length)) degrade.push({ code: "BARS_EMPTY", source: "daily_bars", detail: "候选股在决策日前没有完整日线，技术面/动量/安全分按中性 50 处理；请在数据页回填 Tushare 日线", affected: candidates.length, at: Date.now() });
  tick = Date.now(); const picks: PickDTO[] = [];
  let channels: RunDTO["channels"];
  let defenseBook: PickDTO[] = [];
  const financeByCode = await store.financeFor([...new Set([...candidates, ...defenseSeeds].map((a) => a.code))], date);
  if (strategyId === "b0") {
  const grabRank = grabRankByAmount(auction);
  const auxCodes = barCodes.map((a) => a.code);
  const valuations = preValuations;
  const limits = store.limitContext ? await store.limitContext(date) : { prevTradingDay: null, prevLimitUp: new Set<string>(), streak: new Map<string, number>(), available: false };
  const notices = store.announcementsFor ? await store.announcementsFor(auxCodes, date, asOf) : new Map<string, StoreAnnouncement[]>();
  if (candidates.length && (!store.valuationsFor || valuations.size === 0)) degrade.push({ code: "VALUATION_MISSING", source: "tushare/daily_basic", detail: "决策日前没有日线估值（PE/PB），质量分按中性 50；请在 08:30 预取或晚间 Tushare 同步后补齐", affected: candidates.length - valuations.size, at: Date.now() });
  else if (valuations.size < candidates.length) degrade.push({ code: "VALUATION_PARTIAL", source: "tushare/daily_basic", detail: "部分候选没有决策日前的 PE/PB，质量分该项按缺失处理", affected: candidates.length - valuations.size, at: Date.now() });
  if (!limits.available) degrade.push({ code: "LIMIT_LIST_MISSING", source: "tushare/limit_list_d", detail: "没有决策日前一交易日的涨跌停列表，一致性陷阱与连板按未知处理（不加分不否决）", at: Date.now() });
  if (!store.announcementsFor) degrade.push({ code: "ANNOUNCE_MISSING", source: "tushare/announcements", detail: "公告表不可用，催化与利空按中性处理。无全文公告权限时只使用回购/股东增减持/业绩预告", at: Date.now() });
  else degrade.push({ code: "ANNOUNCE_STRUCTURED_ONLY", source: "tushare/announcements", detail: "没有全文公告接口权限，催化只覆盖回购、增持、减持、预增、预亏；立案类利空无法识别", at: Date.now() });

  if (!openPcts.length) degrade.push({ code: "REGIME_NEUTRAL", source: "auction/gap", detail: "没有可用竞价涨幅，内部环境记为「均衡」，权重 20/20/20/20/20", at: Date.now() });
  const weightChoice = weightsForRegime(b0Regime.regime);
  b0Weights = weightChoice.weights;
  b0WeightSwitched = weightChoice.known;
  b0WeightRegime = weightChoice.known ? b0Regime.regime : "震荡均衡";
  const wNow = weightChoice.weights;
  const weightPct = `${Math.round(wNow.ethan * 100)}/${Math.round(wNow.lucas * 100)}/${Math.round(wNow.edwin * 100)}/${Math.round(wNow.sophia * 100)}/${Math.round(wNow.mia * 100)}`;
  if (weightChoice.known) {
    degrade.push({ code: "AGENT_WEIGHTS_REGIME", source: "b0/weights", detail: `${b0Regime.regime}（${b0Regime.label}）使用 ${weightPct}。按内部环境名查九档表，不按展示标签。`, at: Date.now() });
  } else {
    degrade.push({ code: "AGENT_WEIGHTS_FIXED", source: "b0/weights", detail: `未知环境「${b0Regime.regime}」没有权重行，回退到震荡均衡 ${weightPct}。不用 DEFAULT_WEIGHTS。`, at: Date.now() });
  }

    const industryCounts = new Map<string, number>();
    const industryRank = new Map<string, string[]>();
    candidates.forEach((a) => {
      const i = securities.get(a.code)?.industry ?? "未知";
      industryCounts.set(i, (industryCounts.get(i) ?? 0) + 1);
      const list = industryRank.get(i) ?? [];
      list.push(a.code);
      industryRank.set(i, list);
    });
    // Official 09:26 B0 always uses C ranking pins (12-02 synth on; sector bonus / auction-small off).
    // Shadow/backtest still follow the saved switches. Do not depend on a default-off saved alphaxSynth.
    const useAlphaxSynth = strategyId === "b0" && (official ? C_RANKING_PINS.alphaxSynth : config.alphaxSynth === true);
    const useAlphaxSectorBonus = strategyId === "b0" && !official && alphaxSectorBonusEnabled(false, config.alphaxSectorBonus);
    boostPack = useAlphaxSectorBonus ? alphaxBoostPackForDate(date) : null;
    sectorBonusHits = [];
    if (strategyId === "b0" && useAlphaxSynth) {
      degrade.push({
        code: "ALPHAX_SYNTH",
        source: "b0/score",
        detail: official
          ? "正式 09:26 按 C 的 2026-12-02 合成公式排序（合成开、粗行业加成关、竞价小额关）。九档权重分仍写在每只说明里。"
          : "影子和回测按 2026-12-02 合成公式排序。九档权重分写在每只说明里，两列并排。",
        at: Date.now(),
      });
    }
    if (strategyId === "b0" && !official && config.alphaxSectorBonus === true) {
      degrade.push({
        code: "ALPHAX_SECTOR_BONUS",
        source: "b0/score",
        detail: boostPack
            ? `影子和回测粗行业板块加成开启。名单日期 ${boostPack.asOf}。粗 industry 字面命中当日利好词后，Lucas×1.5 再最终分×1.08。不用 ths_industry，不否决警告行业。`
            : `影子和回测粗行业板块加成开启，但没有决策日 ${date} 的同日利好名单，本轮不加。`,
        at: Date.now(),
      });
      if (!official && !boostPack) {
        degrade.push({
          code: "ALPHAX_BOOST_PACK_DATE",
          source: "b0/sector",
          detail: `Alpha-X 利好名单没有决策日 ${date} 这一天，板块加成全部不用。`,
          at: Date.now(),
        });
      }
    }
    if (strategyId === "b0" && date !== SECTOR_PACK_ASOF) {
      degrade.push({ code: "SECTOR_PACK_DATE", source: "b0/sector", detail: `板块名单日期 ${SECTOR_PACK_ASOF} 不等于决策日 ${date}，全部不用。Lucas 用竞价均涨幅前/后 20%。回测日期同样不用这份名单。`, at: Date.now() });
    }
    // Official pins smallAmountByAuction off (C); synth path already has its own auction-amount mult.
    const smallAmountByAuction = strategyId === "b0" && !official && config.smallAmountByAuction === true;
    const scorePoolName = (a: StoreAuction): { vetoed: boolean; reasons: string[]; pick: PickDTO | null } => {
      const sec = securities.get(a.code); const name = a.name ?? sec?.name ?? a.code; const bars = barPanel.get(a.code) ?? []; const O = a.price!; const gap = (a.gap ?? 0) * 100;
      const closes = bars.map((b) => b.close);
      const ma5 = incrementalMA(closeMa(closes, 5), 5, O), ma20 = incrementalMA(closeMa(closes, 20), 20, O), ma60 = incrementalMA(closeMa(closes, 60), 60, O);
      const trend = scoreTrend(ma5, ma20, ma60);
      const amounts = bars.slice(-5).map((b) => b.amount ?? 0);
      const volExpansion = amounts.length >= 5 ? (mean(amounts.slice(-3)) ?? 0) / (mean(amounts.slice(0, 2)) || 1) : null;
      const capital = scoreCapital({ volumeExpansion: volExpansion, grabRankPct: grabRank.get(a.code) ?? null, streak: limits.streak.get(a.code) ?? null });
      const valuation = valuations.get(a.code);
      const fin = financeByCode.get(a.code) ?? null;
      const quality = scoreQuality({ pe: valuation?.pe ?? null, pb: valuation?.pb ?? null, roe: fin?.roe ?? null });
      const position = scorePosition(O, ma5, ma20);
      const r60 = bars.length > 60 ? bars.at(-1)!.close / bars.at(-61)!.close - 1 : bars.length > 20 ? bars.at(-1)!.close / bars.at(-21)!.close - 1 : null;
      const momentum = scoreMomentum(r60);
      const amp20 = mean(bars.slice(-20).map((b, i, arr) => (b.high - b.low) / (arr[i - 1]?.close ?? b.preClose ?? b.close)));
      const safety = scoreSafety(amp20);
      const high20 = Math.max(...bars.slice(-20).map((b) => b.high), 0);
      const high250 = Math.max(...bars.slice(-250).map((b) => b.high), 0);
      const low20 = bars.length ? Math.min(...bars.slice(-20).map((b) => b.low)) : 0;
      const { bonus, hits } = techBonus({ volRatio: a.volRatio, gapPct: gap, price: O, ma5, ma20, ma60, high20, high250, low20 });
      const ethan = scoreEthanParts({ trend, capital, quality, position, momentum, safety, tech_bonus: bonus, bonus_hits: hits });
      const sophiaMa5 = closeMa(closes, 5);
      const bias5Pct = sophiaMa5 && sophiaMa5 > 0 ? (O / sophiaMa5 - 1) * 100 : 0;
      const prev = bars.at(-1);
      const prevPrev = bars.at(-2);
      const prevClose = prevPrev?.close ?? prev?.preClose ?? prev?.close;
      const prevAmplitudePct = prev && prevClose ? (prev.high - prev.low) / prevClose * 100 : null;
      const prevReturnPct = returnPct(prev?.close, prevPrev?.close ?? prev?.preClose);
      const cum5Pct = returnPct(closes.at(-1), closes.at(-6));
      const titles = (notices.get(a.code) ?? []).map((n) => n.title);
      const rangePct = auctionVolatilityPct(a.auctionHigh, a.auctionLow, a.preClose);
      const check = checkSophia({
        openPct: gap, openPrice: O, ma5: sophiaMa5, high20, high250, prevReturnPct, prevLimitUp: limits.prevLimitUp.has(a.code),
        dayVolumeRatio: a.volRatio, auctionVolatilityPct: rangePct, code: a.code, name, cum5Pct, prevAmplitudePct,
        streak: limits.streak.get(a.code) ?? null, titles, nearHighPenalty: config.nearHighVeto,
      });
      const sophia = scoreSophia(check);
      const industry = sec?.industry ?? "未知";
      const peers = industryRank.get(industry) ?? [];
      const packInfo = sectorPackForDate(industry, date);
      const pack = packInfo.kind;
      const lucasBase = scoreLucas({
        peersSelected: industryCounts.get(industry) ?? 0,
        sectorPct: sectorStats.get(industry)?.meanGapPct ?? 0,
        rankInSector: peers.indexOf(a.code) + 1,
        hotSector: pack === "none" && heat.hot.has(industry),
        weakSector: pack === "none" && heat.weak.has(industry),
        openPct: gap,
        bias5Pct,
        titles,
      });
      const packed = pack === "none" ? null : applySectorPack(lucasBase.score, pack, a.code, name);
      const lucas = packed?.score ?? lucasBase.score;
      const lucasHits = [...lucasBase.hits, ...(packed?.hits ?? [])];
      const edwin = edwinScore({ regime: b0Regime.regime, floatMcap: a.floatMcap ?? null, amp20, ret60: r60, finance: fin, pe: valuation?.pe ?? null });
      const mia = scoreMia(gap, b0Regime.tm).score;
      const heatLabel = heat.hot.has(industry) ? "hot" as const : heat.weak.has(industry) ? "weak" as const : "neutral" as const;
      const t0 = scoreT0({ dayVolumeRatio: a.volRatio, sectorHeat: heatLabel, vwapPremiumPct: vwapPremiumPct(a.auctionVwap, a.preClose), bias5Pct, openPct: gap, auctionVolatilityPct: rangePct });
      const ethanTech = techScore({ sixDim: ethan, quality, t0: t0.t0 });
      const out = synthesize({ agents: { ethan: ethanTech, lucas, edwin, sophia, mia }, weights: b0Weights, veto: check.veto, openPct: gap, code: a.code, pullbackHit: false });
      const w = b0Weights;
      const prior = priorRows.get(a.code);
      // smallAmountByAuction (fix #3 / N2): OFF (default) = T-1 full-day amount, byte-identical to 3bbf14d.
      const liq = smallAmountByAuction
        ? applyLiquidityPenalty(out.finalScore, a.amount ?? null, prior?.turnover ?? null)
        : applyLiquidityPenalty(out.finalScore, prior?.amount ?? null, prior?.turnover ?? null);
      const boostWord = useAlphaxSectorBonus && boostPack ? alphaxBoostHit(industry, boostPack.boost) : null;
      if (boostWord) sectorBonusHits.push(`${name}（${boostWord}）`);
      const alphax = alphaxFinal20261202({
        ethan, t0: t0.t0, lucas, edwin, sophiaLevel: check.tier, auctionAmount: a.amount, openPct: gap, code: a.code,
        sectorBoost: boostWord != null,
      });
      const rankedScore = useAlphaxSynth ? alphax.final : liq.score;
      const weightText = `${Math.round(w.ethan * 100)}/${Math.round(w.lucas * 100)}/${Math.round(w.edwin * 100)}/${Math.round(w.sophia * 100)}/${Math.round(w.mia * 100)}`;
      if (check.veto) return { vetoed: true, reasons: check.reasons, pick: null };
      return { vetoed: false, reasons: [], pick: {
        code: a.code, name, rank: 0, score: rankedScore, weight: 0, industry, board: boardOf(a.code),
        gap: a.gap, amount: a.amount, turnover: a.turnover, volRatio: a.volRatio, tradable: true, blockReason: null,
        explain: {
          t0Parts: { t0: t0.t0, catalyst: t0.catalyst, safety: t0.safety, confirm: t0.confirm },
          components: [
            { key: "ethan", label: "技术分（含 T0）", raw: ethanTech, weight: w.ethan, contribution: ethanTech * w.ethan },
            { key: "lucas", label: "Lucas 板块", raw: lucas, weight: w.lucas, contribution: lucas * w.lucas },
            { key: "edwin", label: "Edwin 风格", raw: edwin, weight: w.edwin, contribution: edwin * w.edwin },
            { key: "sophia", label: "Sophia 风控", raw: sophia, weight: w.sophia, contribution: sophia * w.sophia },
            { key: "mia", label: "Mia 情报", raw: mia, weight: w.mia, contribution: mia * w.mia },
          ],
          rules: [
            { rule: "Regime", value: `${b0Regime.regime}（${b0Regime.label}）`, threshold: weightText, hit: true },
            { rule: "流动性惩罚", value: [liq.amountHit ? (smallAmountByAuction ? "竞价额<2000万 ×0.5" : "昨成交额<2000万 ×0.5") : null, liq.turnoverHit ? "昨换手<0.2% ×0.7" : null].filter(Boolean).join("，") || "未触发", threshold: smallAmountByAuction ? "竞价额 / 换手 T-1" : "T-1 全日", hit: liq.amountHit || liq.turnoverHit },
            ...b0Regime.confirms.map((c) => ({ rule: "跌势确认", value: c, threshold: "跌势四项", hit: true })),
            ...b0Regime.upConfirms.map((c) => ({ rule: "涨势确认", value: c, threshold: "涨势四项", hit: true })),
            ...b0Regime.unavailable.map((c) => ({ rule: "确认缺失", value: c, threshold: "不计入", hit: false })),
            ...check.reasons.map((r) => ({ rule: "Sophia剔除", value: r, threshold: "3+ 项 ×0", hit: true })),
            ...check.penaltyReasons.map((r) => ({ rule: "Sophia", value: r, threshold: "矩阵或追高", hit: true })),
            ...lucasHits.map((h) => ({ rule: "Lucas", value: h, threshold: "板块", hit: true })),
            ...hits.map((h) => ({ rule: "tech_bonus", value: h, threshold: "加减分", hit: true })),
            { rule: "极端风控", value: out.extremeApplied ? "最终分 ×0.3" : "未触发", threshold: "非科创≥9.5 / 科创≥19.5", hit: out.extremeApplied },
            { rule: "缩量回踩", value: "命中条件未给出，不乘 1.08", threshold: "缺口", hit: false },
            { rule: "12-02合成", value: `对照 ${alphax.final.toFixed(2)} / 正式 ${liq.score.toFixed(2)}`, threshold: useAlphaxSynth ? "排序用对照分" : "只对照，不参与排序", hit: useAlphaxSynth },
            {
              rule: "粗行业加成",
              value: alphax.sectorBoostApplied
                ? `命中 ${boostWord} · Lucas ${alphax.lucasUsed.toFixed(1)}（×1.5）再最终×1.08`
                : useAlphaxSectorBonus
                  ? (boostPack ? "未命中同日利好词" : "无同日名单，未加成")
                  : "开关关着",
              threshold: boostPack ? `名单 ${boostPack.asOf}` : "研究/影子",
              hit: alphax.sectorBoostApplied,
            },
          ],
          notes: [
            `技术分 ${ethanTech.toFixed(1)}（六维 ${ethan.toFixed(1)} ×0.65 + T0 ${t0.t0.toFixed(3)}）/ Lucas ${lucas.toFixed(1)} / Edwin ${edwin.toFixed(1)} / Sophia ${sophia.toFixed(1)} / Mia ${mia.toFixed(1)}`,
            `正式分 ${liq.score.toFixed(2)}。12-02 对照分 ${alphax.final.toFixed(2)}（Mia 不进对照分${alphax.sectorBoostApplied ? "；粗行业加成已乘" : ""}）。${useAlphaxSynth ? (official ? "正式 09:26 按 C 合成分排序。" : "本轮按对照分排序。") : "对照分开关关着，不参与排序。"}`,
            `B0 ${B0_LOGIC_VERSION}。最终分权重 ${weightText}（${b0WeightRegime} / ${b0Regime.label}），T0 已在技术分内`,
            "开盘 >9.5% 已在初筛剔除；恰好 9.5% 才走最终分 ×0.3。Sophia ×0.75 只留在 Sophia 分里",
            packInfo.reason,
            "公告利空仍是立案/减持/预亏 -20，且不计入 8 项风险等级。立案全文识别不了",
            quality < 60 ? "质量分 <60，技术分上限 60" : quality < 75 ? "质量分 <75，技术分上限 75" : "",
          ].filter(Boolean),
        },
      } };
    };
    for (const a of candidates) {
      const scored = scorePoolName(a);
      if (scored.vetoed) vetoed.push({ code: a.code, reasons: scored.reasons });
      else if (scored.pick) picks.push(scored.pick);
    }
    const defensePicks = scoreDefenseInject(defenseSeeds, defenseTier, {
      barPanel, limits, notices, securities, nearHighPenalty: config.nearHighVeto,
    });
    if (defenseTier && defenseSeeds.length && defensePicks.every((row) => row.beta == null)) {
      degrade.push({ code: "DEFENSE_BETA_PROXY", source: "b0/defense", detail: "防御池没有足够对齐的日收益，Beta 门槛跳过（中性 50 分）。没有指数序列，Beta 只在防御候选之间相对等权日收益计算", at: Date.now() });
    }
    const poolCodes = new Set(picks.map((row) => row.code));
    const poolScores = picks.map((row) => row.score);
    const defenseComparable: PickDTO[] = [];
    for (const row of defensePicks) {
      if (poolCodes.has(row.pick.code)) continue;
      const seed = defenseSeeds.find((item) => item.code === row.pick.code);
      const scored = seed ? scorePoolName(seed) : null;
      if (!scored || scored.vetoed || !scored.pick) continue;
      const thin = (barPanel.get(row.pick.code) ?? []).length < 2;
      const pick = thin
        ? { ...scored.pick, score: percentileMapScore(row.score, poolScores), explain: { ...scored.pick.explain, notes: [...scored.pick.explain.notes, "日线不足，防御分按正常池的分位映射到同一刻度"] } }
        : scored.pick;
      defenseComparable.push(pick);
    }
    defenseCandidateCount = defensePicks.length;
    defenseBook = defenseComparable;
    const elasticityRows = selectElasticityByVolume(elasticityUniverse);
    const defenseScoreOf = new Map<string, number>();
    for (const row of picks) defenseScoreOf.set(row.code, row.score);
    for (const row of defenseComparable) defenseScoreOf.set(row.code, row.score);
    channels = {
      defense: defensePicks.map((row, index) => ({ code: row.pick.code, name: row.pick.name, rank: index + 1, score: defenseScoreOf.get(row.pick.code) ?? percentileMapScore(row.score, poolScores), industry: row.pick.industry, volRatio: row.pick.volRatio, inBook: false, tag: "防御补入" })),
      elasticity: elasticityRows.map((row, index) => ({ code: row.code, name: nameOf(row), rank: index + 1, score: row.volRatio ?? 0, industry: industryOf(row.code), volRatio: row.volRatio, inBook: false, tag: "高弹性" })),
    };
  } else {
    const weights: Record<keyof typeof Q1_PRIORS, number> = { ...Q1_PRIORS };
    if (config.factorWeights) {
      for (const [key, value] of Object.entries(config.factorWeights)) {
        if (key in weights && Number.isFinite(value)) weights[key as keyof typeof weights] = value;
      }
    }
    if (config.coldStartPrior && !config.factorWeights) degrade.push({ code: "COLD_START_PRIOR", source: "q1.combiner", detail: "样本不足时使用未经验证的先验权重，不代表有效性结论", at: Date.now() });
    const raws = candidates.map((a) => ({ a, values: onlineQ1Features(a, barPanel.get(a.code) ?? []) }));
    const labels = { gap: "竞价涨幅", turnover: "竞价换手", amtToPrev: "竞价额比", maSpread: "均线趋势", ret20: "20 日动量", amp20: "反向振幅", distHigh: "高位风险" };
    const industryOf = new Map(raws.map((r) => [r.a.code, securities.get(r.a.code)?.industry ?? "未知"]));
    const logMcap = new Map(raws.map((r) => [r.a.code, r.a.floatMcap && r.a.floatMcap > 0 ? Math.log(r.a.floatMcap) : null]));
    const prepared = Object.fromEntries(Object.keys(weights).map((k) => [k, prepareFactor(new Map(raws.map((r) => [r.a.code, r.values[k as keyof typeof r.values]])), { mad: config.madClip, neutralize: config.neutralizeIndustry, industry: industryOf, logMcap })])) as Record<string, ReturnType<typeof prepareFactor>>;
    const weightsUsed = { ...weights };
    const skipped = Object.keys(weightsUsed).filter((k) => prepared[k]!.coverage < 0.7);
    for (const key of skipped) weightsUsed[key as keyof typeof weightsUsed] = 0;
    const neutralized = Object.values(prepared).some((item) => item.neutralized);
    const q1Notes = [
      config.factorWeights ? "使用已记录的因子权重" : "冷启动先验权重，未经样本外验证",
      "市场环境仅控制仓位，不切换因子权重",
      config.madClip ? "MAD 截断已打开（k=5）" : "MAD 截断关闭",
      config.neutralizeIndustry ? (neutralized ? "已做行业和市值中性化" : "有效样本少于 30，本批跳过中性化") : "行业中性化关闭",
    ];
    if (skipped.length) q1Notes.push(`覆盖率低于 70% 未参与：${skipped.map((key) => labels[key as keyof typeof labels]).join("、")}`);
    for (const r of raws) { const components = Object.entries(weightsUsed).map(([k, weight]) => ({ key: k, label: labels[k as keyof typeof labels], raw: r.values[k as keyof typeof r.values], z: prepared[k]!.z.get(r.a.code) ?? 0, weight, contribution: (prepared[k]!.z.get(r.a.code) ?? 0) * weight })); const score = components.reduce((s, c) => s + c.contribution, 0); const sec = securities.get(r.a.code); picks.push({ code: r.a.code, name: r.a.name ?? sec?.name ?? r.a.code, rank: 0, score, weight: 0, industry: sec?.industry ?? "未知", board: boardOf(r.a.code), gap: r.a.gap, amount: r.a.amount, turnover: r.a.turnover, volRatio: r.a.volRatio, tradable: true, blockReason: null, explain: { components: components.sort((a, b) => Math.abs(b.contribution) - Math.abs(a.contribution)), rules: [], notes: q1Notes } }); }
  }
  picks.sort((a, b) => b.score - a.score);
  const quantile = filterByScoreQuantile(picks, config.minScoreQuantile);
  const ranked = quantile.kept;
  let selected = selectOfficialBook(ranked, config.topK, config.enforceIndustryCap ?? strategyId !== "b0");
  if (strategyId === "b0" && defenseBook.length) {
    const injected = injectDefense(selected, defenseBook, config.topK, DEFENSE_INJECT_MAX);
    selected = injected.book;
    defenseUsedCount = injected.injected.length;
    const injectedSet = new Set(injected.injected);
    for (const row of channels?.defense ?? []) row.inBook = injectedSet.has(row.code);
  }
  const booked = new Set(selected.map((p) => p.code));
  for (const row of channels?.elasticity ?? []) row.inBook = booked.has(row.code);
  const positionMode = strategyId === "b0" ? resolvePositionMode(config, process.env.B0_POSITION_MODE) : "always";
  const regimeExposure = state.exposure;
  const exposure = strategyId === "q1" ? regimeExposure : exposureForMode(positionMode, breaker.status, regimeExposure);
  const skipped = strategyId === "b0" && selected.length > 0 && exposure === 0;
  const skipLine = skippedEntryNote(breaker.status);
  if (strategyId === "b0") {
    degrade.push({ code: "MARKET_BREAKER", source: "b0/breaker", detail: `${skipped ? skipLine : breaker.status}。${breaker.reason}。下跌占比 ${(breaker.downRatio * 100).toFixed(1)}%，环境 ${breaker.regime}，仓位模式 ${positionMode}，成交仓位 ${(exposure * 100).toFixed(0)}%。`, at: Date.now() });
    if (skipped) degrade.push({ code: "NO_ENTRY_BREAKER", source: "b0/breaker", detail: `${skipLine}。选股保留，不生成订单，净值不变。`, at: Date.now() });
  }
  selected.forEach((p, i) => { p.rank = i + 1; p.weight = selected.length ? exposure / selected.length : 0; if (strategyId === "b0") p.explain.notes.push(skipped ? `${skipLine}。${breaker.reason}` : `熔断 ${breaker.status}：${breaker.reason}。仓位模式 ${positionMode}，成交仓位 ${(exposure * 100).toFixed(0)}%。`); });
  funnel.push({ step: "否决", remain: picks.length, removed: vetoed.length }, { step: "分数分位", remain: ranked.length, removed: quantile.removed }, { step: `Top ${config.topK}`, remain: selected.length, removed: Math.max(0, ranked.length - selected.length) });
  stages.push({ name: "scoreConstruct", ms: Date.now() - tick });
  const stats = strategyId === "b0" ? filterStatList(filterStats) : undefined;
  const b0Diag: B0RunDiag | undefined = strategyId === "b0" ? {
    vwapPremiumVsOpen: vwapOpenGapStats(vwapOpenDiffs),
    vwapUnitFallbacks,
    weights: { ...b0Weights, regime: b0WeightRegime, switched: b0WeightSwitched },
    regime: { internal: b0Regime.regime, label: b0Regime.label, tm: b0Regime.tm, downConfirms: b0Regime.confirms, upConfirms: b0Regime.upConfirms, unavailable: b0Regime.unavailable, note: b0Regime.note, source: b0Regime.source, calibrationReason: b0Regime.calibrationReason, q1Regime: state.regime, q1Exposure: state.exposure },
    breaker: { status: breaker.status, reason: breaker.reason, tm: breaker.tm, downRatio: breaker.downRatio, regime: breaker.regime, positionMode, exposure, regimeExposure },
    defenseCandidates: defenseCandidateCount,
    defenseUsed: defenseUsedCount,
    synthNote: official
      ? "正式 09:26 按 C 的 12-02 合成排序（钉死合成开、粗行业加成关、竞价小额关）。九档权重分写在每只说明里。"
      : (config.alphaxSynth === true
        ? "影子/回测按 12-02 合成排序。九档权重分写在每只说明里。"
        : "12-02 合成开关关。影子/回测用九档权重分，对照分只写在说明里。"),
    sectorBonusNote: official
      ? "正式 09:26 钉死粗行业板块加成关闭（与 C 一致）。"
      : (config.alphaxSectorBonus === true
        ? (boostPack
          ? `粗行业板块加成已用。名单 ${boostPack.asOf}。命中 ${sectorBonusHits.length ? sectorBonusHits.join("、") : "无"}。Lucas×1.5 再最终分×1.08。`
          : `粗行业板块加成开着，但没有 ${date} 同日名单，未加成。`)
        : undefined),
  } : undefined;
  return { runId: randomUUID(), date, asOf, startedAt: Date.now(), official, late, status: "done", strategyId, version: recordedVersion(strategyId, config.version), configHash: configHash(config), exposure, targets: selected, vetoed, funnel, stages: [...stages, { name: "total", ms: Date.now() - started }], degrade, channels, filterStats: stats, b0Diag };
}
function recordedVersion(strategyId: StrategyId, version: string): string {
  if (strategyId !== "b0") return version;
  if (version === "1.0.0" || version === "1.1.0" || version === "1.2.0" || version === "1.2.1" || version === "1.2.2" || version === "1.2.3" || version === "1.2.4" || version === "1.2.5" || version === "1.3.0" || version === "1.3.1" || version === "1.3.2" || version === "1.3.3") return B0_LOGIC_VERSION;
  return version;
}

function scoreDefenseInject(
  seeds: StoreAuction[],
  tier: DefenseTier | null,
  ctx: {
    barPanel: Map<string, StoreBar[]>;
    limits: { prevLimitUp: Set<string>; streak: Map<string, number> };
    notices: Map<string, StoreAnnouncement[]>;
    securities: { get(code: string): { name?: string | null; industry?: string | null } | undefined };
    nearHighPenalty: boolean;
  },
): { pick: PickDTO; beta: number | null; score: number }[] {
  if (!tier || !seeds.length) return [];
  const series = new Map<string, Map<string, number>>();
  for (const seed of seeds) {
    const bars = ctx.barPanel.get(seed.code) ?? [];
    const map = new Map<string, number>();
    for (let i = 1; i < bars.length; i++) {
      const prev = bars[i - 1]!.close;
      if (prev > 0) map.set(bars[i]!.date, bars[i]!.close / prev - 1);
    }
    const trimmed = new Map([...map.entries()].slice(-20));
    series.set(seed.code, trimmed);
  }
  const dateCount = new Map<string, number>();
  for (const map of series.values()) for (const day of map.keys()) dateCount.set(day, (dateCount.get(day) ?? 0) + 1);
  const marketDates = [...dateCount.entries()].filter(([, n]) => n >= 8).map(([day]) => day).sort().slice(-20);
  const market = marketDates.map((day) => {
    const values = [...series.values()].map((map) => map.get(day)).filter((value): value is number => value != null);
    return values.reduce((sum, value) => sum + value, 0) / values.length;
  });
  const ranked: { pick: PickDTO; beta: number | null; score: number }[] = [];
  for (const seed of seeds) {
    const bars = ctx.barPanel.get(seed.code) ?? [];
    const closes = bars.map((b) => b.close);
    const open = seed.price ?? 0;
    const openPct = (seed.gap ?? 0) * 100;
    const ma5 = closeMa(closes, 5);
    const name = seed.name ?? ctx.securities.get(seed.code)?.name ?? seed.code;
    const industry = ctx.securities.get(seed.code)?.industry ?? "未知";
    const prev = bars.at(-1);
    const prevPrev = bars.at(-2);
    const prevClose = prevPrev?.close ?? prev?.preClose ?? prev?.close;
    const high20 = Math.max(...bars.slice(-20).map((b) => b.high), 0);
    const high250 = Math.max(...bars.slice(-250).map((b) => b.high), 0);
    const check = checkSophia({
      openPct, openPrice: open, ma5, high20, high250,
      prevReturnPct: returnPct(prev?.close, prevPrev?.close ?? prev?.preClose),
      prevLimitUp: ctx.limits.prevLimitUp.has(seed.code),
      dayVolumeRatio: seed.volRatio,
      auctionVolatilityPct: auctionVolatilityPct(seed.auctionHigh, seed.auctionLow, seed.preClose),
      code: seed.code, name,
      cum5Pct: returnPct(closes.at(-1), closes.at(-6)),
      prevAmplitudePct: prev && prevClose ? (prev.high - prev.low) / prevClose * 100 : null,
      streak: ctx.limits.streak.get(seed.code) ?? null,
      titles: (ctx.notices.get(seed.code) ?? []).map((n) => n.title),
      nearHighPenalty: ctx.nearHighPenalty,
    });
    const mine = series.get(seed.code);
    const stockRets: number[] = [];
    const marketRets: number[] = [];
    if (mine) {
      marketDates.forEach((day, index) => {
        const value = mine.get(day);
        if (value == null) return;
        stockRets.push(value);
        marketRets.push(market[index]!);
      });
    }
    const beta = betaFromReturns(stockRets, marketRets);
    const rs5d = returnPct(closes.at(-1), closes.at(-6));
    if (defenseGate({ openPct, dayVolumeRatio: seed.volRatio, rs5dPct: rs5d, beta, sophiaTier: check.tier, tier })) continue;
    const amounts = bars.slice(-5).map((b) => b.amount ?? 0);
    const expansion = amounts.length >= 5 ? (mean(amounts.slice(-3)) ?? 0) / (mean(amounts.slice(0, 2)) || 1) : null;
    const score = defenseScore({ beta, betaMax: tier.betaMax, rs5dPct: rs5d ?? 0, drawdownPct: maxDrawdownPct(closes.slice(-20)), amountExpansion: expansion, openPct });
    ranked.push({
      beta, score,
      pick: {
        code: seed.code, name, rank: 0, score, weight: 0, industry, board: boardOf(seed.code),
        gap: seed.gap, amount: seed.amount, turnover: seed.turnover, volRatio: seed.volRatio, tradable: true, blockReason: null,
        explain: {
          components: [{ key: "defense", label: "防御分", raw: score, weight: 1, contribution: score }],
          rules: [{ rule: "防御补入", value: tier.label, threshold: `Sophia≤L${tier.sophiaMaxLevel}`, hit: true }],
          notes: ["防御补入：和正常池用同一套最终分排序，最多占 2 个名额。分数不高于正常池第一名时不会排到第 1。"],
        },
      },
    });
  }
  return ranked.sort((a, b) => b.score - a.score || b.pick.code.localeCompare(a.pick.code)).slice(0, tier.maxCount);
}

export function b0AuctionRegime(auction: StoreAuction[], industryOf: (code: string) => string, nameOf: (a: StoreAuction) => string): RegimeResult {
  const openPcts = auction.map((a) => a.gap).filter((x): x is number => x !== null).map((g) => g * 100);
  let limitDownCount = 0;
  let limitUpCount = 0;
  for (const a of auction) {
    if (!a.price || !a.preClose) continue;
    const rule = ruleFor(a.code, /ST|退/.test(nameOf(a)));
    if (isAtLimitDown(a.price, a.preClose, rule)) limitDownCount++;
    if (isAtLimitUp(a.price, a.preClose, rule)) limitUpCount++;
  }
  const gaps = auction.map((a) => a.gap).filter((x): x is number => x !== null);
  const up = gaps.filter((x) => x > 0).length;
  const down = gaps.filter((x) => x < 0).length;
  const stockAdvRatio = advShare(up, down);
  let sectorUp = 0;
  let sectorDown = 0;
  const byIndustry = new Map<string, number[]>();
  for (const a of auction) {
    if (a.gap == null) continue;
    const list = byIndustry.get(industryOf(a.code)) ?? [];
    list.push(a.gap);
    byIndustry.set(industryOf(a.code), list);
  }
  for (const list of byIndustry.values()) {
    const avg = list.reduce((s, v) => s + v, 0) / list.length;
    if (avg > 0) sectorUp++;
    else if (avg < 0) sectorDown++;
  }
  const sectorAdvRatio = advShare(sectorUp, sectorDown);
  if (!openPcts.length) {
    return { tm: 0, regime: "均衡", label: "数据不足", confirms: [], upConfirms: [], facts: [], unavailable: ["竞价涨幅"], note: null, weights: REGIME_WEIGHTS["均衡"]!, source: "LOCAL", calibrationReason: null };
  }
  return judgeRegime({ openPcts, limitDownCount, limitUpCount, stockAdvRatio, sectorAdvRatio });
}

export { marketState };
