import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Navigate, useLocation, useNavigate } from "react-router";
import { CalendarDays, LayoutDashboard, LogOut, Menu, Moon, Search, Settings, SlidersHorizontal, Sun, X } from "lucide-react";
import { IS_OPEN_SOURCE, OPEN_SOURCE_NAV_PATHS } from "@contracts/edition";
import { useAuth } from "@/hooks/useAuth";
import { trpc } from "@/providers/trpc";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { useTheme } from "@/hooks/useTheme";
import { StockDrawer } from "@/components/stock/StockDrawer";

const allNav = [
  { path: "/", label: "今日工作台", short: "今日", icon: LayoutDashboard, key: "G T" },
  { path: "/journal", label: "选股日志", short: "日志", icon: CalendarDays, key: "G J" },
  { path: "/backtest", label: "回测研究", short: "回测", icon: LayoutDashboard, key: "G B", research: true },
  { path: "/factors", label: "因子研究", short: "因子", icon: LayoutDashboard, key: "G F", research: true },
  { path: "/data", label: "数据健康", short: "数据", icon: LayoutDashboard, key: "G D", research: true },
  { path: "/rules", label: "规则说明", short: "规则", icon: LayoutDashboard, key: "", research: true },
  { path: "/settings", label: "设置", short: "设置", icon: Settings, key: "G S" },
] as const;

const nav = IS_OPEN_SOURCE
  ? allNav.filter((n) => (OPEN_SOURCE_NAV_PATHS as readonly string[]).includes(n.path))
  : allNav;

const mobilePaths = IS_OPEN_SOURCE
  ? ["/", "/journal", "/settings"]
  : ["/", "/journal", "/backtest", "/settings"];

const phases: Record<string, string> = { closed: "休市", premarket: "盘前", auction_cancellable: "竞价 · 可撤单", auction_locked: "竞价 · 不可撤单", auction_matched: "竞价已撮合", am: "上午连续竞价", lunch: "午间休市", pm: "下午连续竞价", close_auction: "收盘竞价", after: "已收盘" };

export default function AuthLayout({ children }: { children: ReactNode }) {
  const { user, isLoading, logout } = useAuth(); const navigate = useNavigate(); const location = useLocation();
  const [commandOpen, setCommandOpen] = useState(false); const [helpOpen, setHelpOpen] = useState(false); const [menuOpen, setMenuOpen] = useState(false); const [query, setQuery] = useState("");
  const { theme, setTheme } = useTheme(); const gPending = useRef(false);
  const health = trpc.system.health.useQuery(undefined, { refetchInterval: 15_000, enabled: !!user });
  const stockSearch = trpc.stock.search.useQuery({ q: query }, { enabled: commandOpen && query.trim().length > 0 });
  const helpRows = useMemo(() => IS_OPEN_SOURCE
    ? [["⌘ / Ctrl + K", "命令面板"], ["/", "聚焦结果搜索"], ["G T / G J / G S", "工作台 / 日志 / 设置"], ["Esc", "关闭抽屉"], ["?", "打开本帮助"]]
    : [["⌘ / Ctrl + K", "命令面板"], ["/", "聚焦结果搜索"], ["R", "重算 shadow"], ["1 / 2 / 3", "Top 4 / 8 / 12"], ["G J / G B", "日志 / 回测"], ["G F / G D", "因子 / 数据"], ["Esc", "关闭抽屉"], ["?", "打开本帮助"]], []);
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); setCommandOpen((v) => !v); return; }
      const target = e.target as HTMLElement; if (["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName) || target.isContentEditable) return;
      if (e.key === "?") { e.preventDefault(); setHelpOpen(true); return; }
      if (e.key === "Escape") { setMenuOpen(false); return; }
      if (e.key.toLowerCase() === "g") { gPending.current = true; setTimeout(() => { gPending.current = false; }, 900); return; }
      if (gPending.current) { const item = nav.find((n) => n.key.endsWith(e.key.toUpperCase())); if (item) { navigate(item.path); gPending.current = false; } return; }
      if (!IS_OPEN_SOURCE && e.key.toLowerCase() === "r") window.dispatchEvent(new CustomEvent("qd:rerun"));
      if (!IS_OPEN_SOURCE && ["1", "2", "3"].includes(e.key)) window.dispatchEvent(new CustomEvent("qd:topk", { detail: e.key === "1" ? 4 : e.key === "2" ? 8 : 12 }));
      if (e.key === "/") { e.preventDefault(); document.getElementById("picks-search")?.focus(); }
    };
    window.addEventListener("keydown", handler); return () => window.removeEventListener("keydown", handler);
  }, [navigate]);
  if (isLoading) return <div className="flex min-h-dvh items-center justify-center" style={{ background: "var(--bg)" }}><div className="mono terminal-cursor text-xs" style={{ color: "var(--p-gold)" }}>QUANTDESK / AUTHENTICATING</div></div>;
  if (!user) return <Navigate to="/login" replace state={{ from: `${location.pathname}${location.search}` }} />;
  const active = [...nav].reverse().find((n) => n.path === "/" ? location.pathname === "/" : location.pathname === n.path || location.pathname.startsWith(`${n.path}/`)) ?? nav[0]!;
  const healthy = health.data?.worker.alive && health.data.credential.configured;
  const openStock = (code: string) => { setCommandOpen(false); navigate(`/?stock=${encodeURIComponent(code)}`); };
  const brandSub = IS_OPEN_SOURCE ? "OPEN · C/D SELECT" : "PRO · AUCTION LAB";
  return <div className="min-h-dvh" style={{ background: "var(--bg)", color: "var(--ink)" }}>
    <aside className="fixed inset-y-0 left-0 z-30 hidden w-[220px] flex-col border-r lg:flex" style={{ borderColor: "var(--hairline)", background: "var(--panel)" }}>
      <button className="flex h-14 items-center gap-3 border-b px-5 text-left" style={{ borderColor: "var(--hairline)" }} onClick={() => navigate("/")} aria-label="返回今日工作台"><span className="mono text-xl font-bold" style={{ color: "var(--p-gold)" }}>Q/</span><span><span className="block text-sm font-semibold tracking-wide">QuantDesk</span><span className="mono block text-[9px] tracking-[.2em]" style={{ color: "var(--ink-mute)" }}>{brandSub}</span></span></button>
      <nav className="flex-1 space-y-1 p-3" aria-label="主导航">{nav.map((item) => <button key={item.path} onClick={() => navigate(item.path)} className="group flex min-h-11 w-full items-center gap-3 rounded px-3 text-left text-[13px] transition-colors" style={{ background: location.pathname === item.path || (item.path !== "/" && location.pathname.startsWith(item.path)) ? "color-mix(in oklch, var(--p-gold) 9%, transparent)" : "transparent", color: location.pathname === item.path || (item.path !== "/" && location.pathname.startsWith(item.path)) ? "var(--p-gold)" : "var(--ink-soft)" }}><item.icon size={16} strokeWidth={1.7} /><span className="flex-1">{item.label}</span>{item.key ? <span className="mono text-[9px] opacity-0 transition-opacity group-hover:opacity-60">{item.key}</span> : null}</button>)}</nav>
      <div className="border-t p-4" style={{ borderColor: "var(--hairline)" }}><div className="mb-3 flex items-center gap-2 text-xs"><span className="status-dot" style={{ background: healthy ? "var(--down)" : "var(--warn)" }} /><span style={{ color: "var(--ink-soft)" }}>{healthy ? "采集与凭据就绪" : "需要检查运行状态"}</span></div><button className="hairline-button w-full justify-start" onClick={() => setCommandOpen(true)}><Search size={14} />命令与股票<kbd className="mono ml-auto text-[10px]">⌘K</kbd></button></div>
    </aside>
    <div className="lg:pl-[220px]">
      <header className="sticky top-0 z-20 flex h-14 items-center gap-3 border-b px-3 backdrop-blur-md sm:px-5" style={{ borderColor: "var(--hairline)", background: "color-mix(in oklch, var(--bg) 90%, transparent)" }}>
        <button className="hairline-button h-11 w-11 p-0 lg:hidden" onClick={() => setMenuOpen(true)} aria-label="打开导航"><Menu size={18} /></button>
        <div className="min-w-0 flex-1"><div className="flex items-center gap-2"><h1 className="truncate text-sm font-semibold">{active.label}</h1><span className="mono hidden text-[10px] sm:inline" style={{ color: "var(--ink-mute)" }}>{health.data?.date ?? "—"}</span></div><div className="mono mt-0.5 flex items-center gap-2 text-[10px]" style={{ color: "var(--ink-soft)" }}><span className="status-dot" style={{ background: healthy ? "var(--down)" : "var(--warn)" }} />{health.data ? phases[health.data.phase] : "连接中"}{health.data?.time ? ` · ${health.data.time}` : ""}</div></div>
        <button className="hairline-button h-11 w-11 p-0 sm:w-auto sm:px-3" onClick={() => setCommandOpen(true)} aria-label="搜索股票或命令"><Search size={15} /><span className="hidden xl:inline">搜索 / 命令</span></button>
        <button className="hairline-button h-11 w-11 p-0" onClick={() => setTheme(theme === "dark" ? "light" : "dark")} aria-label="切换明暗主题">{theme === "dark" ? <Sun size={16} /> : <Moon size={16} />}</button>
        <button className="hairline-button hidden h-11 w-11 p-0 sm:inline-flex" onClick={logout} aria-label="退出登录"><LogOut size={16} /></button>
      </header>
      <main className="mx-auto max-w-[1800px] px-3 pb-24 pt-3 sm:px-5 sm:pt-4 lg:pb-12">{children}</main>
    </div>
    <nav className={`safe-bottom fixed inset-x-0 bottom-0 z-30 grid border-t backdrop-blur-lg lg:hidden ${IS_OPEN_SOURCE ? "grid-cols-3" : "grid-cols-4"}`} style={{ borderColor: "var(--hairline)", background: "color-mix(in oklch, var(--panel) 95%, transparent)" }} aria-label="移动端导航">{nav.filter((n) => mobilePaths.includes(n.path)).map((item) => <button key={item.path} onClick={() => navigate(item.path)} className="flex min-h-[58px] flex-col items-center justify-center gap-1 text-[11px]" style={{ color: (item.path === "/" ? location.pathname === "/" : location.pathname === item.path || location.pathname.startsWith(`${item.path}/`)) ? "var(--p-gold)" : "var(--ink-soft)" }}><item.icon size={18} /><span>{item.short}</span></button>)}</nav>
    {menuOpen ? <div className="fixed inset-0 z-40 bg-black/50 lg:hidden" onClick={() => setMenuOpen(false)}><aside className="h-full w-[min(86vw,320px)] p-4" style={{ background: "var(--panel)" }} onClick={(e) => e.stopPropagation()}><div className="mb-4 flex items-center justify-between"><span className="mono text-sm" style={{ color: "var(--p-gold)" }}>Q/ QUANTDESK</span><button className="hairline-button h-11 w-11 p-0" onClick={() => setMenuOpen(false)} aria-label="关闭导航"><X size={18} /></button></div>{nav.map((item) => <button key={item.path} className="flex min-h-12 w-full items-center gap-3 border-b px-2 text-left" style={{ borderColor: "var(--hairline)", color: location.pathname === item.path ? "var(--p-gold)" : "var(--ink)" }} onClick={() => { setMenuOpen(false); navigate(item.path); }}><item.icon size={17} />{item.label}</button>)}<button className="mt-4 flex min-h-12 w-full items-center gap-3 border-t px-2 text-left" style={{ borderColor: "var(--hairline)", color: "var(--ink-soft)" }} onClick={() => { setMenuOpen(false); void logout(); }}><LogOut size={17} />退出登录</button></aside></div> : null}
    <Dialog open={commandOpen} onOpenChange={setCommandOpen}><DialogContent className="top-[12%] translate-y-0 gap-0 overflow-hidden p-0 sm:max-w-xl" style={{ background: "var(--panel)", borderColor: "var(--hairline)" }}><DialogHeader className="sr-only"><DialogTitle>命令面板</DialogTitle><DialogDescription>搜索股票或跳转功能</DialogDescription></DialogHeader><Command shouldFilter={false}><CommandInput value={query} onValueChange={setQuery} placeholder="输入代码、名称，或搜索功能…" /><CommandList><CommandEmpty>{stockSearch.isFetching ? "正在搜索证券库…" : "没有匹配结果"}</CommandEmpty><CommandGroup heading="跳转">{nav.filter((n) => !query || n.label.includes(query)).map((n) => <CommandItem key={n.path} onSelect={() => { navigate(n.path); setCommandOpen(false); setQuery(""); }}><n.icon size={15} />{n.label}<span className="mono ml-auto text-[10px] opacity-50">{n.key}</span></CommandItem>)}</CommandGroup>{stockSearch.data?.length ? <CommandGroup heading="证券">{stockSearch.data.map((s) => <CommandItem key={s.code} onSelect={() => openStock(s.code)}><SlidersHorizontal size={14} /><span>{s.name}</span><span className="mono ml-auto text-[11px] opacity-60">{s.code}</span></CommandItem>)}</CommandGroup> : null}</CommandList></Command></DialogContent></Dialog>
    <Dialog open={helpOpen} onOpenChange={setHelpOpen}><DialogContent style={{ background: "var(--panel)" }}><DialogHeader><DialogTitle>键盘快捷键</DialogTitle><DialogDescription>输入框聚焦时，单键快捷键自动停用。</DialogDescription></DialogHeader><div className="grid grid-cols-2 gap-x-6 gap-y-3 text-sm">{helpRows.map(([k, v]) => <div key={k} className="flex items-center justify-between gap-3 border-b pb-2" style={{ borderColor: "var(--hairline)" }}><span>{v}</span><kbd className="mono text-[10px]" style={{ color: "var(--p-gold)" }}>{k}</kbd></div>)}</div></DialogContent></Dialog>
    <StockDrawer />
  </div>;
}
