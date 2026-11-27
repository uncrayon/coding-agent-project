// Screen parity (docs/M5.1-PLAN.md §1.6): every screen in SCREENS renders its root and offers
// exactly the actions the device's permissions allow, at a phone width and a desktop width, with
// no CSP violation. One walker for every browser: the caller hands `walk` a driver over
// Playwright (view.mjs --parity) or WebDriver (e2e-m5.1 W).
//
// A driver is { resize(width, height), goto(path), run(fn, arg) }: `run` evaluates the
// self-contained `fn` in the page with one JSON argument and returns its JSON result. The page
// must count CSP violations into `window.__csp` from before its scripts run (CSP_COUNTER).
import { DESKTOP_ONLY, NOT_IN_DESKTOP_APP, SCREENS } from "../../apps/web/src/screens.ts";

export const WIDTHS = [
  { width: 390, height: 844 },
  { width: 1280, height: 820 },
];

/** For `addInitScript`, or for WebDriver to run before the app's scripts. */
export const CSP_COUNTER = `window.__csp = window.__csp || []; addEventListener("securitypolicyviolation", (e) => window.__csp.push(e.violatedDirective + " " + e.blockedURI));`;

const SETTLE_MS = 10_000;
const ABSENT_GRACE_MS = 600;

/** In the page: the root, each action's presence, visibility and whether it is on top at its centre, and the CSP reports since the last call. */
function inspect({ root, actions, reveal }) {
  for (const id of reveal) for (const el of document.querySelectorAll(`[data-testid="${id}"][aria-expanded="false"]`)) el.click();
  const shown = (el) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    if (r.width === 0 || r.height === 0 || cs.visibility === "hidden" || cs.display === "none") return { visible: false, onTop: false };
    el.scrollIntoView({ block: "center", inline: "center" });
    const c = el.getBoundingClientRect();
    const hit = document.elementFromPoint(c.left + c.width / 2, c.top + c.height / 2);
    return { visible: true, onTop: !!hit && (hit === el || el.contains(hit)) };
  };
  const csp = (window.__csp ?? []).length;
  window.__csp = [];
  return {
    csp,
    root: !!document.querySelector(`[data-testid="${root}"]`),
    actions: actions.map((id) => {
      const el = document.querySelector(`[data-testid="${id}"]`);
      return el ? { id, present: true, ...shown(el) } : { id, present: false, visible: false, onTop: false };
    }),
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Walks every screen for one device at both widths. `o.permissions` is the device's (from
 * /api/me), `o.data` the When conditions the seeded data meets, `o.params` fills `:session` and
 * `:tree`, `o.desktopApp` drops NOT_IN_DESKTOP_APP, `o.unpaired` walks only the screens a
 * browser with no credential gets, `o.only` names the screens to walk, and `o.graceMs` is how long
 * a settled screen is watched for an action that should stay absent. Returns counts, the
 * testids it checked, and one line per problem.
 */
export async function walk(driver, o) {
  const held = (p) => p === null || o.permissions.includes(p);
  const out = { screens: new Set(), covered: new Set(), checked: 0, missing: 0, hidden: 0, extra: 0, skipped: 0, csp: 0, problems: [] };
  const screens = SCREENS.filter((s) => !!s.unpaired === !!o.unpaired && !(o.desktopApp && NOT_IN_DESKTOP_APP[s.id]) && (!o.only || o.only.includes(s.id)));
  for (const size of WIDTHS) {
    await driver.resize(size.width, size.height);
    for (const s of screens) {
      const at = `${o.label} ${size.width}x${size.height} ${s.id}`;
      const path = s.path.replace(/:(\w+)/g, (_, k) => o.params[k]);
      await driver.goto(path);
      const rootExpected = !s.needs || held(s.needs);
      const actions = rootExpected ? s.actions.filter((a) => !a.when || o.data.includes(a.when)) : [];
      out.skipped += rootExpected ? s.actions.length - actions.length : 0;
      const expected = new Map(actions.map((a) => [a.testid, a.without ? !held(a.needs) : held(a.needs)]));
      const arg = { root: s.root, actions: actions.map((a) => a.testid), reveal: [...new Set(actions.flatMap((a) => (a.reveal ? [a.reveal] : [])))] };
      const deadline = Date.now() + SETTLE_MS;
      let csp = 0;
      const look = async () => {
        const x = await driver.run(inspect, arg);
        csp += x.csp;
        return x;
      };
      let r = await look();
      const settled = (x) => x.root === rootExpected && x.actions.every((a) => !expected.get(a.id) || a.present);
      while (!settled(r) && Date.now() < deadline) {
        await sleep(200);
        r = await look();
      }
      if (rootExpected) {
        await sleep(o.graceMs ?? ABSENT_GRACE_MS);
        r = await look();
      }
      out.screens.add(s.id);
      if (r.root !== rootExpected) {
        out.problems.push(`${at}: root ${s.root} ${r.root ? "shown to a device without " + s.needs : "missing"}`);
        out[r.root ? "extra" : "missing"]++;
      }
      for (const a of r.actions) {
        out.checked++;
        out.covered.add(a.id);
        const want = expected.get(a.id);
        const problem = want && !a.present ? "missing" : want && !(a.visible && a.onTop) ? "hidden" : !want && a.present ? "extra" : null;
        if (!problem) continue;
        out[problem]++;
        out.problems.push(`${at}: ${a.id} ${problem === "hidden" ? (a.visible ? "covered" : "not visible") : problem === "extra" ? "offered without its permission" : "missing"}`);
      }
      if (csp) out.problems.push(`${at}: ${csp} CSP violations`);
      out.csp += csp;
    }
  }
  return out;
}

/** Adds one device's walk to a running total. */
export function add(total, w) {
  for (const s of w.screens) total.screens.add(s);
  for (const id of w.covered) total.covered.add(id);
  for (const k of ["checked", "missing", "hidden", "extra", "skipped", "csp"]) total[k] += w[k];
  total.problems.push(...w.problems);
  return total;
}

export const emptyTotal = () => ({ screens: new Set(), covered: new Set(), checked: 0, missing: 0, hidden: 0, extra: 0, skipped: 0, csp: 0, problems: [] });

/** The driver over a Playwright page whose context added CSP_COUNTER as an init script. */
export function playwrightDriver(page) {
  return {
    resize: (width, height) => page.setViewportSize({ width, height }),
    goto: (path) => page.goto(path),
    run: (fn, arg) => page.evaluate(fn, arg),
  };
}

export { DESKTOP_ONLY, NOT_IN_DESKTOP_APP };

/** Shows New task's model groups: a popover on desktop widths, inline (and not clickable) on phones. */
export async function openModelPicker(page) {
  const trigger = page.locator("[data-testid=pick-model] .picker-trigger");
  await trigger.waitFor();
  if (await trigger.evaluate((t) => getComputedStyle(t).pointerEvents !== "none" && t.getAttribute("aria-expanded") === "false")) await trigger.click();
}
