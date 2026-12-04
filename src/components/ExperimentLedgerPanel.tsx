import { useEffect, useState } from "react";
import { Panel } from "@/components/quant-ui";

type DsrSummary = {
  dsr: number | null;
  evidence?: string;
  trialAttemptsCounted?: number | null;
  note?: string;
};

type ExperimentRow = {
  experiment_id: string;
  parent_id: string | null;
  hypothesis: string;
  author: string;
  strategy_family: string;
  status: string;
  error_type: string | null;
  input_content_hash: string;
  trial_attempt: number;
  input_attempt_total: number;
  appended_at: string;
  reject_reason: string | null;
  does_not_touch_official?: boolean;
  log_ref?: string | null;
  dsr?: DsrSummary | null;
};

function parseDsrFromLogRef(logRef: string | null | undefined): DsrSummary | null {
  if (!logRef) return null;
  try {
    const parsed = JSON.parse(logRef) as { dsr?: DsrSummary | null };
    if (!parsed?.dsr || typeof parsed.dsr !== "object") return null;
    return {
      dsr: parsed.dsr.dsr ?? null,
      evidence: parsed.dsr.evidence,
      trialAttemptsCounted: parsed.dsr.trialAttemptsCounted ?? null,
      note: parsed.dsr.note,
    };
  } catch {
    return null;
  }
}

function parseJsonl(text: string): ExperimentRow[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const row = JSON.parse(line) as ExperimentRow;
      return { ...row, dsr: parseDsrFromLogRef(row.log_ref) };
    });
}

export function ExperimentLedgerPanel() {
  const [rows, setRows] = useState<ExperimentRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    fetch("/experiment-ledger/ledger.jsonl", { cache: "no-store" })
      .then(async (r) => {
        if (!r.ok) throw new Error(`读取实验总账失败（${r.status}）`);
        return r.text();
      })
      .then((text) => {
        if (alive) setRows(parseJsonl(text));
      })
      .catch((e: unknown) => {
        if (alive) setError(e instanceof Error ? e.message : "读取实验总账失败");
      });
    return () => {
      alive = false;
    };
  }, []);

  const failed = rows?.filter((r) => r.status === "failed") ?? [];
  const uniqueHashes = new Set(rows?.map((r) => r.input_content_hash) ?? []).size;

  return (
    <Panel
      title="实验总账（最小版）"
      right={<span className="mono text-[10px]" style={{ color: "var(--ink-mute)" }}>APPEND-ONLY · N={rows?.length ?? 0}</span>}
    >
      <div className="p-4">
        <p className="text-xs leading-5" style={{ color: "var(--ink-soft)" }}>
          只追加研究元数据：身份与谱系、可复现输入、验证协议、资源状态、产物引用、前向与审批。
          相同输入用内容哈希识别，但重复尝试仍计数。失败实验留痕。
          <strong style={{ color: "var(--ink)" }}> 不改正式策略、不写 config_history、不触发晋升。</strong>
        </p>
        {rows ? (
          <p className="mono mt-2 text-[11px]" style={{ color: "var(--ink-mute)" }}>
            总试验 {rows.length} · 唯一输入哈希 {uniqueHashes} · 失败 {failed.length}
            （trialAttemptsCounted 含失败；DSR 只读自 log_ref，不足则 dsr=null）
          </p>
        ) : null}
        {error ? <p className="mt-3 text-xs" style={{ color: "var(--warn)" }}>{error}</p> : null}
        {!rows && !error ? <p className="mt-3 text-xs" style={{ color: "var(--ink-mute)" }}>正在读取实验总账。</p> : null}
        {rows && !rows.length ? (
          <p className="mt-3 text-xs" style={{ color: "var(--ink-mute)" }}>
            尚无条目。用 `ExperimentLedger.append` 往 `public/experiment-ledger/ledger.jsonl` 追加；本页只读展示。
          </p>
        ) : null}
        {rows && rows.length ? (
          <div className="mt-3 max-h-[360px] overflow-auto">
            <table className="w-full min-w-[880px] text-left text-xs">
              <thead>
                <tr style={{ color: "var(--ink-mute)" }}>
                  <th className="p-2">时间 / ID</th>
                  <th className="p-2">假设</th>
                  <th className="p-2">族</th>
                  <th className="p-2">状态</th>
                  <th className="p-2 text-right">尝试</th>
                  <th className="p-2 text-right">DSR</th>
                </tr>
              </thead>
              <tbody>
                {[...rows].reverse().map((row) => (
                  <tr key={row.experiment_id} className="border-t" style={{ borderColor: "var(--hairline)" }}>
                    <td className="p-2">
                      <div className="mono text-[10px]">{row.appended_at}</div>
                      <div className="mono mt-1 text-[9px]" style={{ color: "var(--ink-mute)" }}>{row.experiment_id}</div>
                    </td>
                    <td className="p-2">
                      <div>{row.hypothesis}</div>
                      {row.error_type || row.reject_reason ? (
                        <div className="mt-1 text-[10px]" style={{ color: "var(--warn)" }}>
                          {row.error_type ?? row.reject_reason}
                        </div>
                      ) : null}
                    </td>
                    <td className="p-2 mono">{row.strategy_family}</td>
                    <td className="p-2 mono">{row.status}</td>
                    <td className="p-2 text-right mono">
                      #{row.trial_attempt}
                      <div className="text-[9px]" style={{ color: "var(--ink-mute)" }}>hash {row.input_content_hash.slice(0, 8)}</div>
                    </td>
                    <td className="p-2 text-right mono" title={row.dsr?.note ?? ""}>
                      {row.dsr
                        ? (row.dsr.evidence === "insufficient" || row.dsr.dsr == null
                          ? "insufficient"
                          : row.dsr.dsr.toFixed(3))
                        : "—"}
                      {row.dsr?.trialAttemptsCounted != null ? (
                        <div className="text-[9px]" style={{ color: "var(--ink-mute)" }}>N={row.dsr.trialAttemptsCounted}</div>
                      ) : null}
                    </td>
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
