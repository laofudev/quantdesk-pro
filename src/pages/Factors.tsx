import { trpc } from "@/providers/trpc";
import { ErrorState, LoadingRows, Num, Panel, StatusBadge } from "@/components/quant-ui";
import { FactorQueuePanel } from "@/components/FactorQueuePanel";

export default function FactorsPage() {
  const q = trpc.factors.report.useQuery();
  const reports = q.data?.reports ?? [];
  const hasIc = reports.some((f) => f.icMean != null || f.icIR != null);
  const evalMeta = q.data?.factorEval;
  return (
    <div className="space-y-4">
      <header className="border-b pb-5 pt-2" style={{ borderColor: "var(--hairline)" }}>
        <div className="mono text-[10px] tracking-[.14em]" style={{ color: "var(--p-gold)" }}>FACTOR LAB / CROSS-SECTION</div>
        <h2 className="mt-2 text-2xl font-semibold">因子研究</h2>
        <p className="mt-2 max-w-[70ch] text-sm" style={{ color: "var(--ink-soft)" }}>
          {q.data?.note ?? "覆盖率来自当前快照；IC、ICIR 与分层收益来自自迭代研究日标签评估。"}
        </p>
      </header>
      <div className="border-l-2 pl-3 text-xs leading-5" style={{ borderColor: "var(--warn)", color: "var(--ink-soft)" }}>
        这是因子评估，不是新因子挖掘，不接入 AI 研究代理。在线/离线特征仍共享 q1RawFactors。
        样本不足或口径不清标 evidence=insufficient，不编造 IC。本页不改 09:26。
      </div>
      <FactorQueuePanel />
      {evalMeta ? (
        <p className="mono text-[11px]" style={{ color: "var(--ink-mute)" }}>
          最近评估：evidence={String(evalMeta.evidence ?? "—")} · 研究日 {String(evalMeta.days ?? "—")} · 有标签日 {String(evalMeta.labeledDays ?? "—")}
          {evalMeta.ok === false ? ` · ${(evalMeta.reasons ?? []).join("；") || "insufficient"}` : ""}
        </p>
      ) : null}
      <Panel
        title="因子注册表与评估"
        right={<StatusBadge status={hasIc ? "ok" : "pending"} label={hasIc ? "有评估" : "待自迭代"} />}
      >
        {q.isLoading ? <LoadingRows /> : q.error ? <ErrorState message={q.error.message} retry={() => q.refetch()} /> : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[1100px] text-left text-xs">
              <thead>
                <tr style={{ color: "var(--ink-mute)" }}>
                  <th className="p-3">因子 / 公式</th>
                  <th className="p-3">族</th>
                  <th className="p-3 text-right">IC日</th>
                  <th className="p-3 text-right">覆盖率</th>
                  <th className="p-3 text-right">RankIC</th>
                  <th className="p-3 text-right">ICIR</th>
                  <th className="p-3 text-right">t</th>
                  <th className="p-3 text-right">换手≈</th>
                  <th className="p-3 text-right">多空</th>
                  <th className="p-3 text-right">相对基准</th>
                  <th className="p-3">状态</th>
                </tr>
              </thead>
              <tbody>
                {reports.map((f) => (
                  <tr key={f.id} className="border-t" style={{ borderColor: "var(--hairline)" }}>
                    <td className="p-3">
                      <div className="mono" style={{ color: "var(--p-gold)" }}>{f.id}</div>
                      <div className="mt-1 text-[10px]" style={{ color: "var(--ink-mute)" }}>{f.label} · {f.formula}</div>
                      {f.layerAvgNet?.length ? (
                        <div className="mono mt-1 text-[10px]" style={{ color: "var(--ink-mute)" }}>
                          五档 {[...f.layerAvgNet].map((v, i) => `Q${i + 1}=${v == null ? "—" : v.toFixed(4)}`).join(" ")}
                        </div>
                      ) : null}
                      {f.evalNote ? <div className="mt-1 text-[10px]" style={{ color: "var(--ink-mute)" }}>{f.evalNote}</div> : null}
                    </td>
                    <td className="mono p-3">{f.family}</td>
                    <td className="p-3 text-right"><Num value={f.n} /></td>
                    <td className="p-3 text-right"><Num value={f.coverage} kind="percent" /></td>
                    <td className="p-3 text-right"><Num value={f.icMean} /></td>
                    <td className="p-3 text-right"><Num value={f.icIR} /></td>
                    <td className="p-3 text-right"><Num value={f.tStat} /></td>
                    <td className="p-3 text-right"><Num value={f.turnoverApprox} kind="percent" /></td>
                    <td className="p-3 text-right"><Num value={f.longShortAvgNet} /></td>
                    <td className="p-3 text-right"><Num value={f.excessVsBaseline} /></td>
                    <td className="p-3">
                      <StatusBadge
                        status={f.evidence === "ok" ? "ok" : "pending"}
                        label={f.evidence === "ok" ? "已评估" : "证据不足"}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
      <p className="border-l-2 px-3 py-2 text-xs leading-5" style={{ borderColor: "var(--hairline)", color: "var(--ink-mute)" }}>
        {q.data?.featureParityNote ?? "评估结果同时写入实验总账（回测研究页只读）与自迭代提案 summary；失败/证据不足也留痕。"}
      </p>
    </div>
  );
}
