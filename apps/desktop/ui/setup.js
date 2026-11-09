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
  el.replaceChildren(...[build()].flat().filter((kid) => kid !== null && kid !== undefined && kid !== false));
}

let status = null;
let confirming = false;
let confirmingViewOnly = false;
let claimError = "";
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

/** Opens the secret store again and reruns the credential decision; a stale code error goes. */
const retryButton = () => h("button", { "data-testid": "retry-credential", on: { click: () => ((claimError = ""), act("retry_credential")) } }, "Try again");

/** The credential block (docs/M5.1-PLAN.md §4). No variant holds a credential. */
function credentialBlock(s) {
  const c = s.credential;
  const name = s.product.name;
  const store = { keychain: "the Keychain", secret_service: "the Secret Service" };
  const attrs = { "data-testid": "credential", "data-state": c.t };
  switch (c.t) {
    case "checking":
      return h("p", attrs, "Checking this computer's access…");
    case "full":
      return h(
        "div",
        { ...attrs, "data-store": c.store, "data-approvals": c.approvals },
        h("p", {}, `Full control, key in ${store[c.store] ?? c.store}.`),
        h("p", { class: "note" }, c.approvals === "here" ? "Approvals: here and on your phone." : "Approvals: phone only (set on your phone)."),
      );
    case "view": {
      const r = c.reason;
      const where = store[r.store] ?? r.store;
      if (r.t === "store_refused")
        return h(
          "div",
          { ...attrs, "data-reason": r.t, "data-store": r.store },
          h("p", {}, `View only: ${where} did not keep this computer's key (${r.detail}).`),
          h("p", { class: "note" }, `When ${where} can store it, press Try again. Full control then needs a new code from your phone, or Reset pairing: the code this computer used is spent.`),
          retryButton(),
        );
      return h(
        "div",
        { ...attrs, "data-reason": r.t },
        h("p", {}, r.t === "no_secret_store" ? `View only: no secret store found (${r.detail}). Start ${name} in a desktop session with a keyring to get full control.` : "View only on this computer."),
      );
    }
    case "needs_code":
      return h(
        "div",
        attrs,
        h("p", {}, c.reason),
        h(
          "form",
          { class: "row", autocomplete: "off", on: { submit: claimCode } },
          h("input", { "data-testid": "claim-code-input", id: "claim-code", inputmode: "numeric", autocomplete: "off", spellcheck: "false", placeholder: "1234 567890 123456", "aria-label": "Code from your phone" }),
          h("button", { "data-testid": "claim-code-submit", type: "submit" }, "Connect"),
        ),
        claimError ? h("p", { class: "warn", "data-testid": "claim-code-error", role: "alert" }, claimError) : null,
        h("p", { class: "note" }, "No phone?"),
        resetBlock("Reset pairing"),
      );
    case "failed":
      return h("div", attrs, h("p", {}, c.reason), retryButton());
  }
  return h("p", attrs, c.t);
}

/** **View only on this computer**: off needs a paired phone to come back from, so it is disabled without one. */
function viewOnlyBlock(s) {
  const c = s.credential;
  const on = c.t === "view" && c.reason.t === "chosen";
  const noStore = c.t === "view" && c.reason.t !== "chosen";
  const phone = s.phone.t === "paired";
  const toggle = h("input", {
    type: "checkbox",
    "data-testid": "view-only-toggle",
    checked: on,
    disabled: (!phone && !on) || noStore || c.t === "checking",
    on: { change: (e) => (e.target.checked ? ((confirmingViewOnly = true), render()) : act("set_view_only", { on: false })) },
  });
  const out = [h("label", { class: "switch" }, toggle, " View only on this computer")];
  if (!phone && !on) out.push(h("p", { class: "note", "data-testid": "view-only-reason" }, "Pair a phone first: getting full control back needs it."));
  if (confirmingViewOnly)
    out.push(
      h(
        "div",
        { class: "confirm" },
        h("p", {}, "Turning this on removes this computer's full access; getting it back needs your phone."),
        h(
          "div",
          { class: "row" },
          h("button", { "data-testid": "view-only-confirm", on: { click: () => ((confirmingViewOnly = false), act("set_view_only", { on: true })) } }, "Turn on view only"),
          h("button", { "data-testid": "view-only-cancel", on: { click: () => ((confirmingViewOnly = false), render()) } }, "Cancel"),
        ),
      ),
    );
  return out;
}

async function claimCode(e) {
  e.preventDefault();
  const input = $("claim-code");
  const code = input.value.replace(/\s+/g, "").replace(/^(\d{4})-?(\d{12})$/, "$1-$2");
  input.value = "";
  try {
    const r = await invoke("claim_code", { req: { code } });
    claimError = r.t === "claimed" ? "" : r.reason;
  } catch (err) {
    claimError = /\d{4}-\d{12}|digits/.test(String(err)) ? "A code is 16 digits, as your phone shows it." : String(err);
  }
  await poll();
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
      return [h("p", { "data-testid": "phone-paired" }, "Phone paired. Pair another phone from Settings on it."), s.credential.t === "needs_code" ? null : resetBlock("Reset pairing (lost phone)")];
    case "locked":
      return [h("p", { "data-testid": "phone-locked" }, "No phone can pair: the first pairing code was used and no phone is paired now."), s.credential.t === "needs_code" ? null : resetBlock("Reset pairing")];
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
  put($("credential"), JSON.stringify([s.credential, s.phone.t, confirming, claimError]), () => credentialBlock(s));
  put($("view-only"), JSON.stringify([s.credential, s.phone.t, confirmingViewOnly]), () => viewOnlyBlock(s));
  document.title = `${s.product.name} setup`;
  $("title").textContent = `${s.product.name} setup`;
  $("open-main").textContent = `Open ${s.product.name}`;
  put($("phone"), JSON.stringify([s.phone, s.lan.address, confirming, s.credential.t === "needs_code"]), () => phoneBlock(s));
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
