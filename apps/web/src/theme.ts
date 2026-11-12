export type Theme = "dark" | "light" | "system";
export function readTheme(): Theme {
  try { const value = localStorage.getItem("alethio.theme"); if (value === "light" || value === "system") return value; } catch {}
  return "dark";
}
export function applyTheme(theme: Theme) {
  try { localStorage.setItem("alethio.theme", theme); } catch {}
  document.documentElement.dataset.theme = theme === "system" ? matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark" : theme;
}
