import { useCallback, useEffect, useState } from "react";
export type Theme = "dark" | "light" | "system";
export function useTheme() {
  const [theme, setThemeState] = useState<Theme>(() => (localStorage.getItem("qd-theme") as Theme) || "dark");
  useEffect(() => { const dark = theme === "dark" || (theme === "system" && matchMedia("(prefers-color-scheme: dark)").matches); document.documentElement.classList.toggle("dark", dark); document.documentElement.style.colorScheme = dark ? "dark" : "light"; localStorage.setItem("qd-theme", theme); }, [theme]);
  const setTheme = useCallback((value: Theme) => setThemeState(value), []);
  return { theme, setTheme, resolved: document.documentElement.classList.contains("dark") ? "dark" : "light" };
}
