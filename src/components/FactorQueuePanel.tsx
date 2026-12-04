import { useEffect, useState } from "react";
import { Panel } from "@/components/quant-ui";
import { LOGICAL_DATASET_CATALOG, toLogicalDatasetText } from "@/lib/logical-dataset";

type Cell = { h1?: string; h2?: string };
type QueueItem = {
  id: string;
  name: string;
  status: string;
  rule_locked_label?: string;
  data_source?: string;
  available_at_decision?: string;
  ran_label?: string;
  verdict?: string;
  C?: Cell;
  D?: Cell;
};
type Queue = {
  /** Absolute path may exist in the JSON snapshot; never render raw. */
  location?: string;
  updated?: string;
  pass_rule?: string;
  baseline?: {
    window?: string;
    trade?: string;
    C?: { h1?: string; h2?: string; year?: string };
    D?: { h1?: string; h2?: string; year?: string };
  };
  items: QueueItem[];
};

export function FactorQueuePanel() {
  const [queue, setQueue] = useState<Queue | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    fetch("/factor-queue/queue.json", { cache: "no-store" })
      .then((r) => {
        if (!r.ok) throw new Error(`读取因子研究队列失败（${r.status}）`);
        return r.json() as Promise<Queue>;
      })
      .then((data) => {
        if (alive) setQueue(data);
      })
      .catch((e: unknown) => {
        if (alive) setError(e instanceof Error ? e.message : "读取因子研究队列失败");
      });
    return () => {
      alive = false;
    };
  }, []);

  const base = queue?.baseline;
  const hasIncomplete = queue?.items.some((i) => i.status !== "跑完") ?? false;

  return (
    <Panel title="因子研究队列" right={queue?.updated ? <span className="mono text-[10px]" style={{ color: "var(--warn)" }}>研究快照 {queue.updated}</span> : undefined}>
      <div className="p-4">
        <p className="text-xs leading-5" style={{ color: "var(--ink-soft)" }}>
          研究快照{queue?.updated ? `（日期 ${queue.updated}）` : ""}：只展示已经写死的条目和四格，不能在这里跑，不能改 09:26。
          数据来源以<a className="underline" href="/data" style={{ color: "var(--p-gold)" }}>数据健康页的来源总账</a>为准，这里不维护第二份来源清单。
          页面只显示逻辑数据集名（如 {LOGICAL_DATASET_CATALOG.factor_queue}），不展示服务器绝对路径。
        </p>
        {queue?.location ? (
          <p className="mono mt-2 text-[11px]" style={{ color: "var(--ink-mute)" }}>
            研究数据集 {toLogicalDatasetText(queue.location)}
          </p>
        ) : null}
        {queue?.pass_rule ? (
          <p className="mt-2 text-xs leading-5" style={{ color: "var(--ink-soft)" }}>{queue.pass_rule}</p>
        ) : null}
        {base ? (
          <p className="mono mt-2 text-[11px] leading-5" style={{ color: "var(--ink-mute)" }}>
            基准 {base.window}，{base.trade}。C 上半年 {base.C?.h1}，下半年 {base.C?.h2}，全年 {base.C?.year}。D 上半年 {base.D?.h1}，下半年 {base.D?.h2}，全年 {base.D?.year}。
          </p>
        ) : null}
        {hasIncomplete ? (
          <p className="mt-2 text-xs leading-5" style={{ color: "var(--warn)" }}>
            队列中存在未跑或数据未对齐的条目，当前仅作展示，不可直接运行。
          </p>
        ) : null}
        {error ? <p className="mt-3 text-xs" style={{ color: "var(--warn)" }}>{error}</p> : null}
        {!queue && !error ? <p className="mt-3 text-xs" style={{ color: "var(--ink-mute)" }}>正在读取队列。</p> : null}
        {queue ? (
          <div className="mt-3 overflow-x-auto">
            <table className="w-full min-w-[1100px] text-left text-xs">
              <thead>
                <tr style={{ color: "var(--ink-mute)" }}>
                  <th className="p-3">因子</th>
                  <th className="p-3">状态</th>
                  <th className="p-3">规则进队列前写死</th>
                  <th className="p-3">数据来源</th>
                  <th className="p-3">决策那天早上能不能拿到</th>
                  <th className="p-3">有没有跑</th>
                  <th className="p-3">C 上半年</th>
                  <th className="p-3">C 下半年</th>
                  <th className="p-3">D 上半年</th>
                  <th className="p-3">D 下半年</th>
                  <th className="p-3">四格</th>
                </tr>
              </thead>
              <tbody>
                {queue.items.map((item) => (
                  <tr key={item.id} className="border-t align-top" style={{ borderColor: "var(--hairline)" }}>
                    <td className="p-3"><span className="mono" style={{ color: "var(--p-gold)" }}>{item.id}</span> {item.name}</td>
                    <td className="p-3">{item.status}</td>
                    <td className="p-3">{item.rule_locked_label ?? "—"}</td>
                    <td className="max-w-xs p-3" style={{ color: "var(--ink-soft)" }}>
                      {item.data_source ? toLogicalDatasetText(item.data_source) : "—"}
                    </td>
                    <td className="max-w-xs p-3" style={{ color: "var(--ink-soft)" }}>
                      {item.available_at_decision ? toLogicalDatasetText(item.available_at_decision) : "—"}
                    </td>
                    <td className="p-3">{item.ran_label ?? "—"}</td>
                    <td className="mono p-3">{item.C?.h1 ?? "—"}</td>
                    <td className="mono p-3">{item.C?.h2 ?? "—"}</td>
                    <td className="mono p-3">{item.D?.h1 ?? "—"}</td>
                    <td className="mono p-3">{item.D?.h2 ?? "—"}</td>
                    <td className="p-3">{item.verdict ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </div>
    </Panel>
  );
}
