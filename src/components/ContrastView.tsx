import { contrastModeForDate, OFFICIAL_C_RANKING_SINCE, type ContrastDayDTO, type PickDTO } from "@contracts/quant";
import { IS_OPEN_SOURCE } from "@contracts/edition";

export const SIM_LABEL = "模拟，不下单";

const pct = (v: number | null | undefined) => (v == null ? "—" : `${v >= 0 ? "+" : ""}${(v * 100).toFixed(2)}%`);

function Column({ id, mark, title, hint, picks, overlap, empty, sim, badge }: { id: "C" | "D"; mark: string; title: string; hint: string; picks: PickDTO[]; overlap: Set<string>; empty: string; sim?: boolean; badge: string }) {
  return (
    <section className="min-w-0 border" style={{ borderColor: "var(--hairline)" }} data-testid={`contrast-col-${id}`} aria-label={`${mark} 路径`}>
      <header className="flex flex-wrap items-center gap-2 border-b px-3 py-2" style={{ borderColor: "var(--hairline)" }}>
        <span className="mono text-sm font-semibold">{mark}</span>
        <span className="text-xs">{title}</span>
        {sim
          ? <span className="mono ml-auto border px-1.5 py-0.5 text-[10px]" style={{ borderColor: "var(--warn)", color: "var(--warn)" }} data-testid={`sim-badge-${id}`}>{SIM_LABEL}</span>
          : <span className="mono ml-auto border px-1.5 py-0.5 text-[10px]" style={{ borderColor: "var(--p-gold)", color: "var(--p-gold)" }} data-testid={`ledger-badge-${id}`}>{badge}</span>}
        <span className="w-full text-[11px]" style={{ color: "var(--ink-mute)" }}>{hint}</span>
      </header>
      {picks.length ? (
        <table className="w-full border-collapse text-left text-xs">
          <thead><tr className="border-b" style={{ borderColor: "var(--hairline)", color: "var(--ink-mute)" }}><th className="p-2">#</th><th className="p-2">代码 / 名称</th><th className="p-2 text-right">分数</th><th className="p-2 text-right">竞价涨幅</th><th className="p-2">与对方</th></tr></thead>
          <tbody>
            {picks.map((p) => {
              const both = overlap.has(p.code);
              return (
                <tr key={p.code} data-overlap={both ? "1" : "0"} className="border-b" style={{ borderColor: "var(--hairline)", background: both ? "color-mix(in oklch, var(--p-gold) 16%, transparent)" : undefined }}>
                  <td className="mono p-2">{p.rank}</td>
                  <td className="p-2"><span className="mono">{p.code}</span> <span>{p.name}</span></td>
                  <td className="mono p-2 text-right">{p.score.toFixed(2)}</td>
                  <td className="mono p-2 text-right">{pct(p.gap)}</td>
                  <td className="p-2">{both ? <span className="mono text-[10px] font-semibold" style={{ color: "var(--p-gold)" }}>重合</span> : <span className="mono text-[10px]" style={{ color: "var(--ink-mute)" }}>独有</span>}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : <p className="p-4 text-xs" style={{ color: "var(--ink-mute)" }}>{empty}</p>}
    </section>
  );
}

/** Presentational contrast. Open-source prefers live C↔D from the same 09:25 tape when dContrast exists. */
export function ContrastView({ day }: { day: ContrastDayDTO | null }) {
  const date = day?.date ?? "";
  const openCd = Boolean(IS_OPEN_SOURCE && day?.c && day?.dContrast);

  if (openCd) {
    const overlap = new Set(day?.overlap ?? []);
    const c = day?.c?.targets ?? [];
    const d = day?.dContrast?.targets ?? [];
    return (
      <div data-testid="contrast-view" data-contrast-mode="cd">
        <div className="flex flex-wrap items-center gap-3 border-b px-3 py-2 text-xs" style={{ borderColor: "var(--hairline)" }} data-testid="contrast-summary">
          <span className="mono font-semibold" style={{ color: "var(--warn)" }}>C ↔ D · {SIM_LABEL}</span>
          <span>同源 09:25 快照：左侧 C（合成分，与正式钉死口径一致），右侧 D（九档权重）。都不下单、不进正式账本。</span>
          <span className="mono ml-auto">{day?.date ?? "—"} · 重合 {overlap.size} / C {c.length} / D {d.length}</span>
        </div>
        <div className="grid gap-3 p-3 min-[900px]:grid-cols-2">
          <Column id="C" mark="C" title="公式合成排序" badge={SIM_LABEL} hint={day?.c ? `版本 ${day.c.version} · ${day.c.source ?? "竞价快照"}` : "尚无 C 结果"} picks={c} overlap={overlap} empty="点「开始筛选」后这里会出现 C 名单。" sim />
          <Column id="D" mark="D" title="九档权重排序" badge={SIM_LABEL} hint={day?.dContrast ? `版本 ${day.dContrast.version} · ${day.dContrast.source ?? "竞价快照"}` : "尚无 D 结果"} picks={d} overlap={overlap} empty="点「开始筛选」后这里会出现 D 名单。" sim />
        </div>
      </div>
    );
  }

  const overlap = new Set(day?.overlap ?? []);
  const d = day?.d?.targets ?? []; const c = day?.c?.targets ?? [];
  const mode = date ? contrastModeForDate(date) : "consistency";
  const history = mode === "history";
  const leftTitle = history ? "旧 D · 九档权重正式" : "正式账本 · C 排序";
  const leftBadge = history ? "历史正式（旧 D）" : "正式 · C 钉死";
  const leftHint = day?.d
    ? (history ? `版本 ${day.d.version} · 09:26 记录（钉死前九档）` : `版本 ${day.d.version} · 09:26 记录（按 C 钉死排序）`)
    : (history ? "当天没有正式账本记录" : "当天没有正式账本记录");
  const leftEmpty = history ? "这一天没有钉死前的正式选股记录。" : "这一天没有正式账本选股记录。";
  const rightTitle = history ? "公式合成对照（12-02）" : "09:41 C 重算对照";
  const rightHint = day?.c
    ? `版本 ${day.c.version} · 09:41 后生成 · ${day.c.source ?? "竞价快照"}`
    : "C 路径上线前没有记录";
  const summary = history
    ? `钉死前历史对照（< ${OFFICIAL_C_RANKING_SINCE}）：左侧是当时正式九档（旧 D），右侧是事后 C 公式对照。不下单、不进账本。`
    : `钉死后一致性校验（≥ ${OFFICIAL_C_RANKING_SINCE}）：左侧正式 09:26 已按 C 排序；右侧是 09:41 重算，用于校验一致性。不一致才是事故。本面板只读。`;
  const countLabel = history ? `重合 ${overlap.size} / 旧D ${d.length} / C ${c.length}` : `重合 ${overlap.size} / 正式 ${d.length} / 对照 ${c.length}`;
  return (
    <div data-testid="contrast-view" data-contrast-mode={mode}>
      <div className="flex flex-wrap items-center gap-3 border-b px-3 py-2 text-xs" style={{ borderColor: "var(--hairline)" }} data-testid="contrast-summary">
        <span className="mono font-semibold" style={{ color: "var(--warn)" }}>{history ? "历史对照" : "一致性校验"} · {SIM_LABEL}</span>
        <span>{summary}</span>
        <span className="mono ml-auto">{day?.date ?? "—"} · {countLabel}</span>
      </div>
      <div className="grid gap-3 p-3 min-[900px]:grid-cols-2">
        <Column id="D" mark={history ? "D" : "正式"} title={leftTitle} badge={leftBadge} hint={leftHint} picks={d} overlap={overlap} empty={leftEmpty} />
        <Column id="C" mark="C" title={rightTitle} badge={SIM_LABEL} hint={rightHint} picks={c} overlap={overlap} empty="这一天没有 C 的记录（C 每个交易日 09:41 后自动生成，上线前的日期没有）。" sim />
      </div>
    </div>
  );
}
