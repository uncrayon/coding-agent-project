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
  readyTestId: string;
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
  { key: "new-task", title: "New task", path: "/new", readyTestId: "new-task-sheet", ...desktop },
  { key: "live-session", title: "Live session · approval waiting", path: session, readyTestId: "approval-card", ...desktop },
  { key: "raw-events", title: "Raw events", path: `${session}/events`, readyTestId: "event-row", ...desktop },
  { key: "settings", title: "Settings · machines and harnesses", path: "/settings", readyTestId: "harness-row", width: 1440, height: 1204 },
  { key: "high-start", title: "High level · start", path: "/high", readyTestId: "high-start", ...desktop },
  { key: "high-working", title: "High level · working", path: high, readyTestId: "high-plan-step", ...desktop },
  { key: "high-result", title: "High level · result", path: high, readyTestId: "high-outcome", complete: true, ...desktop },
  { key: "phone-sessions", title: "Sessions · approval waiting", path: "/", readyTestId: "pending-banner", ...phone },
  { key: "phone-approval", title: "Approval request", path: `${session}/approval/${REQ1}`, readyTestId: "approval-option", ...phone },
  { key: "phone-high", title: "High level · working", path: high, readyTestId: "high-plan-step", ...phone },
  { key: "sessions", title: "Sessions · active and recent", path: "/", readyTestId: "pending-banner", ...desktop },
  { key: "empty-sessions", title: "Sessions · empty", path: "/", readyTestId: "empty-sessions", empty: true, ...desktop },
  { key: "appearance", title: "Settings · appearance", path: "/settings#general", readyTestId: "settings", ...desktop },
  { key: "permissions", title: "Settings · permissions", path: "/settings#permissions", readyTestId: "settings-approvals", ...desktop },
  { key: "machines", title: "Machines", path: "/machines", readyTestId: "machine", ...desktop },
  { key: "tree", title: "Agent tree", path: `/trees/${SESSION_ULID}`, readyTestId: "tree-agent", ...desktop },
  { key: "board", title: "Agent tree · task board", path: `/trees/${SESSION_ULID}`, readyTestId: "board-task", tab: "tab-board", ...desktop },
  { key: "inbox", title: "Inbox · empty", path: "/inbox", readyTestId: "empty-inbox", ...desktop },
  { key: "phone-machines", title: "Machines", path: "/machines", readyTestId: "machine", ...phone },
  { key: "phone-result", title: "High level · result", path: high, readyTestId: "high-outcome", complete: true, ...phone },
];

export async function openScreen(browser: Browser, built: Bundle, screen: Screen, preset: Preset, textSize: "normal" | "largest" = "normal", viewport = { width: screen.width, height: screen.height }) {
  const data = fixture(screen.complete);
  if (screen.empty) data.sessions = [];
  const view = await open(browser, built, data, screen.path, viewport);
  await view.page.evaluate(([style, textSize]) => localStorage.setItem("alethio.appearance", JSON.stringify({ style, textSize, spacing: "comfortable" })), [preset, textSize]);
  await view.page.reload();
  if (screen.tab) await view.page.getByTestId(screen.tab).click();
  await view.page.getByTestId(screen.readyTestId).first().waitFor({ state: "visible", timeout: 8000 });
  await view.page.evaluate(() => document.fonts.ready);
  return view;
}
