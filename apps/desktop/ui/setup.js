// The setup window: polls desktop_status once a second while visible and renders it. The key
// field's value goes to set_provider_key and nowhere else; it is cleared after each save.
"use strict";

const invoke = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args);
const $ = (id) => document.getElementById(id);

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "on") for (const [ev, f] of Object.entries(v)) el.addEventListener(ev, f);
    else if (k === "class") el.className = v;
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
  return el;
}

/** Replaces `el`'s content only when `key` changed, so focus and in-page steps survive the poll. */
function put(el, key, build) {
  if (el.dataset.key === key) return;
  el.dataset.key = key;
  el.replaceChildren(...[build()].flat());
}

let status = null;
let confirming = false;
let busy = false;

/** `1234-567890123456` grouped 4-6-6. */
const grouped = (code) => code.replace("-", "").replace(/^(\d{4})(\d{6})(\d{6})$/, "$1 $2 $3");

/** M5 §1.4: a broken harness with probe.attempt 0 is starting, with next_at set retrying. */
function harnessView(x) {
  if (x.state === "ready") return "ready";
  if (x.state === "not_installed") return "not_installed";
  if (x.probe?.attempt === 0) return "starting";
  if (x.probe?.next_at) return "retrying";
  return "broken";
}

async function act(cmd, args) {
  if (busy) return;
  busy = true;
  try {
    await invoke(cmd, args);
  } catch (e) {
    $("key-result").textContent = `${cmd}: ${e}`;
  } finally {
    busy = false;
    await poll();
  }
}

function resetBlock(label) {
  if (!confirming) return h("button", { "data-testid": "reset-pairing", class: "small", on: { click: () => ((confirming = true), render()) } }, label);
  return h(
    "div",
    { class: "confirm", "data-testid": "reset-confirmation" },
    h("p", {}, "Revoke every phone and the desktop view, keep sessions?"),
    h(
      "div",
      { class: "row" },
      h("button", { "data-testid": "reset-confirm", on: { click: () => ((confirming = false), act("reset_pairing")) } }, "Revoke and make a new code"),
      h("button", { "data-testid": "reset-cancel", on: { click: () => ((confirming = false), render()) } }, "Cancel"),
    ),
  );
}

function phoneBlock(s) {
  const name = s.product.name;
  const p = s.phone;
  const newCode = () => h("button", { "data-testid": "new-code", on: { click: () => act("pair_phone") } }, "New code");
  switch (p.t) {
    case "not_started":
      return [h("button", { "data-testid": "pair-phone", class: "primary", on: { click: () => act("pair_phone") } }, "Pair a phone"), h("p", { class: "note" }, `This opens ${name} to your local network.`)];
    case "pairing": {
      const addressForm = s.lan.address ? `http://${s.lan.address}:${new URL(p.url).port}/#pair=${p.code}` : null;
      const qr = h("div", { class: "qr", "data-testid": "phone-qr" });
      qr.innerHTML = p.qr_svg;
      return [
        h("p", {}, "On your phone, scan the code or open the address, then enter the pairing code."),
        qr,
        h("p", { class: "code", "data-testid": "phone-code" }, grouped(p.code)),
        h("p", { class: "mono", "data-testid": "phone-url" }, p.url, addressForm && addressForm !== p.url ? h("br") : null, addressForm && addressForm !== p.url ? addressForm : null),
        h("p", { class: "note" }, `Expires ${p.expires_at ? new Date(p.expires_at).toLocaleTimeString() : "in about an hour"}.`),
        h("p", { class: "warn" }, "The phone talks plain HTTP on your network: anyone on it can read the traffic. Pair on a network you trust."),
        newCode(),
      ];
    }
    case "no_network":
      return h("p", { "data-testid": "phone-no-network" }, p.reason);
    case "expired":
      return [h("p", { "data-testid": "phone-expired" }, "Code expired."), newCode()];
    case "paired":
      return [h("p", { "data-testid": "phone-paired" }, "Phone paired. Pair another phone from Settings on it."), resetBlock("Reset pairing (lost phone)")];
    case "locked":
      return [h("p", { "data-testid": "phone-locked" }, "No phone can pair: the first pairing code was used and no phone is paired now."), resetBlock("Reset pairing")];
  }
  return h("p", {}, p.t);
}

function claudeBlock(s) {
  const c = s.claude;
  const name = s.product.name;
  if (c.t === "found") {
    const sdk = { fetching: "Fetching the Claude Agent SDK from npm", ready: "Claude Agent SDK ready", failed: `Claude Agent SDK failed: ${c.sdk.reason}` }[c.sdk.t];
    return [h("p", { "data-testid": "claude-found", "data-path": c.path }, `Claude Code ${c.version} at `, h("code", {}, c.path)), h("p", { class: "note", "data-testid": "claude-sdk", "data-state": c.sdk.t }, sdk)];
  }
  if (c.t === "unsupported") return h("p", { "data-testid": "claude-unsupported" }, `Claude Code ${c.version} is not supported by this build; it needs ${c.floor} or later, before ${c.ceiling}.`);
  return [
    h("p", { "data-testid": "claude-missing" }, "Claude Code is not installed. Install it with ", h("code", {}, c.install), `, then restart ${name}.`),
    h("p", { class: "note" }, `Looked in: ${c.searched.join(", ")}`),
  ];
}

function stackBlock(s) {
  const rows = s.sidecars.map((v) =>
    h("div", { "data-testid": "sidecar", "data-name": v.name, "data-state": v.state.t, "data-restarts": v.restarts }, h("span", { class: "dot" }), `${v.name}: ${v.state.t.replace("_", " ")}`, v.restarts ? ` (restarted ${v.restarts}×)` : "", v.state.t === "failed" ? ` ${v.state.reason}` : ""),
  );
  rows.push(h("div", { "data-testid": "node-link", "data-state": s.node.state }, h("span", { class: "dot" }), `control plane link: ${s.node.state}`));
  return rows;
}

function harnessChips(s) {
  return s.harnesses.map((x) => {
    const view = harnessView(x);
    const detail = x.detail ?? x.probe?.last_error ?? "";
    const label = { ready: "ready", starting: "starting", retrying: "retrying", broken: "broken", not_installed: "not installed" }[view];
    return h(
      "button",
      { class: "chip", "data-testid": "harness", "data-id": x.id, "data-view": view, title: detail, on: { click: (e) => e.currentTarget.nextElementSibling?.classList.contains("detail") ? e.currentTarget.nextElementSibling.remove() : detail && e.currentTarget.after(h("div", { class: "detail" }, detail)) } },
      `${x.id}: ${label}`,
    );
  });
}

function render() {
  const s = status;
  if (!s) return;
  document.title = `${s.product.name} setup`;
  $("title").textContent = `${s.product.name} setup`;
  $("open-main").textContent = `Open ${s.product.name}`;
  put($("phone"), JSON.stringify([s.phone, s.lan.address, confirming]), () => phoneBlock(s));
  $("lan").checked = s.lan.enabled;
  put($("provider"), JSON.stringify(s.keys.map((k) => k.provider)), () => s.keys.map((k) => h("option", { value: k.provider }, k.provider)));
  put($("keys"), JSON.stringify(s.keys), () => s.keys.filter((k) => k.set).map((k) => h("p", { "data-testid": "key-saved", "data-provider": k.provider }, `Key saved for ${k.provider}`)));
  $("key-where").textContent = `Keys are stored in ${s.data_dir}, which any program you run as this user, agents included, can read.`;
  put($("claude"), JSON.stringify(s.claude), () => claudeBlock(s));
  put($("stack"), JSON.stringify([s.sidecars, s.node]), () => stackBlock(s));
  put($("harnesses"), JSON.stringify(s.harnesses), () => harnessChips(s));
}

async function poll() {
  try {
    status = await invoke("desktop_status");
    render();
  } catch (e) {
    $("key-result").textContent = `${e}`;
  }
}

$("key-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $("key");
  const req = { provider: $("provider").value, key: input.value };
  input.value = "";
  try {
    const r = await invoke("set_provider_key", { req });
    $("key-result").textContent = r.t === "saved" ? `Key saved for ${r.provider}.` : r.reason;
  } catch (err) {
    $("key-result").textContent = `${err}`;
  }
  await poll();
});
$("lan").addEventListener("change", (e) => act("set_lan", { on: e.target.checked }));
$("open-main").addEventListener("click", () => act("open_main"));

setInterval(() => document.visibilityState === "visible" && poll(), 1000);
poll();
