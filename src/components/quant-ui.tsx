import { useState, type ReactNode } from "react";
import { AlertTriangle, ArrowRight, Check, ChevronDown, Clock3, LoaderCircle, X } from "lucide-react";

export function StatusBadge({ status, label }: { status: string; label?: string }) {
  const map: Record<string, { text: string; color: string; bg: string }> = {
    ok: { text: label ?? "正常", color: "var(--down)", bg: "color-mix(in oklch, var(--down) 10%, transparent)" },
    official: { text: label ?? "OFFICIAL", color: "var(--p-gold)", bg: "color-mix(in oklch, var(--p-gold) 10%, transparent)" },
    shadow: { text: label ?? "SHADOW", color: "var(--ink-soft)", bg: "color-mix(in oklch, var(--ink) 6%, transparent)" },
    manual: { text: label ?? "MANUAL", color: "var(--ink-soft)", bg: "color-mix(in oklch, var(--ink) 6%, transparent)" },
    late: { text: label ?? "LATE", color: "var(--warn)", bg: "color-mix(in oklch, var(--warn) 10%, transparent)" },
    pending: { text: label ?? "等待", color: "var(--ink-soft)", bg: "color-mix(in oklch, var(--ink) 6%, transparent)" },
    running: { text: label ?? "运行中", color: "var(--p-cyan)", bg: "color-mix(in oklch, var(--p-cyan) 10%, transparent)" },
    done: { text: label ?? "已完成", color: "var(--down)", bg: "color-mix(in oklch, var(--down) 10%, transparent)" },
    failed: { text: label ?? "失败", color: "var(--danger)", bg: "color-mix(in oklch, var(--danger) 10%, transparent)" },
    partial: { text: label ?? "不完整", color: "var(--warn)", bg: "color-mix(in oklch, var(--warn) 10%, transparent)" },
    degraded: { text: label ?? "降级", color: "var(--warn)", bg: "color-mix(in oklch, var(--warn) 10%, transparent)" },
    empty: { text: label ?? "无数据", color: "var(--ink-soft)", bg: "color-mix(in oklch, var(--ink) 6%, transparent)" },
  };
  const s = map[status] ?? map.pending!;
  return <span className="mono inline-flex min-h-[22px] items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-semibold tracking-wide" style={{ color: s.color, background: s.bg }}>{status === "done" || status === "ok" ? <Check size={11} /> : status === "failed" ? <X size={11} /> : status === "running" ? <LoaderCircle size={11} className="animate-spin" /> : status === "pending" ? <Clock3 size={11} /> : null}{s.text}</span>;
}
export function Num({ value, kind = "number", signed = false, className = "" }: { value: number | null | undefined; kind?: "number" | "percent" | "amount" | "score" | "integer"; signed?: boolean; className?: string }) {
  if (value === null || value === undefined || !Number.isFinite(value)) return <span className={`mono ${className}`} style={{ color: "var(--ink-mute)" }}>—</span>;
  let text = ""; if (kind === "percent") text = `${signed && value > 0 ? "+" : ""}${(value * 100).toFixed(2)}%`;
  else if (kind === "amount") text = Math.abs(value) >= 1e8 ? `${(value / 1e8).toFixed(2)} 亿` : Math.abs(value) >= 1e4 ? `${(value / 1e4).toFixed(1)} 万` : value.toFixed(0);
  else text = value.toFixed(kind === "integer" ? 0 : 2);
  return <span className={`mono ${className}`} style={{ color: signed && value !== 0 ? value > 0 ? "var(--up)" : "var(--down)" : undefined }}>{text}</span>;
}
export function Panel({ title, right, children, className = "" }: { title: string; right?: ReactNode; children: ReactNode; className?: string }) {
  return <section className={`panel ${className}`}><header className="panel-header"><h2 className="panel-title">{title}</h2>{right}</header>{children}</section>;
}
/** Display-only collapse: keeps children mounted only when open; default closed. */
export function FoldSection({ title, hint, children, defaultOpen = false, className = "" }: { title: string; hint?: ReactNode; children: ReactNode; defaultOpen?: boolean; className?: string }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <section className={`panel ${className}`}>
      <button type="button" className="panel-header w-full cursor-pointer text-left" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <h2 className="panel-title flex items-center gap-2">
          <ChevronDown size={14} style={{ transform: open ? "rotate(180deg)" : undefined, transition: "transform .15s ease-out", color: "var(--ink-mute)" }} />
          {title}
        </h2>
        {hint ?? <span className="mono text-[10px]" style={{ color: "var(--ink-mute)" }}>{open ? "收起" : "展开"}</span>}
      </button>
      {open ? children : null}
    </section>
  );
}
export function EmptyState({ title, description, action, onAction, compact = false }: { title: string; description: string; action?: string; onAction?: () => void; compact?: boolean }) {
  return <div className={`flex flex-col items-start justify-center ${compact ? "min-h-[150px] p-5" : "min-h-[260px] p-8"}`}><div className="mono mb-3 text-[11px] tracking-[.16em]" style={{ color: "var(--ink-mute)" }}>NO DATA / AWAITING INPUT</div><h3 className="text-base font-semibold">{title}</h3><p className="mt-2 max-w-[54ch] text-sm leading-6" style={{ color: "var(--ink-soft)" }}>{description}</p>{action && onAction ? <button className="hairline-button mt-5" onClick={onAction}>{action}<ArrowRight size={14} /></button> : null}</div>;
}
export function ErrorState({ message, retry }: { message: string; retry?: () => void }) {
  return <div role="alert" className="flex min-h-28 flex-col items-start justify-center gap-3 p-5"><div className="flex items-center gap-2 text-sm" style={{ color: "var(--danger)" }}><AlertTriangle size={16} />{message}</div>{retry ? <button className="hairline-button" onClick={retry}>重新加载</button> : null}</div>;
}
export function LoadingRows({ rows = 5 }: { rows?: number }) { return <div className="space-y-3 p-4" aria-label="正在加载">{Array.from({ length: rows }, (_, i) => <div key={i} className="skeleton-block h-9" style={{ width: `${96 - i * 5}%` }} />)}</div>; }
export function ScoreBar({ score, max = 100 }: { score: number; max?: number }) { const pct = Math.max(0, Math.min(100, Math.abs(score) / max * 100)); return <div className="h-1 w-16 overflow-hidden rounded-full" style={{ background: "color-mix(in oklch, var(--ink) 9%, transparent)" }}><div className="h-full origin-left rounded-full transition-transform duration-200" style={{ width: `${pct}%`, background: score >= 0 ? "var(--p-gold)" : "var(--down)" }} /></div>; }
export function DataStamp({ at, completeness }: { at: number | null | undefined; completeness?: number }) { return <span className="mono text-[10px]" style={{ color: "var(--ink-mute)" }}>{at ? new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).format(at) : "—"}{completeness !== undefined ? ` · ${(completeness * 100).toFixed(1)}%` : ""}</span>; }
export function Sparkline({ values, height = 42 }: { values: number[]; height?: number }) {
  if (values.length < 2) return <div className="mono flex items-center text-[11px]" style={{ height, color: "var(--ink-mute)" }}>样本形成后显示</div>;
  const min = Math.min(...values), max = Math.max(...values), range = max - min || 1; const points = values.map((v, i) => `${i / (values.length - 1) * 100},${height - 4 - (v - min) / range * (height - 8)}`).join(" ");
  return <svg viewBox={`0 0 100 ${height}`} preserveAspectRatio="none" className="w-full" style={{ height }} aria-label="趋势图"><polyline points={points} fill="none" stroke="var(--p-cyan)" strokeWidth="1.5" vectorEffect="non-scaling-stroke" /></svg>;
}
