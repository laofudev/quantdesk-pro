import { useState } from "react";
import { useNavigate, useParams } from "react-router";
import { AlertTriangle, ArrowLeft, FlaskConical, Play } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/providers/trpc";
import type { PositionMode, StrategyId } from "@contracts/quant";
import { ExperimentLedgerPanel } from "@/components/ExperimentLedgerPanel";
import { ShadowChampionPanel } from "@/components/ShadowChampionPanel";
import { DataStamp, EmptyState, ErrorState, FoldSection, LoadingRows, Num, Panel, Sparkline, StatusBadge } from "@/components/quant-ui";

type BTMetrics = { days: number; trades: number; nodata: number; winRateTrade: number | null; avgNetTrade: number | null; totalReturn: number | null; maxDD: number | null; sharpe: number | null; annualized?: number | null; turnover?: number | null };
type SliceStat = { key: string; days: number; avgNet: number; winRate: number | null };
type ModeSummary = { mode: string; cumulative: number | null; annualized: number | null; maxDrawdown: number | null; winRate: number | null; tradeDays: number; byRegime: SliceStat[]; byBreaker: SliceStat[] };
type BTResult = {
  decisionsCsv?: string;
  tradesCsv?: string;
  dailyNavCsv?: string;
  intervalSummarySnapshotJson?: string;
  intervalSummarySnapshot?: {
    content_hash?: string;
    productionParityClaim?: boolean;
    metrics?: {
      totalReturn?: number | null;
      maxDD?: number | null;
      sharpe?: number | null;
      annualized?: number | null;
      sampleDays?: number;
      skippedNoFinalDays?: number;
      filledTrades?: number;
      sellRefMissingCount?: number;
    };
  };
  calendarDates?: string[];
  skippedNoFinalDates?: string[];
  warnings: string[];
  comparison?: { modes: ModeSummary[]; csv: string } | null;
  daily: { date: string; nav: number; nTargets: number }[];
  trades: {
    code: string; date: string; status: string;
    entryPx: number | null; exitPx: number | null; exitDate: string | null;
    grossRet: number | null; netRet: number | null; fillRatio: number;
    auctionAmount?: number | null; sellDayAmount?: number | null; weight?: number | null; dayNav?: number | null;
  }[];
  metrics: BTMetrics;
};
const POSITION_CHOICES: { id: PositionMode; label: string }[] = [
  { id: "skip_both", label: "收缩和避险空仓" },
  { id: "always", label: "始终满仓" },
  { id: "skip_reduce", label: "只跳过收缩" },
  { id: "skip_off", label: "只跳过避险" },
  { id: "regime_exposure", label: "环境仓位" },
];
function downloadCsv(filename: string, csv: string) {
  const url = URL.createObjectURL(new Blob(["\ufeff" + csv], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a"); a.href = url; a.download = filename; a.click(); URL.revokeObjectURL(url);
}
function downloadJson(filename: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json;charset=utf-8" }));
  const a = document.createElement("a"); a.href = url; a.download = filename; a.click(); URL.revokeObjectURL(url);
}
export default function BacktestPage() {
  const { runId } = useParams(); return runId ? <Report runId={runId} /> : <BacktestHome />;
}
function BacktestHome() {
  const navigate = useNavigate(); const list = trpc.backtest.list.useQuery(undefined, { refetchInterval: 4000 }); const health = trpc.system.health.useQuery();
  const [strategy, setStrategy] = useState<StrategyId>("b0"); const [from, setFrom] = useState("2026-01-01"); const [to, setTo] = useState(() => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" }).format(new Date())); const [topK, setTopK] = useState<4 | 8 | 12>(8); const [positionMode, setPositionMode] = useState<PositionMode>("skip_both"); const [compareModes, setCompareModes] = useState(false); const [officialCPins, setOfficialCPins] = useState(true);
  const create = trpc.backtest.create.useMutation({ onSuccess: (r) => navigate(`/backtest/${r.runId}`), onError: (e) => toast.error(e.message) });
  return <div className="space-y-4"><header className="border-b pb-5 pt-2" style={{ borderColor: "var(--hairline)" }}><div className="mono text-[10px] tracking-[.14em]" style={{ color: "var(--p-gold)" }}>RESEARCH / POINT-IN-TIME</div><h2 className="mt-2 text-2xl font-semibold">回测研究</h2><p className="mt-2 max-w-[70ch] text-sm" style={{ color: "var(--ink-soft)" }}>实时与回测共用 Strategy.decide 和 simulateTrade。无 final 留存的日期被跳过并写入数据缺口警示。</p></header>
    <div className="grid gap-4 xl:grid-cols-[380px_1fr]"><Panel title="新建回测" right={<FlaskConical size={15} style={{ color: "var(--ink-mute)" }} />}><form className="space-y-4 p-4" onSubmit={(e) => { e.preventDefault(); create.mutate({ strategy, from, to, topK, ...(strategy === "b0" ? { positionMode, compareModes, officialCPins } : {}) }); }}><label className="block"><span className="label">策略</span><div className="mt-2 grid grid-cols-2 gap-2">{(["b0", "q1"] as const).map((s) => <button type="button" key={s} className="hairline-button mono" data-active={strategy === s} onClick={() => setStrategy(s)}>{s.toUpperCase()} · {s === "b0" ? "默认对照" : "实验"}</button>)}</div></label><div className="grid grid-cols-2 gap-3"><label><span className="label">开始日期</span><input required className="field mono mt-2" type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label><label><span className="label">结束日期</span><input required className="field mono mt-2" type="date" value={to} onChange={(e) => setTo(e.target.value)} /></label></div><label className="block"><span className="label">Top K</span><div className="mt-2 grid grid-cols-3 gap-2">{([4, 8, 12] as const).map((n) => <button type="button" key={n} className="hairline-button mono" data-active={topK === n} onClick={() => setTopK(n)}>{n}</button>)}</div></label>{strategy === "b0" ? <div className="space-y-2"><span className="label">排序路径</span><div className="grid grid-cols-1 gap-2"><button type="button" className="hairline-button justify-start text-xs" data-active={officialCPins} onClick={() => setOfficialCPins(true)}>按现行正式 C 钉死回测</button><button type="button" className="hairline-button justify-start text-xs" data-active={!officialCPins} onClick={() => setOfficialCPins(false)}>跟保存开关（默认九档旧 D）</button></div><p className="text-[11px]" style={{ color: "var(--ink-mute)" }}>{officialCPins ? "合成开、粗行业加成关、竞价小额关：与正式 09:26 一致。不写 official。" : "使用设置里保存的影子/回测开关；默认仍是九档权重分。"}</p><span className="label">仓位模式</span><div className="grid grid-cols-1 gap-2">{POSITION_CHOICES.map((mode) => <button type="button" key={mode.id} className="hairline-button justify-start text-xs" data-active={positionMode === mode.id} onClick={() => setPositionMode(mode.id)}>{mode.label}</button>)}</div><label className="flex items-center gap-2 text-xs"><input type="checkbox" className="h-4 w-4" checked={compareModes} onChange={(e) => setCompareModes(e.target.checked)} />同时对比五种仓位</label><p className="text-[11px]" style={{ color: "var(--ink-mute)" }}>默认和正式盘一样：避险或收缩不开仓。对比仍会把五种都算一遍。</p></div> : null}<div className="border-l-2 pl-3 text-xs leading-5" style={{ borderColor: "var(--warn)", color: "var(--ink-soft)" }}>当前日历：{health.data?.calendarRange?.join(" → ") ?? "未同步"}。回测需要事先留存竞价与日线；缺少数据不会生成替代业绩。</div><button className="primary-button w-full" disabled={create.isPending || !health.data?.calendarCount}><Play size={14} />{create.isPending ? "正在入队" : "运行真实回测"}</button></form></Panel>
      <Panel title="实验记录" right={<span className="mono text-[10px]" style={{ color: "var(--ink-mute)" }}>TRIALS N={list.data?.length ?? 0}</span>}>{list.isLoading ? <LoadingRows /> : list.error ? <ErrorState message={list.error.message} /> : list.data?.length ? <div>{list.data.map((r) => <button key={r.runId} className="flex min-h-20 w-full flex-wrap items-center gap-3 border-b p-4 text-left last:border-0" style={{ borderColor: "var(--hairline)" }} onClick={() => navigate(`/backtest/${r.runId}`)}><span className="mono text-sm" style={{ color: "var(--p-gold)" }}>{r.strategyId.toUpperCase()}</span><div className="min-w-40 flex-1"><div className="mono text-xs">{r.fromDate} → {r.toDate}</div><div className="mono mt-1 text-[9px]" style={{ color: "var(--ink-mute)" }}>{r.runId}</div></div><StatusBadge status={r.status} /><div className="w-24"><div className="h-1" style={{ background: "color-mix(in oklch, var(--ink) 8%, transparent)" }}><div className="h-full" style={{ width: `${r.progress * 100}%`, background: "var(--p-cyan)" }} /></div><div className="mono mt-1 text-right text-[9px]">{(r.progress * 100).toFixed(0)}%</div></div></button>)}</div> : <EmptyState title="尚无回测实验" description="提交左侧表单后，排队、进度和结果都会持久化；离开页面不会清除任务。" />}</Panel></div>
    <FoldSection title="研究审计" hint={<span className="mono text-[10px]" style={{ color: "var(--ink-mute)" }}>验证门槛 · 实验总账 · Shadow 对照</span>}>
      <div className="space-y-3 border-t p-3" style={{ borderColor: "var(--hairline)" }}>
        <Panel title="Walk-forward 验证门槛"><div className="p-4 text-xs leading-6" style={{ color: "var(--ink-soft)" }}><p>这里的报告是普通历史回测。严格验证（预注册切分、purge／embargo、成本压力、反证测试）在代码层执行并只追加实验总账；失败不得进 shadow。本页不自动晋升 official，也不接会改正式策略的 AI。</p><p className="mt-2" style={{ color: "var(--warn)" }}>B0 和 Q1 按竞价额、换手和量比筛选。没有竞价快照的交易日不参与回测，不会改用开盘价凑天数，也不记成 0 收益。当天已有快照、但单只股票缺竞价价时，才用当日开盘价并标成近似。逐笔对账 CSV 含 sell_day_amount（有则导出）；逐日净值日历供独立重算 carry_flat。</p></div></Panel>
        <ExperimentLedgerPanel />
        <ShadowChampionPanel />
      </div>
    </FoldSection>
  </div>;
}
function Report({ runId }: { runId: string }) {
  const navigate = useNavigate(); const q = trpc.backtest.get.useQuery({ runId }, { refetchInterval: (query) => query.state.data?.status === "done" || query.state.data?.status === "failed" ? false : 2000 }); const data = q.data; const result = data?.result as BTResult | null;
  if (q.isLoading) return <LoadingRows rows={10} />; if (q.error) return <ErrorState message={q.error.message} retry={() => q.refetch()} />; if (!data) return <EmptyState title="回测不存在" description="该记录可能不属于当前账户。" action="返回列表" onAction={() => navigate("/backtest")} />;
  return <div className="space-y-4"><button className="hairline-button" onClick={() => navigate("/backtest")}><ArrowLeft size={14} />返回实验列表</button><header className="flex flex-wrap items-end justify-between gap-4 border-b pb-5" style={{ borderColor: "var(--hairline)" }}><div><div className="mono text-[10px]" style={{ color: "var(--p-gold)" }}>BACKTEST / {data.strategyId.toUpperCase()}</div><h2 className="mono mt-2 text-xl">{data.fromDate} → {data.toDate}</h2><p className="mono mt-2 text-[10px]" style={{ color: "var(--ink-mute)" }}>{data.runId}</p></div><StatusBadge status={data.status} /></header>
    {data.status === "failed" ? <ErrorState message={data.error ?? "回测失败"} /> : data.status !== "done" || !result ? <Panel title="任务执行中"><div className="p-5"><div className="h-2" style={{ background: "color-mix(in oklch, var(--ink) 8%, transparent)" }}><div className="h-full transition-[width]" style={{ width: `${data.progress * 100}%`, background: "var(--p-cyan)" }} /></div><div className="mono mt-3 text-xs">{(data.progress * 100).toFixed(1)}% · {data.status}</div><p className="mt-3 text-xs" style={{ color: "var(--ink-soft)" }}>可以离开此页；任务与结果保存在服务端数据库。</p></div></Panel> : <>
      <section className="border p-4" style={{ borderColor: "var(--warn)", background: "color-mix(in oklch, var(--warn) 6%, transparent)" }}><div className="mb-3 flex items-center gap-2 text-sm font-semibold" style={{ color: "var(--warn)" }}><AlertTriangle size={17} />数据缺口与偏差警示（不可折叠）</div><ul className="space-y-2 text-xs" style={{ color: "var(--ink-soft)" }}>{result.warnings.map((w) => <li key={w}>· {w}</li>)}</ul></section>
      {(result.decisionsCsv || result.tradesCsv || result.dailyNavCsv || result.intervalSummarySnapshotJson) ? (
        <Panel title="导出下载">
          <div className="divide-y" style={{ borderColor: "var(--hairline)" }}>
            {result.decisionsCsv ? (
              <div className="flex flex-wrap items-start justify-between gap-3 p-3">
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-medium">每日选股明细（含量比、换手、T0 子分）</div>
                  <p className="mt-1 text-[11px]" style={{ color: "var(--ink-mute)" }}>每天每只入选股一行：分数、权重、量比、换手、竞价额、竞价涨幅，以及 T0 总分和三个子分（1.4.0 起写入）。</p>
                </div>
                <button className="hairline-button min-h-8 px-2 text-[11px]" onClick={() => downloadCsv(`b0-decisions-${data.fromDate}-${data.toDate}.csv`, result.decisionsCsv!)}>下载 CSV</button>
              </div>
            ) : null}
            {result.tradesCsv ? (
              <div className="flex flex-wrap items-start justify-between gap-3 p-3">
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-medium">逐笔对账导出（含卖出日成交额）</div>
                  <p className="mt-1 text-[11px]" style={{ color: "var(--ink-mute)" }}>与 settle.ts 同源：有卖出日 bar.amount 时写入 sell_day_amount；缺则留空，独立重算标 missing，不用买入竞价额假装对齐。day_nav 按买入日拼接。</p>
                </div>
                <button className="hairline-button min-h-8 px-2 text-[11px]" onClick={() => downloadCsv(`b0-trades-${data.fromDate}-${data.toDate}.csv`, result.tradesCsv!)}>下载 CSV</button>
              </div>
            ) : null}
            {result.dailyNavCsv ? (
              <div className="flex flex-wrap items-start justify-between gap-3 p-3">
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-medium">逐日净值日历（含无成交日）</div>
                  <p className="mt-1 text-[11px]" style={{ color: "var(--ink-mute)" }}>仅含有 final 快照的交易日（{result.calendarDates?.length ?? result.daily.length} 天）。无 final 的 {result.skippedNoFinalDates?.length ?? 0} 天已跳过，不记成 0 收益。独立重算可用此日历做 carry_flat。</p>
                </div>
                <button className="hairline-button min-h-8 px-2 text-[11px]" onClick={() => downloadCsv(`b0-daily-nav-${data.fromDate}-${data.toDate}.csv`, result.dailyNavCsv!)}>下载 CSV</button>
              </div>
            ) : null}
            {result.intervalSummarySnapshotJson ? (
              <div className="flex flex-wrap items-start justify-between gap-3 p-3">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="text-xs font-medium">区间汇总快照（总收益／回撤／Sharpe／年化）</div>
                  <p className="text-[11px]" style={{ color: "var(--ink-mute)" }}>
                    可复现平台侧区间汇总：总收益、最大回撤、Sharpe、年化、样本日、无 final 日、卖出参照缺失计数。
                    content_hash={result.intervalSummarySnapshot?.content_hash ?? "—"}。
                    同一输入两次应一致。有快照不等于已与生产环境 长区间对上；生产文件不入库。
                  </p>
                  {result.intervalSummarySnapshot?.metrics ? (
                    <p className="mono text-[11px]" style={{ color: "var(--ink-mute)" }}>
                      days={result.intervalSummarySnapshot.metrics.sampleDays}
                      {" · "}trades={result.intervalSummarySnapshot.metrics.filledTrades}
                      {" · "}sellRefMissing={result.intervalSummarySnapshot.metrics.sellRefMissingCount}
                      {" · "}skippedNoFinal={result.intervalSummarySnapshot.metrics.skippedNoFinalDays}
                      {" · "}parityClaim={String(result.intervalSummarySnapshot.productionParityClaim ?? false)}
                    </p>
                  ) : null}
                </div>
                <button className="hairline-button min-h-8 px-2 text-[11px]" onClick={() => downloadJson(`interval-summary-${data.fromDate}-${data.toDate}.json`, result.intervalSummarySnapshotJson!)}>下载 JSON</button>
              </div>
            ) : null}
          </div>
        </Panel>
      ) : null}
      {result.comparison ? <Panel title="五种仓位对比" right={<button className="hairline-button min-h-8 px-2 text-[11px]" onClick={() => downloadCsv(`b0-modes-${data.fromDate}-${data.toDate}.csv`, result.comparison!.csv)}>下载 CSV</button>}><div className="overflow-x-auto"><table className="w-full text-left text-xs"><thead style={{ color: "var(--ink-mute)" }}><tr><th className="p-3">模式</th><th className="p-3 text-right">累计</th><th className="p-3 text-right">年化</th><th className="p-3 text-right">最大回撤</th><th className="p-3 text-right">胜率</th><th className="p-3 text-right">有成交天数</th></tr></thead><tbody>{result.comparison.modes.map((mode) => <tr key={mode.mode} className="border-t" style={{ borderColor: "var(--hairline)" }}><td className="p-3">{POSITION_CHOICES.find((item) => item.id === mode.mode)?.label ?? mode.mode}</td><td className="p-3 text-right"><Num value={mode.cumulative} kind="percent" signed /></td><td className="p-3 text-right"><Num value={mode.annualized} kind="percent" signed /></td><td className="p-3 text-right"><Num value={mode.maxDrawdown} kind="percent" signed /></td><td className="p-3 text-right"><Num value={mode.winRate} kind="percent" /></td><td className="p-3 text-right">{mode.tradeDays}</td></tr>)}</tbody></table></div><div className="grid gap-4 border-t p-3 md:grid-cols-2" style={{ borderColor: "var(--hairline)" }}>{result.comparison.modes.map((mode) => <div key={mode.mode}><div className="label mb-2">{POSITION_CHOICES.find((item) => item.id === mode.mode)?.label ?? mode.mode}</div>{[...mode.byRegime.map((row) => ({ ...row, section: "环境" })), ...mode.byBreaker.map((row) => ({ ...row, section: "熔断" }))].map((row) => <div key={`${row.section}-${row.key}`} className="flex justify-between gap-2 border-b py-1 text-[11px]" style={{ borderColor: "var(--hairline)" }}><span>{row.section} {row.key}</span><span className="mono">{row.days} 天 · <Num value={row.avgNet} kind="percent" signed /> · 胜率 <Num value={row.winRate} kind="percent" /></span></div>)}</div>)}</div></Panel> : null}
      <div className="grid grid-cols-2 gap-px border md:grid-cols-4" style={{ borderColor: "var(--hairline)", background: "var(--hairline)" }}>{[{ label: "有效交易日", v: result.metrics.days, kind: "integer" }, { label: "成交笔数", v: result.metrics.trades, kind: "integer" }, { label: "净胜率", v: result.metrics.winRateTrade, kind: "percent" }, { label: "年化收益", v: result.metrics.annualized ?? null, kind: "percent" }, { label: "最大回撤", v: result.metrics.maxDD, kind: "percent" }, { label: "Sharpe", v: result.metrics.sharpe, kind: "number" }, { label: "平均换手", v: result.metrics.turnover ?? null, kind: "percent" }, { label: "平均净收益", v: result.metrics.avgNetTrade, kind: "percent" }].map((m) => <div key={m.label} className="p-4" style={{ background: "var(--panel)" }}><div className="label">{m.label}</div><div className="mt-2 text-xl"><Num value={m.v} kind={m.kind as "number" | "percent" | "integer"} signed={m.kind === "percent"} /></div>{m.label === "净胜率" && result.metrics.trades < 20 ? <div className="mt-1 text-[9px]" style={{ color: "var(--warn)" }}>样本不足 n={result.metrics.trades}</div> : null}</div>)}</div>
      <div className="grid gap-4 xl:grid-cols-2"><Panel title="组合净值" right={<span className="mono text-[10px]" style={{ color: "var(--ink-mute)" }}>REALIZED / NET</span>}><div className="p-4">{result.daily.length > 1 ? <><Sparkline values={result.daily.map((d) => d.nav)} height={220} /><div className="mono mt-2 flex justify-between text-[10px]" style={{ color: "var(--ink-mute)" }}><span>{result.daily[0]?.date}</span><span>{result.daily.at(-1)?.nav.toFixed(4)}</span><span>{result.daily.at(-1)?.date}</span></div></> : <EmptyState compact title="净值样本不足" description="至少需要两个有 final 快照的交易日。没有数据时不绘制替代曲线。" />}</div></Panel><Panel title="成交与缺失"><div className="grid grid-cols-3 p-4"><div><div className="label">已成交</div><div className="metric mt-2">{result.metrics.trades}</div></div><div><div className="label">无数据</div><div className="metric mt-2">{result.metrics.nodata}</div></div><div><div className="label">总净收益</div><Num value={result.metrics.totalReturn} kind="percent" signed className="mt-2 block text-xl" /></div></div><p className="border-t p-4 text-xs leading-6" style={{ borderColor: "var(--hairline)", color: "var(--ink-soft)" }}>缺失数据单独计数，不从样本中静默剔除。所有收益来自 simulateTrade 的成本后结果。</p></Panel></div>
      <Panel title="交易明细" right={<span className="mono text-[10px]" style={{ color: "var(--ink-mute)" }}>{result.trades.length} ROWS</span>}>{result.trades.length ? <div className="max-h-[520px] overflow-auto"><table className="w-full text-left text-xs"><thead className="sticky top-0" style={{ background: "var(--panel)", color: "var(--ink-mute)" }}><tr><th className="p-3">日期 / 代码</th><th className="p-3">状态</th><th className="p-3 text-right">买价</th><th className="p-3 text-right">卖价 / 日期</th><th className="p-3 text-right">净收益</th><th className="p-3 text-right">成交比例</th></tr></thead><tbody>{result.trades.map((t, i) => <tr key={`${t.date}-${t.code}-${i}`} className="border-t" style={{ borderColor: "var(--hairline)" }}><td className="p-3"><span className="mono">{t.date}</span><span className="mono ml-2">{t.code}</span></td><td className="p-3"><StatusBadge status={t.status === "filled" ? "done" : "degraded"} label={{ filled: "已成交", noBuy: "未买入", nodata: "无数据", deferred: "顺延", stuck: "卡住" }[t.status] ?? t.status} /></td><td className="p-3 text-right"><Num value={t.entryPx} /></td><td className="p-3 text-right"><Num value={t.exitPx} /><div className="mono mt-1 text-[9px]" style={{ color: "var(--ink-mute)" }}>{t.exitDate ?? "—"}</div></td><td className="p-3 text-right"><Num value={t.netRet} kind="percent" signed /></td><td className="p-3 text-right"><Num value={t.fillRatio} kind="percent" /></td></tr>)}</tbody></table></div> : <EmptyState compact title="没有交易明细" description="所选区间内没有同时满足快照、风控与结算数据的交易。" />}</Panel>
      <div className="mono text-[10px]" style={{ color: "var(--ink-mute)" }}>CREATED <DataStamp at={data.createdAt} /> · FINISHED <DataStamp at={data.finishedAt} /></div>
    </>}
  </div>;
}
