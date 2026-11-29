// The bundled Settings page. Key values go only to set_provider_key and are cleared on save.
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
  for (const kid of kids.flat(Infinity)) if (kid !== null && kid !== undefined && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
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
const nativeViews = ["connections", "computer", "access", "onboarding"];
const viewFromHash = () => nativeViews.includes(location.hash.slice(1)) ? location.hash.slice(1) : "connections";
const ui = { view: viewFromHash(), keyAlternative: false, keyFailed: false, keyEditor: null, keyDeletion: null, loginAction: { kind: "idle" }, finish: { kind: "idle" }, navigation: { kind: "idle" } };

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
    ui.navigation = { kind: "failed", message: `${cmd}: ${e}` };
    renderNavigation();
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
      return [h("button", { "data-testid": "pair-phone", on: { click: () => act("pair_phone") } }, "Pair a phone"), h("p", { class: "note" }, `This opens ${name} to your local network.`)];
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

// Your logins (docs/M5.2-PLAN.md §4). The words come from `login_labels` (login-policy.json); the
// buttons call the shell, which runs the node's `logins` commands. The window never opens an
// address: Manage and Open again name a link and the shell opens it.
const BREAKS = "Agents cannot read your SSH keys, npm token or gh login, so git push over SSH and private package installs fail inside a session.";
let loginLabels = null;
const loginUi = {};
const lui = (p) => (loginUi[p] ??= { consent: false, signingIn: false, confirmOut: null, confirmStop: false, failure: null });

const fill = (text, vars) => text.replace(/\{(\w+)\}/g, (m, k) => vars[k] ?? m);
const list = (xs) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);
const harnessNames = { "claude-code": "Claude Code", codex: "Codex", pi: "Pi", dsh: "DeepSeek Harness", opencode: "OpenCode" };
const errorText = (e) => String(e).replace(/^Error: /, "");

/** The variant a row shows: `data-state` is the node's LoginState, `data-view` is what to say about it. */
function loginViewName(l) {
  if (l.sign_in?.t === "browser" || lui(l.provider).signingIn) return "signing_in";
  if (l.state === "unavailable" && ["locked", "key_gone", "refresh_stopped", "backoff"].includes(l.detail)) return l.detail;
  if (l.state === "signed_out" && l.detail === "revoke_failed") return "revoke_failed";
  return l.state;
}

async function loginAct(cmd, args) {
  if (ui.loginAction.kind === "running") return;
  ui.loginAction = { kind: "running" };
  $("login-error").textContent = "";
  render();
  try {
    await invoke(cmd, args);
  } catch (e) {
    ui.loginAction = { kind: "failed", message: errorText(e) };
    $("login-error").textContent = ui.loginAction.message;
  } finally {
    if (ui.loginAction.kind === "running") ui.loginAction = { kind: "idle" };
    await poll();
  }
}

async function startSignIn(l) {
  const u = lui(l.provider);
  u.failure = null;
  u.signingIn = true;
  $("login-error").textContent = "";
  render();
  try {
    const r = await invoke("chatgpt_sign_in", { req: { consent_background_use: u.consent } });
    if (r.t === "done") u.consent = false;
    else if (r.t === "node_not_running") u.failure = { why: "node_not_running" };
    else u.failure = { why: r.why, revoke_failed: r.revoke_failed ?? false };
  } catch (e) {
    $("login-error").textContent = errorText(e);
  }
  u.signingIn = false;
  await poll();
  render();
}

async function signOut(l, opts) {
  if (ui.loginAction.kind === "running") return;
  ui.loginAction = { kind: "running" };
  const u = lui(l.provider);
  u.confirmOut = null;
  u.failure = null;
  $("login-error").textContent = "";
  render();
  try {
    const r = await invoke("chatgpt_sign_out", { req: opts });
    if (r.kind === "ok") {
      u.failure = r.revoke_failed ? { why: "revoke_failed" } : null;
      if (r.revoke_failed) ui.loginAction = { kind: "failed", message: loginLabels[l.provider].revoke_failed };
    }
    else if (r.why === "locked") u.confirmOut = { forget: opts.forget_registration, locked: true };
    else {
      u.failure = { why: `sign_out_${r.why}` };
      ui.loginAction = { kind: "failed", message: `Could not sign out (${r.why}).` };
      $("login-error").textContent = ui.loginAction.message;
    }
  } catch (e) {
    ui.loginAction = { kind: "failed", message: errorText(e) };
    $("login-error").textContent = ui.loginAction.message;
  } finally {
    if (ui.loginAction.kind === "running") ui.loginAction = { kind: "idle" };
    await poll();
  }
  render();
}

function failureNote(L, f) {
  if (!f) return null;
  const quiet = ["cancelled", "consent_required", "unsandboxed_sessions_live"];
  const words = {
    port_busy: L.port_busy,
    other_account: L.other_account,
    revoke_failed: L.revoke_failed,
    "exchange:invalid_client": L.reregister,
    timeout: "The sign-in timed out. Try again.",
    denied: "The sign-in was not approved. Try again.",
    node_not_running: `${status.product.name} is still starting. Try again in a moment.`,
    unexpected_address: "The sign-in did not start: the address it gave was not one this window opens.",
  };
  const text = quiet.includes(f.why) ? null : (words[f.why] ?? `The sign-in did not finish (${f.why}).`);
  const out = [];
  if (text) out.push(h("p", { class: "warn", role: "alert", "data-testid": "login-openai-failure", "data-why": f.why }, text));
  if (f.revoke_failed && f.why !== "revoke_failed") out.push(h("p", { class: "warn", "data-testid": "login-openai-revoke-failed" }, L.revoke_failed));
  return out;
}

function unsandboxedNotice(l) {
  const u = lui(l.provider);
  const n = l.unsandboxed_live;
  const text =
    n === 1
      ? "1 session on this computer started before any login was on and runs without the sandbox. Finish or stop it, then try again."
      : `${n} sessions on this computer started before any login was on and run without the sandbox. Finish or stop them, then try again.`;
  return [
    h("p", { class: "warn", "data-testid": "login-unsandboxed-live" }, text),
    u.confirmStop
      ? h(
          "div",
          { class: "confirm" },
          h("p", {}, "Stop these sessions? Whatever they are doing ends."),
          h(
            "div",
            { class: "row" },
            h("button", { "data-testid": "login-unsandboxed-stop-confirm", on: { click: () => ((u.confirmStop = false), loginAct("stop_unsandboxed")) } }, "Stop them"),
            h("button", { "data-testid": "login-unsandboxed-stop-cancel", on: { click: () => ((u.confirmStop = false), render()) } }, "Cancel"),
          ),
        )
      : h("button", { "data-testid": "login-unsandboxed-stop", class: "small", on: { click: () => ((u.confirmStop = true), render()) } }, "Stop them"),
  ];
}

function signOutPanel(l, view) {
  const u = lui(l.provider);
  const c = u.confirmOut;
  const locked = view === "locked" || c.locked;
  const text = c.forget
    ? "Sign out and forget this account? The entry you approved for this computer stays in the account's settings, Usage, for you to remove."
    : c.locked
      ? `${status.product.name} still cannot read its key in your login keychain. Unlock the keychain and sign out again, or sign out anyway: the sign-in then stays listed in the account's settings, Usage, until you remove it.`
      : locked
        ? `Unlock your login keychain first, so ${status.product.name} can disconnect this sign-in. If you cannot, sign out anyway: the sign-in then stays listed in the account's settings, Usage, until you remove it.`
        : view === "expired"
          ? "Sign out? That turns the sandbox off on this computer."
          : "Sign out? Sessions on this computer stop using your plan.";
  return h(
    "div",
    { class: "confirm", "data-testid": "login-openai-sign-out-panel" },
    h("p", {}, text),
    h(
      "div",
      { class: "row" },
      h("button", { "data-testid": "login-openai-sign-out-confirm", on: { click: () => signOut(l, { forget_registration: c.forget, without_revoking: false }) } }, c.forget ? "Sign out and forget" : "Sign out"),
      locked ? h("button", { "data-testid": "login-openai-sign-out-anyway", on: { click: () => signOut(l, { forget_registration: c.forget, without_revoking: true }) } }, "Sign out anyway") : null,
      h("button", { "data-testid": "login-openai-sign-out-cancel", on: { click: () => ((u.confirmOut = null), render()) } }, "Cancel"),
    ),
  );
}

// The Claude login (docs/CLAUDE-PLAN-LOGIN.md §7): Claude Code's own sign-in. The window never
// signs in itself: Sign in asks the node to open Terminal on the user's own `claude auth login`,
// Check rereads Claude Code's status, and Sign out runs the user's own `claude auth logout`.
async function claudeSignIn(l) {
  if (ui.loginAction.kind === "running") return;
  const u = lui(l.provider);
  u.failure = null;
  ui.loginAction = { kind: "running" };
  $("login-error").textContent = "";
  render();
  try {
    const r = await invoke("claude_sign_in");
    if (r.t === "done") u.terminal = true;
    else if (r.t === "node_not_running") u.failure = { why: "node_not_running" };
    else u.failure = { why: r.why };
  } catch (e) {
    $("login-error").textContent = errorText(e);
  } finally {
    ui.loginAction = { kind: "idle" };
    await poll();
  }
  render();
}

async function claudeSignOut(l) {
  const u = lui(l.provider);
  u.confirmOut = null;
  u.terminal = false;
  await loginAct("set_login", { req: { provider: l.provider, action: { kind: "sign_out" } } });
  render();
}

function claudeRow(l, L) {
  const u = lui(l.provider);
  const view = l.state === "unavailable" && l.used_by.length === 0 ? "no_claude" : l.state;
  if (view === "signed_in") u.terminal = false;
  const t = (id) => `login-${l.provider}-${id}`;
  const btn = (id, label, fn, cls) => h("button", { "data-testid": t(id), class: cls ?? "small", disabled: ui.loginAction.kind === "running", on: { click: fn } }, label);
  const check = () => btn("check", L.check, () => loginAct("set_login", { req: { provider: l.provider, action: { kind: "check" } } }));
  const signIn = () => btn("sign-in", L.button, () => claudeSignIn(l), "primary");
  const manage = () => btn("manage", L.manage, () => loginAct("open_link", { req: { link: "manage_claude" } }), "link");
  const used = list(l.used_by.map((id) => harnessNames[id] ?? id));
  const chatgptOn = (status?.logins ?? []).some((o) => o.provider === "openai" && o.sign_out_offered);
  const body = [];
  const say = (text, attrs) => body.push(h("p", attrs ?? {}, text));
  if (u.failure) say(u.failure.why === "node_not_running" ? "This computer's node is still starting. Try again in a moment." : `Terminal did not open (${u.failure.why}).`, { class: "warn", role: "alert", "data-testid": t("failure"), "data-why": u.failure.why });
  switch (view) {
    case "signed_in":
      say(fill(L.signed_in, { used_by: used }));
      if (chatgptOn) say(L.excludes_other_login, { class: "warn", "data-testid": t("excluded") });
      body.push(h("div", { class: "actions" }, manage(), check()));
      break;
    case "signed_out":
    case "expired":
    case "not_eligible":
      say(view === "signed_out" ? L.intro : L[view], { "data-testid": t("say") });
      if (u.terminal) say(L.sign_in_note, { class: "note", "data-testid": t("terminal") });
      body.push(h("div", { class: "actions" }, signIn(), check()));
      break;
    case "no_claude":
      say(L.no_claude);
      body.push(h("div", { class: "actions" }, check()));
      break;
    case "unavailable":
      say(L.unavailable);
      body.push(h("div", { class: "actions" }, check()));
      break;
    case "no_sandbox":
      say("Not available on Linux yet.");
      break;
    default:
      say(L.unavailable);
  }
  if (view !== "no_sandbox" && l.sign_out_offered) {
    if (u.confirmOut) {
      body.push(
        h(
          "div",
          { class: "confirm", "data-testid": t("sign-out-panel") },
          h("p", {}, L.sign_out_note),
          h("div", { class: "row" }, h("button", { "data-testid": t("sign-out-confirm"), on: { click: () => claudeSignOut(l) } }, L.sign_out), h("button", { "data-testid": t("sign-out-cancel"), on: { click: () => ((u.confirmOut = null), render()) } }, "Cancel")),
        ),
      );
    } else body.push(h("div", { class: "actions" }, btn("sign-out", "Sign out", () => ((u.confirmOut = { forget: false }), render()))));
  }
  return h("div", { class: "login", "data-testid": `login-${l.provider}`, "data-state": l.state, "data-view": view }, h("h3", {}, h("span", { class: "dot" }), L.title), body);
}

function loginRow(l) {
  const L = loginLabels?.[l.provider];
  if (!L) return null;
  if (l.provider === "anthropic") return claudeRow(l, L);
  const u = lui(l.provider);
  const view = loginViewName(l);
  const t = (id) => `login-${l.provider}-${id}`;
  const btn = (id, label, fn, cls) => h("button", { "data-testid": t(id), class: cls ?? "small", disabled: ui.loginAction.kind === "running", on: { click: fn } }, label);
  const manage = () => btn("manage", L.manage, () => loginAct("open_link", { req: { link: "manage" } }), "link");
  const check = () => btn("check", "Check", () => loginAct("logins_check"));
  const used = list(l.used_by.map((id) => harnessNames[id] ?? id));
  const signInForm = () => {
    const button = h("button", { "data-testid": t("sign-in"), class: "primary", disabled: !u.consent || l.unsandboxed_live > 0 || ui.loginAction.kind === "running", on: { click: () => startSignIn(l) } }, L.button);
    const box = h("input", { type: "checkbox", "data-testid": t("consent"), checked: u.consent, disabled: ui.loginAction.kind === "running" });
    box.addEventListener("change", () => {
      u.consent = box.checked;
      button.disabled = !u.consent || l.unsandboxed_live > 0;
    });
    return [l.unsandboxed_live > 0 ? unsandboxedNotice(l) : null, h("label", { class: "switch" }, box, L.consent), button];
  };
  const body = [];
  const say = (text, attrs) => body.push(h("p", attrs ?? {}, text));
  switch (view) {
    case "signing_in":
      say("Finish signing in in your browser.", { "data-testid": t("waiting") });
      body.push(h("div", { class: "actions" }, btn("reopen", "Open again", () => loginAct("open_link", { req: { link: "sign_in" } })), btn("cancel", "Cancel", () => loginAct("chatgpt_cancel"))));
      say("New sessions on this computer already run in the sandbox.", { class: "note" });
      break;
    case "signed_out":
    case "revoke_failed":
      if (view === "revoke_failed") say(L.revoke_failed, { class: "warn", "data-testid": t("revoke-failed") });
      body.push(failureNote(L, u.failure));
      say(fill(L.intro, { used_by: used }));
      say(fill(L.sandbox_note, { breaks: BREAKS }), { class: "note", "data-testid": t("sandbox-note") });
      body.push(signInForm());
      if (u.failure?.why === "other_account") body.push(btn("forget", "Sign out and forget this account", () => ((u.confirmOut = { forget: true }), render())));
      break;
    case "signed_in":
      say(fill(L.signed_in, { used_by: used }));
      body.push(h("div", { class: "actions" }, manage()));
      break;
    case "expired":
      say(L.expired);
      body.push(failureNote(L, u.failure));
      body.push(signInForm());
      break;
    case "not_eligible":
      say(L.not_eligible);
      body.push(h("div", { class: "actions" }, manage()));
      break;
    case "unavailable":
      say(L.unavailable);
      body.push(h("div", { class: "actions" }, manage(), check()));
      break;
    case "locked":
    case "key_gone":
    case "refresh_stopped":
    case "backoff":
      say(L[view], { "data-testid": t("detail") });
      body.push(h("div", { class: "actions" }, check()));
      break;
    case "sandbox_failed":
      say("The sandbox check failed on this computer, so logins are off and every session here is refused until a Check passes or you sign out.");
      body.push(h("div", { class: "actions" }, check()));
      break;
    case "no_sandbox":
      say("Not available on Linux yet.");
      break;
    default:
      say(view);
  }
  if (view !== "signing_in" && view !== "no_sandbox" && l.sign_out_offered) {
    if (!u.confirmOut) body.push(h("div", { class: "actions" }, btn("sign-out", "Sign out", () => ((u.confirmOut = { forget: false }), render()))));
  }
  if (u.confirmOut && view !== "signing_in") body.push(signOutPanel(l, view));
  const title = l.provider === "openai" && view === "signed_in" ? "ChatGPT subscription" : L.title;
  return h("div", { class: "login", "data-testid": `login-${l.provider}`, "data-state": l.state, "data-view": view }, h("h3", {}, h("span", { class: "dot" }), title), body);
}

function loginsKey(logins) {
  const rows = Object.fromEntries(Object.entries(loginUi).map(([p, u]) => [p, { ...u, consent: undefined }]));
  // The sign-in address is the shell's; the window needs only to know that one is waiting.
  return JSON.stringify([logins.map((l) => ({ ...l, sign_in: l.sign_in?.t })), rows, loginLabels !== null, ui.loginAction.kind]);
}

function loginsBlock(s) {
  const logins = s.logins ?? [];
  $("logins-section").hidden = logins.length === 0 || loginLabels === null;
  put($("logins"), loginsKey(logins), () => logins.map(loginRow));
}

const signInActive = () => Object.values(loginUi).some((u) => u.signingIn || u.confirmOut || u.confirmStop) || (status?.logins ?? []).some((l) => l.sign_in?.t === "browser");
const formActive = () => busy || ui.loginAction.kind !== "idle" || signInActive() || Object.values(loginUi).some((u) => u.consent) || ui.keyEditor !== null || ui.keyDeletion !== null || confirming || confirmingViewOnly;

function move(id, target) {
  const el = $(id);
  if (el.parentElement !== $(target)) $(target).append(el);
}

function renderLayout() {
  const onboarding = ui.view === "onboarding";
  const viewOnly = status?.credential.t === "view" && status.credential.reason.t === "chosen";
  put($("guide-title"), String(viewOnly), () => viewOnly ? "View your tasks." : ["Connect a model.", h("br"), "Start your first task."]);
  $("guide-intro").textContent = viewOnly ? "This computer has view-only access. Your task list opens here; you can change access later in Settings." : "Choose one way to use models on this computer. Add other providers and pair a phone later in Settings.";
  document.querySelector("[data-testid=setup]").dataset.view = ui.view;
  $("settings-navigation").hidden = onboarding;
  $("settings-header").hidden = onboarding;
  $("guide-heading").hidden = !onboarding;
  $("guide-footer").hidden = !onboarding;
  for (const page of document.querySelectorAll("[data-page]")) page.hidden = page.dataset.page !== ui.view;
  for (const button of document.querySelectorAll("[data-view]")) {
    if (button.tagName !== "BUTTON") continue;
    if (button.dataset.view === ui.view) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }
  move("logins-section", onboarding ? "guide-models" : "connections-sections");
  move("keys-section", onboarding ? "guide-models" : "connections-sections");
  move("credential-section", onboarding ? "guide-access" : "access-sections");
  $("credential-section").hidden = onboarding && (!status || status.credential.t === "full");
  const offersSubscription = (status?.logins ?? []).some((l) => l.state !== "no_sandbox");
  $("keys-section").hidden = onboarding && (!status || (offersSubscription && !ui.keyAlternative && !$("key").value));
  $("guide-use-key").hidden = ui.keyAlternative || !offersSubscription;
  $("h-key").textContent = onboarding ? "Use an API key" : "API providers";
  const headings = { connections: "Connections", computer: "This computer", access: "Phone & access", onboarding: "Welcome" };
  $("title").textContent = headings[ui.view];
  const section = onboarding ? "Welcome" : "Settings";
  document.title = status ? `${status.product.name} · ${section}` : section;
  if (!status) $("onboarding-state").textContent = "Checking connections on this computer…";
}

async function finishOnboarding() {
  if (ui.view !== "onboarding" || !status?.onboarding?.ready || ui.finish.kind !== "idle" || ui.keyFailed || formActive()) return;
  ui.finish = { kind: "opening" };
  renderOnboarding();
  try {
    await invoke("finish_onboarding");
  } catch (error) {
    ui.finish = { kind: "failed", message: errorText(error) };
    renderOnboarding();
  }
}

function renderOnboarding() {
  const ready = status?.onboarding?.ready === true;
  $("onboarding-state").textContent = ui.finish.kind === "failed" ? ui.finish.message : ui.finish.kind === "opening" ? "Ready. Opening your tasks…" : ready ? "Your connection is ready. Finish or clear the form to open tasks." : "Waiting for a model connection and this computer to be ready.";
  const failedAction = ui.keyFailed || ui.loginAction.kind === "failed";
  $("onboarding-retry").hidden = ui.finish.kind !== "failed" && !(ready && failedAction);
  $("onboarding-retry").disabled = busy || ui.loginAction.kind === "running" || signInActive();
  $("onboarding-retry").textContent = failedAction ? "Use connected model and open tasks" : "Try opening tasks again";
}

function renderNavigation() {
  put($("navigation-message"), JSON.stringify(ui.navigation), () => {
    const target = ui.navigation;
    if (target.kind === "idle") return [];
    if (target.kind === "failed") return h("p", { class: "warn", role: "alert" }, target.message);
    return h("div", { class: "confirm" }, h("p", {}, "Discard the unsaved API key and leave Settings?"), h("div", { class: "row" },
      h("button", { "data-testid": "settings-discard-key", on: { click: () => { $("key").value = ""; void navigate(target.cmd, target.args); } } }, "Discard key and leave"),
      h("button", { "data-testid": "settings-keep-editing", on: { click: () => { ui.navigation = { kind: "idle" }; renderNavigation(); $("key").focus(); } } }, "Keep editing")));
  });
}

const providerName = (provider) => ({ deepseek: "DeepSeek", openrouter: "OpenRouter" })[provider] ?? provider;
const keyHealth = {
  unchecked: ["Key saved", "The key has not been checked by an API request yet."],
  ready: ["Key active", "This key has been used successfully."],
  authentication: ["Key needs attention", "The provider rejected authentication. Update the key to try again."],
  billing: ["Billing needs attention", "The provider reported a billing or credit problem. Check your provider account."],
  rate_limited: ["Rate limited", "The provider asked to slow down. Try again later or check your provider limits."],
  unavailable: ["Provider unavailable", "The last API request could not reach a working provider. Try again later."],
};

function editKey(provider) {
  if (busy) return;
  if (ui.keyEditor !== provider && $("key").value) {
    $("key-result").textContent = "Save or cancel the current key update before choosing another provider.";
    $("key").focus();
    return;
  }
  ui.keyEditor = provider;
  ui.keyDeletion = null;
  $("provider").value = provider;
  $("key-editor-label").textContent = `New ${providerName(provider)} API key`;
  $("key-form").hidden = false;
  $("key-result").textContent = "";
  renderKeys();
  $("key").focus();
}

function renderKeys() {
  if (!status) return;
  put($("keys"), JSON.stringify([status.keys, ui.keyDeletion, busy]), () => status.keys.map((key) => {
    const name = providerName(key.provider);
    const health = key.set ? keyHealth[key.health ?? "unchecked"] ?? keyHealth.unchecked : ["No key saved", "Add a key to use this provider's API models."];
    const problem = key.set && !["unchecked", "ready"].includes(key.health ?? "unchecked");
    return h("article", { class: "provider-card", "data-provider": key.provider, "data-testid": "provider-card" },
      h("div", { class: "provider-card-heading" }, h("h3", {}, name), h("span", { class: `provider-status${problem ? " warn" : ""}`, "data-testid": key.set ? "key-saved" : "key-missing", role: problem ? "status" : undefined }, health[0])),
      h("p", { class: "note" }, health[1]),
      ui.keyDeletion === key.provider
        ? h("div", { class: "confirm", role: "group", "aria-label": `Delete ${name} key` },
          h("p", {}, `Delete the saved ${name} key? Future API requests to this provider will be unavailable. Requests already sent may finish.`),
          h("div", { class: "row" }, h("button", { disabled: busy, class: "danger", "data-testid": "key-delete-confirm", on: { click: () => void deleteKey(key.provider) } }, "Delete key"),
            h("button", { disabled: busy, on: { click: () => { ui.keyDeletion = null; renderKeys(); } } }, "Cancel")))
        : h("div", { class: "row" }, h("button", { disabled: busy, "data-testid": "key-edit", on: { click: () => editKey(key.provider) } }, key.set ? "Update key" : "Add key"),
          key.set && h("button", { disabled: busy, "data-testid": "key-delete", on: { click: () => { ui.keyDeletion = key.provider; renderKeys(); } } }, "Delete key")));
  }));
}

async function deleteKey(provider) {
  if (busy) return;
  busy = true;
  renderKeys();
  try {
    const reply = await invoke("delete_provider_key", { req: { provider } });
    $("key-result").textContent = reply.t === "deleted" ? `${providerName(provider)} key deleted.` : reply.reason;
    if (reply.t === "deleted") {
      ui.keyDeletion = null;
      if (ui.keyEditor === provider) cancelKey();
    }
  } catch {
    $("key-result").textContent = "Could not confirm deletion. Check the key status before trying again.";
  } finally {
    busy = false;
    await poll();
  }
}

function cancelKey() {
  $("key").value = "";
  ui.keyEditor = null;
  $("key-form").hidden = true;
}

async function navigate(cmd, args) {
  if (busy || ui.loginAction.kind === "running" || signInActive()) {
    ui.navigation = { kind: "failed", message: "Finish or cancel the current action before leaving Settings." };
  } else if ($("key").value) {
    ui.navigation = { kind: "confirm", cmd, args };
  } else {
    ui.navigation = { kind: "idle" };
    try { await invoke(cmd, args); }
    catch (error) { ui.navigation = { kind: "failed", message: errorText(error) }; }
  }
  renderNavigation();
}

function render() {
  const s = status;
  if (!s) return;
  put($("credential"), JSON.stringify([s.credential, s.phone.t, confirming, claimError]), () => credentialBlock(s));
  put($("view-only"), JSON.stringify([s.credential, s.phone.t, confirmingViewOnly]), () => viewOnlyBlock(s));
  for (const el of document.querySelectorAll("[data-product]")) el.textContent = s.product.name;
  $("header-status").textContent = s.onboarding?.ready ? "Ready to work" : s.node.state === "connected" ? "This computer is connected" : "Connecting this computer…";
  $("computer-status").textContent = s.node.state === "connected" ? "This computer · connected" : "This computer · connecting";
  put($("phone"), JSON.stringify([s.phone, s.lan.address, confirming, s.credential.t === "needs_code"]), () => phoneBlock(s));
  $("lan").checked = s.lan.enabled;
  renderKeys();
  $("key-where").textContent = `Keys are stored in ${s.data_dir}, which any program you run as this user, agents included, can read.`;
  loginsBlock(s);
  $("login-action-status").textContent = ui.loginAction.kind === "running" ? "Updating connection…" : "";
  put($("claude"), JSON.stringify(s.claude), () => claudeBlock(s));
  put($("stack"), JSON.stringify([s.sidecars, s.node]), () => stackBlock(s));
  put($("harnesses"), JSON.stringify(s.harnesses), () => harnessChips(s));
  renderLayout();
  renderOnboarding();
  renderNavigation();
  void finishOnboarding();
}

async function poll() {
  try {
    status = await invoke("desktop_status");
    AppAppearance.receiveNative(status.appearance);
    renderAppearanceStatus();
    render();
  } catch (e) {
    AppAppearance.receiveNative(null);
    $("key-result").textContent = `${e}`;
  }
}

$("key-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $("key");
  if (busy) return;
  busy = true;
  ui.keyFailed = false;
  $("key-save").disabled = true;
  const req = { provider: $("provider").value, key: input.value };
  input.value = "";
  try {
    const r = await invoke("set_provider_key", { req });
    ui.keyFailed = r.t !== "saved";
    $("key-result").textContent = r.t === "saved" ? `Key saved for ${r.provider}.` : r.reason;
    if (r.t === "saved") cancelKey();
  } catch (err) {
    ui.keyFailed = true;
    $("key-result").textContent = `${err}`;
  }
  busy = false;
  $("key-save").disabled = false;
  await poll();
});
$("key-cancel").addEventListener("click", cancelKey);
$("lan").addEventListener("change", (e) => act("set_lan", { on: e.target.checked }));
$("open-main").addEventListener("click", () => void navigate("open_main"));
for (const button of document.querySelectorAll("button[data-view]")) button.addEventListener("click", () => { location.hash = button.dataset.view; });
for (const button of document.querySelectorAll("button[data-app-section]")) button.addEventListener("click", () => void navigate("open_app_settings", { section: button.dataset.appSection }));
addEventListener("hashchange", () => { ui.view = viewFromHash(); ui.navigation = { kind: "idle" }; $("settings-scroll").scrollTop = 0; renderLayout(); render(); });
$("guide-use-key").addEventListener("click", () => { ui.keyAlternative = true; renderLayout(); const key = status?.keys.find((item) => !item.set) ?? status?.keys[0]; if (key) editKey(key.provider); });
$("onboarding-retry").addEventListener("click", () => {
  if (busy || ui.loginAction.kind === "running" || signInActive()) return;
  ui.finish = { kind: "idle" }; ui.keyFailed = false; ui.loginAction = { kind: "idle" }; $("login-error").textContent = ""; void finishOnboarding();
});

renderLayout();
invoke("login_labels").then(
  (l) => {
    loginLabels = l;
    render();
  },
  (e) => ($("login-error").textContent = `login_labels: ${e}`),
);

setInterval(() => document.visibilityState === "visible" && poll(), 1000);
poll();

function renderAppearanceStatus() {
  const message = AppAppearance.issue();
  $("appearance-status").textContent = message ?? "";
  $("appearance-status").hidden = !message;
}
AppAppearance.ready.then(renderAppearanceStatus);
