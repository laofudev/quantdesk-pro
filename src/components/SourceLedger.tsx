import { useEffect, useState } from "react";
import { Panel } from "@/components/quant-ui";
import { toLogicalDatasetText } from "@/lib/logical-dataset";

type LedgerRow = {
  source: string;
  stored: string;
  range: string;
  decisionMorning: string;
  usedBy: string;
};

type Ledger = {
  generatedAt: string;
  note: string;
  rows: LedgerRow[];
};

export function SourceLedger() {
  const [ledger, setLedger] = useState<Ledger | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    fetch("/source-ledger.json", { cache: "no-store" })
      .then((r) => {
        if (!r.ok) throw new Error(`读取来源总账失败（${r.status}）`);
        return r.json() as Promise<Ledger>;
      })
      .then((data) => {
        if (alive) setLedger(data);
      })
      .catch((e: unknown) => {
        if (alive) setError(e instanceof Error ? e.message : "读取来源总账失败");
      });
    return () => {
      alive = false;
    };
  }, []);

  return (
    <Panel title="来源总账" right={ledger?.generatedAt ? <span className="mono text-[10px]" style={{ color: "var(--warn)" }}>静态快照</span> : undefined}>
      <div className="p-4">
        <p className="text-xs leading-5" style={{ color: "var(--ink-soft)" }}>
          {ledger?.note ?? "每个来源一行：库里或旁路文件存了什么、从哪天到哪天、决策早上能不能用、接到今日选股还是因子研究。"}
          {" "}页面「存了什么」只显示逻辑数据集名，不展示服务器绝对路径；公开账本文件内容保持原样。
        </p>
        {ledger?.generatedAt ? (
          <p className="mono mt-2 text-[10px]" style={{ color: "var(--warn)" }}>
            快照日期 {ledger.generatedAt} · 不是活库刷新，只看覆盖，不改 09:26
          </p>
        ) : null}
        {error ? (
          <p className="mt-3 text-xs" style={{ color: "var(--warn)" }}>{error}</p>
        ) : null}
        {!ledger && !error ? (
          <p className="mt-3 text-xs" style={{ color: "var(--ink-mute)" }}>正在读取来源总账。</p>
        ) : null}
        {ledger ? (
          <div className="mt-3 overflow-x-auto">
            <table className="w-full min-w-[920px] text-left text-xs">
              <thead>
                <tr style={{ color: "var(--ink-mute)" }}>
                  <th className="p-3">来源</th>
                  <th className="p-3">存了什么</th>
                  <th className="p-3">从哪天到哪天</th>
                  <th className="p-3">决策早上用当天还是 T-1</th>
                  <th className="p-3">接到今日选股还是因子研究</th>
                </tr>
              </thead>
              <tbody>
                {ledger.rows.map((row) => {
                  const storedLabel = toLogicalDatasetText(row.stored);
                  return (
                    <tr key={`${row.source}-${row.stored}`} className="border-t align-top" style={{ borderColor: "var(--hairline)" }}>
                      <td className="p-3">{row.source}</td>
                      <td className="p-3" style={{ color: "var(--ink-soft)" }}>{storedLabel}</td>
                      <td className="mono p-3">{row.range}</td>
                      <td className="p-3" style={{ color: "var(--ink-soft)" }}>{toLogicalDatasetText(row.decisionMorning)}</td>
                      <td className="p-3" style={{ color: "var(--ink-soft)" }}>{toLogicalDatasetText(row.usedBy)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : null}
      </div>
    </Panel>
  );
}
