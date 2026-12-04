import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Panel, Num } from "@/components/quant-ui";
import { trpc } from "@/providers/trpc";
import {
  buildChampionChallengerCompare,
  type ChampionChallengerCompare,
} from "@/lib/champion-challenger";

type LedgerRow = {
  experiment_id: string;
  hypothesis: string;
  strategy_family: string;
  status: string;
  reject_reason: string | null;
  log_ref?: string | null;
  shadow_from?: string | null;
  shadow_to?: string | null;
  appended_at: string;
};

function parseJsonl(text: string): LedgerRow[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LedgerRow);
}

function pickChallenger(rows: LedgerRow[]): LedgerRow | null {
  const shadowish = rows.filter((r) => r.status === "shadow" || r.status === "failed");
  if (!shadowish.length) return null;
  return [...shadowish].sort((a, b) => b.appended_at.localeCompare(a.appended_at))[0] ?? null;
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="border-t py-2" style={{ borderColor: "var(--hairline)" }}>
      <div className="label">{label}</div>
      <div className="mt-1 text-xs" style={{ color: "var(--ink-soft)" }}>{children}</div>
    </div>
  );
}

function CompareBody({ card }: { card: ChampionChallengerCompare }) {
  const c = card.compare;
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <div className="p-4">
        <div className="mono text-[10px]" style={{ color: "var(--p-gold)" }}>CHAMPION</div>
        <div className="mt-1 text-sm font-medium">{card.champion.label}</div>
        <p className="mt-2 text-xs leading-5" style={{ color: "var(--ink-mute)" }}>{card.champion.note}</p>
      </div>
      <div className="p-4">
        <div className="mono text-[10px]" style={{ color: "var(--p-gold)" }}>CHALLENGER</div>
        <div className="mt-1 text-sm font-medium">{card.challenger.label}</div>
        <p className="mt-2 text-xs leading-5" style={{ color: "var(--ink-soft)" }}>{card.challenger.hypothesis}</p>
        <p className="mono mt-1 text-[10px]" style={{ color: "var(--ink-mute)" }}>
          status={card.challenger.status}
          {card.challenger.experimentId ? ` · ${card.challenger.experimentId}` : ""}
        </p>
        {card.challenger.admissionReason ? (
          <p className="mt-2 text-xs" style={{ color: card.challenger.admissionOk ? "var(--ink-soft)" : "var(--warn)" }}>
            准入：{card.challenger.admissionReason}
          </p>
        ) : null}
      </div>
      <div className="border-t p-4 lg:col-span-2" style={{ borderColor: "var(--hairline)" }}>
        <div className="mono text-[10px]" style={{ color: "var(--ink-mute)" }}>
          对照证据 · evidence={c.evidence} · 预定覆盖≥{c.requiredCoverageDays}日 · 自动晋升已关
        </div>
        <div className="mt-2 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <Field label="最差区间">
            {c.worstInterval ? (
              <>
                <span className="mono">{c.worstInterval.testFrom} → {c.worstInterval.testTo}</span>
                <div>
                  总收益 <Num value={c.worstInterval.totalReturn} kind="percent" signed />
                  {" · "}日均 <Num value={c.worstInterval.avgNet} kind="percent" signed />
                  {" · "}{c.worstInterval.trades} 笔
                </div>
              </>
            ) : "证据不足"}
          </Field>
          <Field label="合并收益（不只平均）">
            总收益 <Num value={c.mergedTotalReturn} kind="percent" signed />
            {" · "}日均 <Num value={c.mergedAvgNet} kind="percent" signed />
            {" · "}{c.mergedTrades} 笔
          </Field>
          <Field label="交易集中度">
            {c.tradeConcentrationMaxDayShare == null
              ? c.tradeConcentrationNote
              : (
                <>
                  最大单日占比 <Num value={c.tradeConcentrationMaxDayShare} kind="percent" />
                  <div className="mt-1">{c.tradeConcentrationNote}</div>
                </>
              )}
          </Field>
          <Field label="近似成交">
            {c.approxFillRate == null
              ? c.approxFillNote
              : (
                <>
                  {c.approxFillCount} 笔 · 占比 <Num value={c.approxFillRate} kind="percent" />
                  <div className="mt-1">{c.approxFillNote}</div>
                </>
              )}
          </Field>
          <Field label="Shadow 覆盖时间">
            {c.shadowFrom && c.shadowTo ? (
              <>
                <span className="mono">{c.shadowFrom} → {c.shadowTo}</span>
                <div>
                  {c.shadowCoverageDays ?? "—"} 日日历跨度 · {c.coverageMet ? "已达预定覆盖" : "未达预定覆盖"}
                </div>
              </>
            ) : "证据不足：未记录覆盖起止"}
          </Field>
          <Field label="DSR／试验数">
            {c.dsr
              ? (c.dsr.evidence === "insufficient" || c.dsr.dsr == null
                ? <>insufficient{c.dsr.trialAttemptsCounted != null ? ` · N=${c.dsr.trialAttemptsCounted}` : ""}</>
                : <>{c.dsr.dsr.toFixed(3)}{c.dsr.trialAttemptsCounted != null ? ` · N=${c.dsr.trialAttemptsCounted}` : ""}</>)
              : "—"}
          </Field>
        </div>
        <div
          className="mt-4 border-l-2 pl-3 text-xs leading-5"
          style={{
            borderColor: c.readyForHumanCompare ? "var(--p-cyan)" : "var(--warn)",
            color: "var(--ink-soft)",
          }}
        >
          {c.readyForHumanCompare
            ? "已达预定覆盖且证据完整：可在「系统设置 → 收盘后自迭代」人工批准 promotion_pending。本面板不切换 official，当时信号不可改。"
            : `对照未就绪或证据不足（evidence=${c.evidence}，coverageMet=${c.coverageMet}）：不晋升。诊断「影子重跑 B0」不走此候选准入。`}
        </div>
        {c.evidenceNotes.length ? (
          <ul className="mt-3 max-h-40 space-y-1 overflow-auto text-[11px]" style={{ color: "var(--ink-mute)" }}>
            {c.evidenceNotes.slice(0, 12).map((n) => <li key={n}>· {n}</li>)}
          </ul>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Read-only Champion／Challenger panel for Backtest research page (§10.3).
 * Uses experiment ledger + research settings active label; never promotes.
 */
export function ShadowChampionPanel() {
  const research = trpc.research.get.useQuery(undefined, { staleTime: 30_000 });
  const [rows, setRows] = useState<LedgerRow[] | null>(null);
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

  const card = useMemo(() => {
    if (!rows?.length) return null;
    const challenger = pickChallenger(rows);
    if (!challenger) return null;
    const active = research.data?.settings?.activeStrategy;
    return buildChampionChallengerCompare({
      championLabel: active ? `当前 official Champion · ${String(active).toUpperCase()}` : "当前 official Champion",
      challenger: {
        strategyFamily: challenger.strategy_family,
        hypothesis: challenger.hypothesis,
        status: challenger.status,
        experimentId: challenger.experiment_id,
        log_ref: challenger.log_ref,
        reject_reason: challenger.reject_reason,
      },
    });
  }, [rows, research.data?.settings?.activeStrategy]);

  const pending = research.data?.proposals?.filter(
    (p) => p.status === "promotion_pending" || p.status === "pending",
  ) ?? [];

  return (
    <Panel
      title="Shadow · Champion／Challenger 对照"
      right={<span className="mono text-[10px]" style={{ color: "var(--ink-mute)" }}>READ-ONLY · 不改 09:26</span>}
    >
      <div className="p-4">
        <p className="text-xs leading-5" style={{ color: "var(--ink-soft)" }}>
          展示最差区间、交易集中度、近似成交、shadow 覆盖时间与证据是否不足——不只平均收益。
          达到预定覆盖后生成对照供人工批准；自动 official 晋升保持关闭。当时信号不可改。
        </p>
        {pending.length ? (
          <p className="mono mt-2 text-[11px]" style={{ color: "var(--p-gold)" }}>
            系统设置中有 {pending.length} 条 promotion_pending，批准入口在设置页（本面板不调用晋升）。
          </p>
        ) : null}
        {error ? <p className="mt-3 text-xs" style={{ color: "var(--warn)" }}>{error}</p> : null}
        {!rows && !error ? <p className="mt-3 text-xs" style={{ color: "var(--ink-mute)" }}>正在读取实验总账…</p> : null}
        {rows && !card ? (
          <p className="mt-3 text-xs" style={{ color: "var(--ink-mute)" }}>
            尚无候选 shadow／失败准入记录。自迭代写入实验总账后，这里会生成 Champion／Challenger 对照；证据不足不晋升。
          </p>
        ) : null}
        {card ? <CompareBody card={card} /> : null}
      </div>
    </Panel>
  );
}
