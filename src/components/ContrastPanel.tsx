import { useState } from "react";
import { IS_OPEN_SOURCE } from "@contracts/edition";
import { contrastModeForDate, OFFICIAL_C_RANKING_SINCE } from "@contracts/quant";
import { trpc } from "@/providers/trpc";
import { ErrorState, LoadingRows, Panel } from "@/components/quant-ui";
import { ContrastView } from "@/components/ContrastView";

/** Home page panel: official ledger ↔ C contrast, or open-source C↔D. Read-only display. */
export function ContrastPanel() {
  const dates = trpc.contrast.dates.useQuery(undefined, { refetchInterval: 60_000 });
  const [picked, setPicked] = useState<string | null>(null);
  const list = dates.data ?? [];
  const date = picked ?? list[0]?.date;
  const day = trpc.contrast.day.useQuery({ date }, { refetchInterval: 30_000 });
  const idx = date ? list.findIndex((x) => x.date === date) : -1;
  const openCd = IS_OPEN_SOURCE && Boolean(day.data?.dContrast && day.data?.c);
  const mode = date ? contrastModeForDate(date) : "consistency";
  const title = openCd
    ? "C ↔ D 选股对照（同源 09:25）"
    : mode === "history"
      ? "钉死前历史对照（旧 D ↔ C）"
      : "钉死后一致性校验（正式 C ↔ 09:41）";
  return (
    <Panel
      title={title}
      right={
        <div className="flex items-center gap-1">
          {!IS_OPEN_SOURCE ? <span className="mono mr-2 hidden text-[10px] sm:inline" style={{ color: "var(--ink-mute)" }}>切分 {OFFICIAL_C_RANKING_SINCE}</span> : null}
          <button className="hairline-button mono min-h-8 px-2 text-[10px]" disabled={idx < 0 || idx >= list.length - 1} onClick={() => setPicked(list[idx + 1]!.date)} aria-label="前一个交易日">←</button>
          <select className="field mono min-h-8 text-[11px]" value={date ?? ""} onChange={(e) => setPicked(e.target.value)} aria-label="交易日">
            {list.length ? list.map((x) => {
              const m = contrastModeForDate(x.date);
              const tag = IS_OPEN_SOURCE
                ? (x.hasD ? "C/D" : x.hasC ? "仅C" : "空")
                : m === "history" ? (x.hasC ? "历史" : "历史·仅正式") : (x.hasC ? "校验" : "校验·仅正式");
              return <option key={x.date} value={x.date}>{x.date}（{tag}）</option>;
            }) : <option value="">今天</option>}
          </select>
          <button className="hairline-button mono min-h-8 px-2 text-[10px]" disabled={idx <= 0} onClick={() => setPicked(list[idx - 1]!.date)} aria-label="后一个交易日">→</button>
        </div>
      }
    >
      {day.isLoading ? <LoadingRows rows={3} /> : day.error ? <ErrorState message={day.error.message} retry={() => day.refetch()} /> : <ContrastView day={day.data ?? null} />}
    </Panel>
  );
}
