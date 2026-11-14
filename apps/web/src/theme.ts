import { transport } from "./transport.ts";

export type Theme = "dark" | "light" | "system";
const isTheme = (value: unknown): value is Theme => value === "dark" || value === "light" || value === "system";

export function readTheme(): Theme {
  const current = document.documentElement.dataset.appearance;
  if (isTheme(current)) return current;
  try { const value = localStorage.getItem("alethio.theme"); if (isTheme(value)) return value; } catch {}
  return "dark";
}
export function applyTheme(theme: Theme) {
  try { localStorage.setItem("alethio.theme", theme); } catch {}
  document.documentElement.dataset.appearance = theme;
  document.documentElement.dataset.theme = theme === "system" ? matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark" : theme;
  if (transport() === "desktop") history.replaceState(null, "", themePath(location.href, theme));
}

export function themePath(path: string, theme: Theme): string {
  if (transport() !== "desktop") return path;
  const url = new URL(path, location.href);
  url.searchParams.set("theme", theme);
  return `${url.pathname}${url.search}${url.hash}`;
}

function appearanceTheme(value: unknown): Theme {
  if (value && typeof value === "object" && "theme" in value && isTheme(value.theme)) return value.theme;
  throw new Error("Could not read the app's appearance preference.");
}

export async function initializeTheme() {
  let theme = readTheme();
  if (transport() === "desktop") {
    try {
      const response = await fetch("/desktop/appearance");
      if (response.ok) theme = appearanceTheme(await response.json());
    } catch {}
  }
  applyTheme(theme);
}

export async function saveTheme(theme: Theme) {
  if (transport() === "desktop") {
    const response = await fetch("/desktop/appearance", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ theme }) });
    if (!response.ok) throw new Error("Could not save appearance. Try again.");
    theme = appearanceTheme(await response.json());
  }
  applyTheme(theme);
}
