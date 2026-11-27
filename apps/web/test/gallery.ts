import type { Browser } from "playwright";
import { REQ1, SESSION_ULID } from "../../../packages/protocol/ts/test/events.ts";
import { fixture } from "./design-fixtures.ts";
import { open, type Bundle } from "./pwa.ts";

export const PRESETS = ["original", "quiet", "low-light"] as const;
export type Preset = typeof PRESETS[number];

export interface Screen {
  key: string;
  title: string;
  path: string;
  /** A test id that is visible once the screen has rendered its sample data. */
  ready: string;
  width: number;
  height: number;
  complete?: boolean;
  empty?: boolean;
  tab?: string;
}

const session = `/s/${SESSION_ULID}`;
const high = `/high/s/${SESSION_ULID}`;
const desktop = { width: 1440, height: 900 };
const phone = { width: 390, height: 844 };

export const SCREENS: readonly Screen[] = [
  { key: "new-task", title: "New task", path: "/new", ready: "new-task-sheet", ...desktop },
  { key: "live-session", title: "Live session · approval waiting", path: session, ready: "approval-card", ...desktop },
  { key: "raw-events", title: "Raw events", path: `${session}/events`, ready: "event-row", ...desktop },
  { key: "settings", title: "Settings · machines and harnesses", path: "/settings", ready: "harness-row", width: 1440, height: 1204 },
  { key: "high-start", title: "High level · start", path: "/high", ready: "high-start", ...desktop },
  { key: "high-working", title: "High level · working", path: high, ready: "high-plan-step", ...desktop },
  { key: "high-result", title: "High level · result", path: high, ready: "high-outcome", complete: true, ...desktop },
  { key: "phone-sessions", title: "Sessions · approval waiting", path: "/", ready: "pending-banner", ...phone },
  { key: "phone-approval", title: "Approval request", path: `${session}/approval/${REQ1}`, ready: "approval-option", ...phone },
  { key: "phone-high", title: "High level · working", path: high, ready: "high-plan-step", ...phone },
  { key: "sessions", title: "Sessions · active and recent", path: "/", ready: "pending-banner", ...desktop },
  { key: "empty-sessions", title: "Sessions · empty", path: "/", ready: "empty-sessions", empty: true, ...desktop },
  { key: "appearance", title: "Settings · appearance", path: "/settings#general", ready: "settings", ...desktop },
  { key: "permissions", title: "Settings · permissions", path: "/settings#permissions", ready: "settings-approvals", ...desktop },
  { key: "machines", title: "Machines", path: "/machines", ready: "machine", ...desktop },
  { key: "tree", title: "Agent tree", path: `/trees/${SESSION_ULID}`, ready: "tree-agent", ...desktop },
  { key: "board", title: "Agent tree · task board", path: `/trees/${SESSION_ULID}`, ready: "board-task", tab: "tab-board", ...desktop },
  { key: "inbox", title: "Inbox · empty", path: "/inbox", ready: "empty-inbox", ...desktop },
  { key: "phone-machines", title: "Machines", path: "/machines", ready: "machine", ...phone },
  { key: "phone-result", title: "High level · result", path: high, ready: "high-outcome", complete: true, ...phone },
];

/** Opens one gallery screen with the sample data, in the given preset, ready to inspect. */
export async function openScreen(browser: Browser, built: Bundle, screen: Screen, preset: Preset, textSize: "normal" | "largest" = "normal", viewport = { width: screen.width, height: screen.height }) {
  const data = fixture(screen.complete);
  if (screen.empty) data.sessions = [];
  const view = await open(browser, built, data, screen.path, viewport);
  await view.page.evaluate(([style, textSize]) => localStorage.setItem("alethio.appearance", JSON.stringify({ style, textSize, spacing: "comfortable" })), [preset, textSize]);
  await view.page.reload();
  if (screen.tab) await view.page.getByTestId(screen.tab).click();
  await view.page.getByTestId(screen.ready).first().waitFor({ state: "visible", timeout: 8000 });
  await view.page.evaluate(() => document.fonts.ready);
  return view;
}
