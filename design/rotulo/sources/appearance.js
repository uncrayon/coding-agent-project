// @ts-check
"use strict";

var AlethioAppearance = (() => {
  /** @satisfies {Record<string, {label: string, theme: "light" | "dark" | "system", preset: boolean}>} */
  const styles = {
    original: { label: "Original", theme: "light", preset: true },
    quiet: { label: "Quiet", theme: "light", preset: true },
    "low-light": { label: "Low-light", theme: "dark", preset: true },
    dark: { label: "Classic dark", theme: "dark", preset: false },
    light: { label: "Classic light", theme: "light", preset: false },
    system: { label: "Classic follow system", theme: "system", preset: false },
  };
  const textSizes = { normal: "100%", large: "115%", larger: "130%", largest: "200%" };
  const spacings = { comfortable: "Comfortable", compact: "Compact" };
  /** @typedef {Readonly<{style: keyof typeof styles, textSize: keyof typeof textSizes, spacing: keyof typeof spacings}>} Appearance */
  /** @typedef {{kind: "style", style: Appearance["style"]} | {kind: "textSize", textSize: Appearance["textSize"]} | {kind: "spacing", spacing: Appearance["spacing"]} | {kind: "reset"}} Change */
  /** @typedef {{kind: "saved" | "temporary", value: Appearance}} Receipt */
  /** @type {Appearance} */
  const defaults = Object.freeze({ style: "original", textSize: "normal", spacing: "comfortable" });
  const root = document.documentElement;
  const media = matchMedia("(prefers-color-scheme: light)");
  const bundled = location.protocol === "tauri:" || location.hostname === "tauri.localhost" || document.currentScript?.getAttribute("src") === "appearance.js";
  const native = bundled || location.protocol === "cp:";
  const storageKey = "alethio.appearance";
  /** @type {string | null} */
  let issue = null;
  /** @type {Set<(message: string | null) => void>} */
  const issueListeners = new Set();
  function publishIssue() { for (const listener of issueListeners) listener(issue); }
  /** @param {(message: string | null) => void} listener */
  function subscribeIssue(listener) {
    issueListeners.add(listener);
    return () => { issueListeners.delete(listener); };
  }

  /** @param {unknown} value @returns {value is Appearance["style"]} */
  function isStyle(value) { return typeof value === "string" && Object.hasOwn(styles, value); }
  /** @param {unknown} value @returns {value is Appearance["textSize"]} */
  function isTextSize(value) { return typeof value === "string" && Object.hasOwn(textSizes, value); }
  /** @param {unknown} value @returns {value is Appearance["spacing"]} */
  function isSpacing(value) { return typeof value === "string" && Object.hasOwn(spacings, value); }
  /** @param {unknown} value @returns {Appearance} */
  function parse(value) {
    if (value && typeof value === "object" && Object.keys(value).length === 3 && "style" in value && "textSize" in value && "spacing" in value && isStyle(value.style) && isTextSize(value.textSize) && isSpacing(value.spacing)) {
      return Object.freeze({ style: value.style, textSize: value.textSize, spacing: value.spacing });
    }
    throw new Error("Could not read the app's appearance preference.");
  }
  /** @param {unknown} theme @returns {Appearance} */
  function classic(theme) {
    return Object.freeze({ ...defaults, style: theme === "light" || theme === "system" ? theme : "dark" });
  }
  /** @returns {Appearance} */
  function initial() {
    if (native) return classic(new URL(location.href).searchParams.get("theme"));
    try {
      const saved = localStorage.getItem(storageKey);
      if (saved !== null) return parse(JSON.parse(saved));
      const old = localStorage.getItem("alethio.theme");
      if (old === "dark" || old === "light" || old === "system") return classic(old);
      if (old !== null) throw new Error("Unknown legacy appearance");
    } catch { issue = "Saved appearance could not be loaded at startup. You can choose an appearance in Settings."; }
    return defaults;
  }
  let current = initial();
  let canonical = !native;
  /** @param {string} path */
  function path(path) {
    if (!native) return path;
    const url = new URL(path, location.href);
    url.searchParams.set("theme", styles[current.style].theme);
    return `${url.pathname}${url.search}${url.hash}`;
  }
  function apply() {
    const style = styles[current.style];
    root.dataset.appearance = current.style;
    root.dataset.theme = style.theme === "system" ? media.matches ? "light" : "dark" : style.theme;
    if (style.preset) root.dataset.preset = current.style;
    else delete root.dataset.preset;
    root.dataset.textSize = current.textSize;
    root.dataset.spacing = current.spacing;
  }
  apply();
  media.addEventListener("change", () => { if (current.style === "system") apply(); });

  /** @type {(value: Appearance) => void} */
  let resolveReady = () => {};
  const ready = new Promise(/** @param {(value: Appearance) => void} resolve */ (resolve) => { resolveReady = resolve; });
  let pending = native;
  let changed = false;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  /** @param {unknown} value */
  function receiveNative(value) {
    if (!pending && (!bundled || !issue || changed)) return;
    try { current = parse(value); canonical = true; apply(); issue = null; }
    catch { issue = "Saved appearance could not be loaded. Showing the basic theme for this visit."; }
    pending = false;
    clearTimeout(timer);
    delete root.dataset.appearancePending;
    resolveReady(current);
    publishIssue();
  }
  if (native) {
    root.dataset.appearancePending = "";
    timer = setTimeout(() => receiveNative(null), 2000);
    if (!bundled) {
      fetch("/desktop/appearance").then(async (response) => {
        if (!response.ok) throw new Error("Appearance unavailable");
        receiveNative(await response.json());
      }).catch(() => receiveNative(null));
    }
  } else resolveReady(current);

  async function readNative() {
    const abort = new AbortController();
    const timeout = setTimeout(() => abort.abort(), 2000);
    try {
      const response = await fetch("/desktop/appearance", { signal: abort.signal });
      if (!response.ok) throw new Error("Appearance unavailable");
      return parse(await response.json());
    } finally { clearTimeout(timeout); }
  }

  /** @param {Change} change @returns {Promise<Receipt>} */
  async function persist(change) {
    await ready;
    if (native && !canonical && change.kind !== "reset") {
      try { current = await readNative(); }
      catch { throw new Error("Could not load saved appearance. Try again, or reset appearance."); }
      canonical = true;
      issue = null;
      apply();
      publishIssue();
    }
    /** @type {Appearance} */
    let next;
    switch (change.kind) {
      case "style": next = { ...current, style: change.style }; break;
      case "textSize": next = { ...current, textSize: change.textSize }; break;
      case "spacing": next = { ...current, spacing: change.spacing }; break;
      case "reset": next = defaults; break;
      default: {
        /** @type {never} */
        const unreachable = change;
        throw new Error(`Unknown appearance change: ${unreachable}`);
      }
    }
    /** @type {Receipt["kind"]} */
    let kind = "saved";
    if (native) {
      try {
        const response = await fetch("/desktop/appearance", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(next) });
        if (!response.ok) throw new Error("Could not save appearance. Try again.");
        try { next = parse(await response.json()); }
        catch { throw new Error("Could not confirm the saved appearance. Try again."); }
      } catch (error) { canonical = false; throw error; }
    } else {
      try { localStorage.setItem(storageKey, JSON.stringify(next)); }
      catch { kind = "temporary"; }
      if (kind === "saved") { try { localStorage.removeItem("alethio.theme"); } catch {} }
    }
    canonical = true;
    current = Object.freeze(next);
    issue = null;
    apply();
    publishIssue();
    if (native) history.replaceState(null, "", path(location.href));
    return { kind, value: current };
  }
  let queue = Promise.resolve();
  /** @param {Change} change @returns {Promise<Receipt>} */
  function change(change) {
    changed = true;
    const result = queue.then(() => persist(change));
    queue = result.then(() => {}, () => {});
    return result;
  }
  return { styles, textSizes, spacings, ready, current: () => current, issue: () => issue, subscribeIssue, change, path, receiveNative, isStyle, isTextSize, isSpacing };
})();
