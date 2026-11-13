"use strict";
try {
  const requested = new URL(location.href).searchParams.get("theme");
  const saved = requested === "dark" || requested === "light" || requested === "system" ? requested : localStorage.getItem("alethio.theme");
  const theme = saved === "light" || saved === "system" ? saved : "dark";
  document.documentElement.dataset.appearance = theme;
  document.documentElement.dataset.theme = theme === "system" ? matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark" : theme;
} catch {}
