// Every PWA screen and the actions it offers, by the permission each needs (docs/M5.1-PLAN.md §1.6).
// The parity check (scripts/e2e/parity.mjs) walks this list at phone and desktop widths for each
// kind of device, and scripts/check-web-html.mjs fails on a button or link in views/ that is
// neither listed here nor in IGNORED_TESTIDS.
import type { Permission } from "@alethio/protocol";

/** A data condition an action needs on the page, which a seeded run provides and the walker reports when it does not. */
export type When = "pending approval" | "conversation" | "live agent" | "replicated" | "peer replica" | "sync replica" | "claims paused" | "work item" | "unavailable login";

export interface Action {
  testid: string;
  /** null: needs no credential (the Pair screen). */
  needs: Permission | null;
  /** Shown exactly when the device lacks `needs`: the line that says where the action is instead. */
  without?: true;
  when?: When;
  /** A control to open first (a collapsed row), by testid. */
  reveal?: string;
}

export interface Screen {
  id: string;
  /** `:session` and `:tree` are filled from the seeded data. */
  path: string;
  root: string;
  /** A screen that only a device with this permission gets; others see the screen behind it. */
  needs?: Permission;
  /** Shown only to a browser with no credential. */
  unpaired?: true;
  actions: Action[];
}

export const SCREENS: Screen[] = [
  {
    id: "sessions",
    path: "/",
    root: "sessions",
    actions: [
      { testid: "new-task", needs: "act" },
      { testid: "open-settings", needs: "read" },
    ],
  },
  {
    id: "session",
    path: "/s/:session",
    root: "session",
    actions: [
      { testid: "stop", needs: "act" },
      { testid: "approval-option", needs: "approve", when: "pending approval" },
      { testid: "approve-on-phone", needs: "approve", without: true, when: "pending approval" },
      { testid: "follow-up", needs: "act", when: "conversation" },
      { testid: "follow-up-send", needs: "act", when: "conversation" },
      { testid: "conversation-limits", needs: "read", when: "conversation" },
      { testid: "raw-toggle", needs: "read" },
    ],
  },
  { id: "new", path: "/new", root: "new-task-sheet", needs: "act", actions: [{ testid: "start", needs: "act" }] },
  { id: "tree", path: "/trees/:tree", root: "tree", actions: [{ testid: "kill-agent", needs: "act", when: "live agent" }] },
  {
    id: "machines",
    path: "/machines",
    root: "machines",
    actions: [
      { testid: "machine-login-check", needs: "act", when: "unavailable login" },
      { testid: "machine-login-sign-out", needs: "act", when: "unavailable login" },
    ],
  },
  {
    id: "settings",
    path: "/settings",
    root: "settings",
    actions: [
      { testid: "approvals-phone-only", needs: "settings" },
      { testid: "approvals-phone-only-state", needs: "settings", without: true },
      { testid: "pair-kind", needs: "grant" },
      { testid: "mint-pair-link", needs: "grant" },
      { testid: "mint-login-link", needs: "grant", when: "replicated" },
      { testid: "open-replication", needs: "act", when: "replicated" },
    ],
  },
  { id: "pair", path: "/", root: "pair", unpaired: true, actions: [{ testid: "pair-submit", needs: null }] },
  {
    id: "replication",
    path: "/replication",
    root: "replication",
    actions: [
      { testid: "repl-handoff", needs: "grant", when: "peer replica" },
      { testid: "repl-make-sync", needs: "act", when: "claims paused" },
      { testid: "repl-force", needs: "grant", when: "sync replica" },
    ],
  },
  {
    id: "inbox",
    path: "/inbox",
    root: "inbox",
    actions: [
      { testid: "work-item-open", needs: "read", when: "work item" },
      { testid: "work-item-start", needs: "act", when: "work item", reveal: "work-item-open" },
      { testid: "work-item-dismiss", needs: "act", when: "work item", reveal: "work-item-open" },
    ],
  },
];

/** PWA screens the desktop's main window never shows. */
export const NOT_IN_DESKTOP_APP: Record<string, string> = {
  pair: "the shell holds the desktop's credential; the setup window claims codes",
};

/** Screens only the desktop app has, outside the PWA. */
export const DESKTOP_ONLY: Record<string, string> = {
  setup: "this computer's sidecars, harness health, keys, LAN and credential: nothing on a phone to configure",
};

/** Buttons and links in views/ that are no action: navigation, a disclosure, or the confirming tap of a listed action. `*` matches a template part. */
export const IGNORED_TESTIDS: Record<string, string> = {
  "tab-*": "navigation between Sessions, Machines and Inbox",
  "tab-agents": "the tree's tab switch",
  "tab-board": "the tree's tab switch",
  "session-row": "opens a session",
  "tree-row": "opens a tree",
  "open-tree": "opens the session's tree",
  "block-spawn": "opens a child session",
  "machine-agent": "opens an agent's session",
  "machine-workspace": "shows a workspace provider's detail",
  expand: "shows the rest of a long block",
  "stream-retry": "reconnects the stream after it gave up",
  "kill-confirm": "the second tap of kill-agent",
  "repl-confirm": "the second tap of repl-handoff and repl-force",
  "login-first-use-confirm": "the confirming tap of start on a plan model, once per device",
  "manage-link": "opens the plan's usage page in another tab",
  "login-link-url": "the link mint-login-link made",
  "pair-link": "the link mint-pair-link made",
};
