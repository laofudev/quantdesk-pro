import { useEffect, useState, type FormEvent } from "react";
import { Eye, EyeOff, LoaderCircle, LockKeyhole, ShieldCheck, UserRound } from "lucide-react";
import { useLocation, useNavigate } from "react-router";
import { toast } from "sonner";
import { trpc } from "@/providers/trpc";
import { useTheme } from "@/hooks/useTheme";

export default function Login() {
  const navigate = useNavigate();
  const location = useLocation();
  const from = (location.state as { from?: unknown } | null)?.from;
  const nextPath = typeof from === "string" && from.startsWith("/") && !from.startsWith("//") ? from : "/";
  const utils = trpc.useUtils();
  const { theme, setTheme } = useTheme();
  const status = trpc.auth.status.useQuery();
  const me = trpc.auth.me.useQuery(undefined, { retry: false });
  const [registering, setRegistering] = useState(false);
  const [username, setUsername] = useState("");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (status.data) setRegistering(!status.data.initialized);
  }, [status.data]);
  useEffect(() => {
    if (me.data) navigate(nextPath, { replace: true });
  }, [me.data, navigate, nextPath]);

  const login = trpc.auth.login.useMutation({
    onSuccess: async (user) => {
      utils.auth.me.setData(undefined, user);
      await utils.invalidate();
      navigate(nextPath, { replace: true });
    },
    onError: (e) => setError(e.message),
  });
  const register = trpc.auth.register.useMutation({
    onSuccess: async (user) => {
      utils.auth.me.setData(undefined, user);
      await utils.invalidate();
      toast.success(user.role === "admin" ? "管理员账号已创建" : "账号已创建");
      navigate(nextPath, { replace: true });
    },
    onError: (e) => setError(e.message),
  });
  const pending = login.isPending || register.isPending;

  function submit(e: FormEvent) {
    e.preventDefault();
    setError("");
    if (registering && password !== confirm) { setError("两次输入的密码不一致"); return; }
    if (registering) register.mutate({ username, password, name: name || undefined });
    else login.mutate({ username, password });
  }

  return <div className="grid min-h-dvh lg:grid-cols-[1.1fr_1fr]" style={{ background: "var(--bg)", color: "var(--ink)" }}>
    <section className="relative hidden flex-col justify-between overflow-hidden border-r p-12 lg:flex" style={{ borderColor: "var(--hairline)", background: "var(--panel)" }}>
      <div className="mono text-sm" style={{ color: "var(--p-gold)" }}>Q/ QUANTDESK PRO</div>
      <div className="relative z-10 max-w-xl">
        <div className="mono mb-5 text-[11px] tracking-[.22em]" style={{ color: "var(--ink-mute)" }}>AUCTION RESEARCH · PRIVATE BY DESIGN</div>
        <h1 className="text-5xl font-medium leading-tight tracking-tight">把每一次竞价决策，<br />留在可验证的数据里。</h1>
        <p className="mt-6 max-w-lg text-sm leading-7" style={{ color: "var(--ink-soft)" }}>私有化部署、独立账号、服务端数据隔离。只研究真实留存数据，不预填业绩，不连接券商下单。</p>
      </div>
      <div className="mono flex gap-8 text-[10px]" style={{ color: "var(--ink-mute)" }}><span>PIT / NO LOOKAHEAD</span><span>OFFICIAL / SHADOW</span><span>LOCAL AUTH</span></div>
      <div className="pointer-events-none absolute -bottom-40 -right-40 h-[520px] w-[520px] rounded-full border opacity-30" style={{ borderColor: "var(--p-gold)", boxShadow: "0 0 0 80px color-mix(in oklch, var(--p-gold) 3%, transparent), 0 0 0 160px color-mix(in oklch, var(--p-cyan) 2%, transparent)" }} />
    </section>
    <main className="safe-bottom flex min-h-dvh items-center justify-center px-5 py-10 sm:px-10">
      <div className="w-full max-w-[420px]">
        <div className="mb-10 flex items-center justify-between">
          <div><div className="mono text-sm" style={{ color: "var(--p-gold)" }}>Q/ QUANTDESK PRO</div><div className="mono mt-2 text-[10px] tracking-[.16em]" style={{ color: "var(--ink-mute)" }}>PRIVATE RESEARCH WORKBENCH</div></div>
          <button type="button" className="hairline-button h-11 px-3 text-xs" onClick={() => setTheme(theme === "dark" ? "light" : "dark")}>{theme === "dark" ? "浅色" : "深色"}</button>
        </div>
        {status.isLoading ? <div className="flex h-72 items-center justify-center"><LoaderCircle className="animate-spin" size={22} style={{ color: "var(--p-gold)" }} /></div> : <>
          <div className="mb-8"><div className="mono mb-3 text-[10px]" style={{ color: "var(--p-cyan)" }}>{registering ? "FIRST RUN / ADMIN SETUP" : "SECURE SIGN IN"}</div><h2 className="text-2xl font-semibold">{registering ? "创建管理员账号" : "登录研究工作台"}</h2><p className="mt-3 text-sm leading-6" style={{ color: "var(--ink-soft)" }}>{registering ? "第一个账号将成为管理员。创建后默认关闭注册，请妥善保管密码。" : "使用部署时创建的账号登录。会话有效期为 7 天。"}</p></div>
          <form onSubmit={submit} className="space-y-5">
            {registering ? <label className="block"><span className="label mb-2 block">显示名称（可选）</span><input className="field" value={name} onChange={(e) => setName(e.target.value)} maxLength={50} autoComplete="name" placeholder="例如：研究管理员" /></label> : null}
            <label className="block"><span className="label mb-2 block">账号</span><div className="relative"><UserRound className="pointer-events-none absolute left-3 top-3.5" size={16} style={{ color: "var(--ink-mute)" }} /><input className="field pl-10" value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" autoCapitalize="none" spellCheck={false} required minLength={3} maxLength={64} placeholder="字母、数字或邮箱" /></div></label>
            <label className="block"><span className="label mb-2 block">密码</span><div className="relative"><LockKeyhole className="pointer-events-none absolute left-3 top-3.5" size={16} style={{ color: "var(--ink-mute)" }} /><input className="field pl-10 pr-12" type={showPassword ? "text" : "password"} value={password} onChange={(e) => setPassword(e.target.value)} autoComplete={registering ? "new-password" : "current-password"} required minLength={registering ? 10 : 1} maxLength={128} placeholder={registering ? "至少 10 位，包含字母和数字" : "输入密码"} /><button type="button" className="absolute right-0 top-0 flex h-11 w-11 items-center justify-center" onClick={() => setShowPassword((v) => !v)} aria-label={showPassword ? "隐藏密码" : "显示密码"}>{showPassword ? <EyeOff size={17} /> : <Eye size={17} />}</button></div></label>
            {registering ? <label className="block"><span className="label mb-2 block">确认密码</span><input className="field" type={showPassword ? "text" : "password"} value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="new-password" required minLength={10} maxLength={128} /></label> : null}
            {error ? <div role="alert" className="border-l-2 px-3 py-2 text-sm" style={{ borderColor: "var(--up)", background: "color-mix(in oklch, var(--up) 7%, transparent)", color: "var(--up)" }}>{error}</div> : null}
            {status.error ? <div role="alert" className="text-sm" style={{ color: "var(--up)" }}>无法连接认证服务，请检查数据库和部署日志。</div> : null}
            <button className="primary-button h-12 w-full" type="submit" disabled={pending || !status.data}>{pending ? <LoaderCircle className="animate-spin" size={17} /> : <ShieldCheck size={17} />}{registering ? "创建账号并进入" : "登录"}</button>
          </form>
          {status.data?.initialized && status.data.registrationOpen ? <button type="button" className="mt-5 min-h-11 w-full text-sm" style={{ color: "var(--p-cyan)" }} onClick={() => { setRegistering((v) => !v); setError(""); }}>{registering ? "返回账号登录" : "注册新账号"}</button> : null}
          <div className="mono mt-10 border-t pt-5 text-[10px] leading-5" style={{ borderColor: "var(--hairline)", color: "var(--ink-mute)" }}>SCRYPT PASSWORD HASH · HTTPONLY SESSION<br />服务器重启不会丢失账号与业务数据</div>
        </>}
      </div>
    </main>
  </div>;
}
