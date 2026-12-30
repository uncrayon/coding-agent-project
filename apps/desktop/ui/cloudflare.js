// Settings › Connections › Cloud compute (docs/CLOUDFLARE-COMPUTE.md). Optional: off, the card
// only offers Connect. Every action is the shell's `cloudflare` command; a pasted token goes only
// to it and the field is cleared at once. Loaded after setup.js, whose h, put, $ and invoke it uses.
"use strict";

const cf = { status: null, busy: null, error: "", notice: "", confirm: null, providers: {}, unavailable: false };
const CF_POLL_MS = 5000;
const cfProviders = { deepseek: "DeepSeek", openrouter: "OpenRouter" };
const cfOffReasons = { idle: "turned off after being idle", monthly_budget: "turned off: this month's hours are used", over_limit: "turned off: over the machine count", start_failed: "could not start; see the Worker in your dashboard", removed: "removed from your machines; run Remove and set up again to use it" };
const cfRefusals = {
  invalid_token: "Cloudflare did not accept this token.",
  wrong_account: "This token is not for that account ID.",
  bad_account_id: "An account ID is 32 letters and digits (Cloudflare dashboard › Account home › Account ID).",
};

async function cfCall(req, label) {
  if (cf.busy) return null;
  cf.busy = label;
  cf.error = "";
  cfRender();
  try {
    return await invoke("cloudflare", { req });
  } catch (e) {
    cf.error = String(e).replace(/^Error: /, "");
    return null;
  } finally {
    cf.busy = null;
    await cfPoll();
  }
}

async function cfPoll() {
  // Nothing is asked of the node before the window has the computer's own status.
  if (!status) return;
  try {
    const s = await invoke("cloudflare", { req: { action: "status" } });
    cf.status = s;
    cf.unavailable = s === null;
  } catch {
    cf.unavailable = true;
  }
  cfRender();
}

function cfRefusalText(r) {
  if (r.why === "missing_permission") return `The token lacks ${r.missing}. Create it again from the link, which asks for exactly what is needed.`;
  if (r.why === "network") return `Could not reach Cloudflare: ${r.detail}`;
  return cfRefusals[r.why] ?? r.why;
}

async function cfConnect(e) {
  e.preventDefault();
  const account = $("cf-account").value.trim();
  const tokenInput = $("cf-token");
  const token = tokenInput.value.trim();
  tokenInput.value = "";
  if (!account || !token) {
    cf.error = "Paste the account ID and the token.";
    return cfRender();
  }
  const r = await cfCall({ action: "connect", account, token }, "connect");
  if (r?.refused) cf.error = cfRefusalText(r.refused);
  else if (r?.ok) cf.notice = `Connected to ${r.account.name}.`;
  cfRender();
}

const cfBtn = (id, label, fn, cls) => h("button", { "data-testid": `cf-${id}`, class: cls, type: "button", disabled: cf.busy !== null, on: { click: fn } }, label);

function cfOffBlock() {
  return [
    h("p", {}, "Run extra agents and helpers on your own Cloudflare account when this computer has no room. Optional: with it off, everything runs on your own machines."),
    h("ol", { class: "cf-steps" },
      h("li", {}, "Create an account token on Cloudflare. The link fills in exactly three permissions: Workers Scripts Write, Workers Containers Write and Account Settings Read.", " ", cfBtn("template", "Create token on Cloudflare ↗", () => void cfCall({ action: "open_link", link: "template" }, "open"), "link")),
      h("li", {}, "Paste the account ID and the token here.")),
    h("form", { class: "cf-form", autocomplete: "off", "data-testid": "cf-connect-form", on: { submit: cfConnect } },
      h("label", { for: "cf-account" }, "Account ID"),
      h("input", { id: "cf-account", "data-testid": "cf-account", spellcheck: "false", autocomplete: "off", placeholder: "32 letters and digits", "aria-label": "Cloudflare account ID" }),
      h("label", { for: "cf-token" }, "API token"),
      h("div", { class: "row key-controls" },
        h("input", { id: "cf-token", "data-testid": "cf-token", type: "password", autocomplete: "new-password", spellcheck: "false", placeholder: "Paste the token", "aria-label": "Cloudflare API token" }),
        h("button", { type: "submit", class: "primary", "data-testid": "cf-connect", disabled: cf.busy !== null }, cf.busy === "connect" ? "Checking…" : "Connect"))),
    h("p", { class: "note" }, "The token is checked with Cloudflare, then kept sealed under a key in the macOS Keychain. It is never shown again or written to a file or log."),
  ];
}

function cfSetupBlock(s) {
  const keys = (status?.keys ?? []).filter((k) => k.set && cfProviders[k.provider]);
  const boxes = keys.map((k) => {
    const box = h("input", { type: "checkbox", "data-testid": `cf-send-${k.provider}`, checked: !!cf.providers[k.provider], disabled: cf.busy !== null });
    box.addEventListener("change", () => (cf.providers[k.provider] = box.checked));
    return h("label", { class: "switch" }, box, `Send my ${cfProviders[k.provider]} key to my Cloudflare account, as a Worker secret. Agents on the machine never see it: the Worker adds it to their model calls.`);
  });
  return [
    h("p", {}, "No Cloudflare machine yet. Setting one up deploys the Worker ", h("code", {}, "alethio-compute"), " with one container machine to your account. It takes a few minutes."),
    h("p", { class: "note", "data-testid": "cf-cost-note" }, `Containers need the Workers Paid plan. A machine (${s.limits.instance}: 1/4 vCPU, 1 GiB) stops after ${s.limits.idle_stop_min} idle minutes and at most ${s.limits.monthly_hours} hours a month, which fits the plan's included usage. Cloudflare bills hours past that.`),
    keys.length ? boxes : h("p", { class: "warn" }, "Add a DeepSeek or OpenRouter key first: Cloudflare machines run API models only."),
    s.setup_available === false ? h("p", { class: "warn", "data-testid": "cf-no-image" }, "This build has no Cloudflare machine image yet.") : null,
    h("div", { class: "row" }, cfBtn("setup", cf.busy === "setup" ? "Setting up… (a few minutes)" : "Set up a Cloudflare machine", () => void cfSetup(), "primary")),
  ];
}

async function cfSetup() {
  const providers = Object.entries(cf.providers).filter(([, on]) => on).map(([p]) => p);
  if (!providers.length) {
    cf.error = "Choose at least one key to send, or the machine has no model to run.";
    return cfRender();
  }
  const r = await cfCall({ action: "setup", machines: 1, providers }, "setup");
  if (r?.url) cf.notice = "Cloudflare machine ready. Turn it on to use it.";
  else if (!r && cf.error) {
    cf.error += `. Any "Cloudflare" machine this left behind can be removed in Machines.`;
    cfRender();
  }
}

function cfMachineRow(s, m) {
  const running = s.live?.running?.includes(m.n);
  const state = m.on ? (running ? "on" : "starting") : "off";
  const text = { on: "On", starting: "Starting…", off: m.off_reason ? `Off: ${cfOffReasons[m.off_reason] ?? m.off_reason}` : "Off" }[state];
  const toggle = h("input", { type: "checkbox", "data-testid": `cf-machine-${m.n}-toggle`, checked: m.on, disabled: cf.busy !== null });
  toggle.addEventListener("change", () => void cfCall({ action: "machine", n: m.n, on: toggle.checked }, "machine"));
  return h("article", { class: "provider-card", "data-testid": `cf-machine-${m.n}`, "data-state": state },
    h("div", { class: "provider-card-heading" }, h("h3", {}, h("span", { class: "dot" }), m.name), h("span", { class: "provider-status" }, text)),
    h("label", { class: "switch" }, toggle, "On while you use it. New tasks and helpers can be placed here when you allow Cloudflare machines."));
}

function cfLimitsBlock(s) {
  const used = (s.usage.minutes / 60).toFixed(1);
  const input = (id, value, min, max, label) => h("label", { class: "cf-limit" }, label, h("input", { id, "data-testid": id, type: "number", min, max, value, disabled: cf.busy !== null }));
  return h("details", { class: "storage-details", "data-testid": "cf-limits" },
    h("summary", {}, `Limits · ${used} of ${s.limits.monthly_hours} hours used in ${s.usage.month}`),
    h("div", { class: "row" }, input("cf-idle", s.limits.idle_stop_min, 1, 240, "Stop after idle minutes"), input("cf-hours", s.limits.monthly_hours, 1, 720, "Hours a month")),
    h("div", { class: "row" }, cfBtn("limits-save", "Save limits", () => void cfCall({ action: "limits", limits: { ...s.limits, idle_stop_min: Number($("cf-idle").value), monthly_hours: Number($("cf-hours").value) } }, "limits"))),
    h("p", { class: "note" }, "Model spend on these machines counts against the same task budgets and helper ceilings as on your own computers."));
}

async function cfTeardown() {
  const r = await cfCall({ action: "teardown" }, "teardown");
  if (r) {
    cf.confirm = null;
    cf.notice = "Removed from your Cloudflare account.";
    if (r.not_removed?.length) cf.notice += ` Could not remove ${r.not_removed.join(", ")} from your machines; remove it in Machines.`;
    cfRender();
  }
}

async function cfDisconnect() {
  if (await cfCall({ action: "disconnect" }, "disconnect")) {
    cf.confirm = null;
    cf.notice = "Disconnected. Delete the token on Cloudflare too.";
    cfRender();
  }
}

const cfCancel = () => {
  cf.confirm = null;
  cfRender();
};

function cfConfirmBlock(s) {
  if (cf.confirm === "teardown")
    return h("div", { class: "confirm", role: "group", "data-testid": "cf-confirm-teardown" },
      h("p", {}, `Remove the Worker ${s.relay.worker}, its container machine and its image from your Cloudflare account? Running work on the machine stops.`),
      h("div", { class: "row" }, cfBtn("teardown-confirm", cf.busy === "teardown" ? "Removing…" : "Remove from Cloudflare", () => void cfTeardown(), "danger"), cfBtn("teardown-cancel", "Cancel", cfCancel)));
  if (cf.confirm === "disconnect")
    return h("div", { class: "confirm", role: "group", "data-testid": "cf-confirm-disconnect" },
      h("p", {}, s.relay ? `Disconnect while ${s.relay.worker} is still deployed? It stays in your account, unused, until you delete it in the dashboard. Remove it first to clean up.` : "Disconnect Cloudflare? This computer forgets the token. Delete the token in the dashboard too."),
      h("div", { class: "row" }, cfBtn("disconnect-confirm", "Disconnect", () => void cfDisconnect(), "danger"), cfBtn("disconnect-cancel", "Cancel", cfCancel)));
  return null;
}

function cfConnectedBlock(s) {
  const out = [h("p", { "data-testid": "cf-account-line" }, "Connected to ", h("strong", {}, s.account.name), " ", h("span", { class: "mono" }, `(${s.account.id.slice(0, 8)}…)`), ".")];
  if (!s.relay) out.push(...cfSetupBlock(s));
  else {
    out.push(h("div", { class: "provider-cards" }, s.machines.map((m) => cfMachineRow(s, m))));
    out.push(cfLimitsBlock(s));
  }
  const confirm = cfConfirmBlock(s);
  if (confirm) out.push(confirm);
  else out.push(h("div", { class: "row cf-actions" }, s.relay ? cfBtn("teardown", "Remove from Cloudflare", () => ((cf.confirm = "teardown"), cfRender())) : null, cfBtn("disconnect", "Disconnect", () => ((cf.confirm = "disconnect"), cfRender()))));
  return out;
}

function cfRender() {
  const section = $("cloudflare-section");
  if (!section) return;
  section.hidden = cf.unavailable || !cf.status;
  const s = cf.status;
  if (!s) return;
  const key = JSON.stringify([{ ...s, live: s.live ? { running: s.live.running } : null }, cf.busy, cf.error, cf.notice, cf.confirm, (status?.keys ?? []).map((k) => [k.provider, k.set])]);
  put($("cloudflare"), key, () => [
    ...(s.state === "connected" && s.account ? cfConnectedBlock(s) : cfOffBlock()),
    s.state !== "connected" && cf.notice.startsWith("Disconnected") ? h("div", { class: "row" }, cfBtn("tokens", "Open Cloudflare's token list ↗", () => void cfCall({ action: "open_link", link: "tokens" }, "open"), "link")) : null,
  ].flat(Infinity));
  section.dataset.state = s.state;
  $("cloudflare-error").textContent = cf.error;
  $("cloudflare-notice").textContent = cf.notice;
}

setInterval(() => document.visibilityState === "visible" && !cf.busy && void cfPoll(), CF_POLL_MS);
void cfPoll();
