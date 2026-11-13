"use strict";
{
  const preference = new URL(location.href).searchParams.get("theme");
  const theme = preference === "light" || preference === "system" ? preference : "dark";
  document.documentElement.dataset.appearance = theme;
  document.documentElement.dataset.theme = theme === "system" ? matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark" : theme;
}
