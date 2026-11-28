import { render } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { api } from "./api.ts";
import { OFFLINE_POLL_MS, reachOf, settle } from "./reach.ts";
import { Pair } from "./views/Pair.tsx";
import { SessionList } from "./views/SessionList.tsx";
import { SessionScreen } from "./views/Session.tsx";
import { Settings } from "./views/Settings.tsx";
import { TreeScreen } from "./views/Tree.tsx";
import { Inbox } from "./views/Inbox.tsx";
import { Machines } from "./views/Machines.tsx";
import { Replication } from "./views/Replication.tsx";
import { useReplication } from "./poll.ts";
import { accessOf, NO_ACCESS, PermissionsContext, useCan, type Access } from "./scope.ts";
import { transport } from "./transport.ts";
import { openDesktopSettings } from "./desktop-settings.ts";
import { DirectoryProvider } from "./directory.tsx";
import { Shell } from "./Shell.tsx";
import { appearance } from "./appearance.ts";
import { HighStart, HighSession } from "./views/High.tsx";
import { EventsScreen } from "./views/Events.tsx";
import { ApprovalScreen } from "./views/Approval.tsx";

export type Route =
  | { name: "high" }
  | { name: "high-session"; ulid: string }
  | { name: "events"; ulid: string }
  | { name: "approval"; ulid: string; requestId: string }
  | { name: "sessions" }
  | { name: "new" }
  | { name: "settings" }
  | { name: "machines" }
  | { name: "replication" }
  | { name: "inbox" }
  | { name: "session"; ulid: string }
  | { name: "tree"; ulid: string };
export type Navigate = (path: string) => void;

const ROUTES: [RegExp, (m: RegExpMatchArray) => Route][] = [
  [/^\/high$/, () => ({ name: "high" })],
  [/^\/high\/s\/([0-9A-HJKMNP-TV-Z]{26})$/, (m) => ({ name: "high-session", ulid: m[1]! })],
  [/^\/s\/([0-9A-HJKMNP-TV-Z]{26})\/events$/, (m) => ({ name: "events", ulid: m[1]! })],
  [/^\/s\/([0-9A-HJKMNP-TV-Z]{26})\/approval\/(.+)$/, (m) => ({ name: "approval", ulid: m[1]!, requestId: decodeURIComponent(m[2]!) })],
  [/^\/new$/, () => ({ name: "new" })],
  [/^\/settings$/, () => ({ name: "settings" })],
  [/^\/machines$/, () => ({ name: "machines" })],
  [/^\/replication$/, () => ({ name: "replication" })],
  [/^\/inbox$/, () => ({ name: "inbox" })],
  [/^\/s\/([0-9A-HJKMNP-TV-Z]{26})$/, (m) => ({ name: "session", ulid: m[1]! })],
  [/^\/trees\/([0-9A-HJKMNP-TV-Z]{26})$/, (m) => ({ name: "tree", ulid: m[1]! })],
];

function routeOf(path: string): Route {
  for (const [re, make] of ROUTES) {
    const m = path.split("?")[0]!.match(re);
    if (m) return make(m);
  }
  return { name: "sessions" };
}

type Auth = "loading" | "paired" | "unpaired" | "offline";

type Fragment = { login: string } | { pair: { code: string; ticket: string | null } };

/**
 * A link in the fragment, which browsers never send to a server: `#login=<ticket>` (a login link
 * for this deployment, M4 §1.11) or `#pair=<code>` with an optional `.<ticket>` (a pairing link,
 * filled in for the person to confirm). Read once and removed from the address bar and history.
 * The desktop's own credential is claimed by its shell, never through the page (M5.1 §1.4).
 */
function takeFragment(): Fragment | null {
  const login = location.hash.match(/^#login=([A-Za-z0-9_.-]+)$/)?.[1];
  const pair = location.hash.match(/^#pair=([\d-]+)(?:\.([A-Za-z0-9_-]+))?$/);
  if (!login && !pair) return null;
  history.replaceState(null, "", location.pathname);
  return login ? { login } : { pair: { code: pair![1]!, ticket: pair![2] ?? null } };
}

/** In view mode: what this window is for and where the actions are. */
function ViewOnlyBanner() {
  return (
    <div class="banner view-only" data-testid="view-only-banner">
      View only. Approvals and new tasks are on your phone.
    </div>
  );
}

function DesktopNeedsSetup() {
  const [error, setError] = useState<string | null>(null);
  const open = async () => {
    try { await openDesktopSettings("access"); }
    catch (error) { setError(error instanceof Error ? error.message : "Could not open Settings."); }
  };
  return (
    <main class="center" data-testid="desktop-needs-setup">
      <p>Finish connecting this computer in Settings.</p>
      <button class="btn secondary" onClick={() => void open()}>Open Settings</button>
      {error && <p class="form-error" role="alert">{error}</p>}
    </main>
  );
}

/** On any copy that is not the primary: where the primary is, and a login link to open it. */
function ReadOnlyBanner() {
  const { status, readOnly } = useReplication();
  if (!readOnly || !status) return null;
  const primary = status.primary;
  const open = async () => {
    if (!primary) return;
    const r = await api.link(primary.cp);
    if (r.ok) location.href = r.value.link;
  };
  return (
    <div class="banner" data-testid="read-only-banner" data-primary={primary?.cp ?? ""}>
      <span>
        Read-only copy. The primary is {primary ? `${primary.cp} (${primary.url})` : "unknown"}.
      </span>
      {primary && (
        <button class="btn secondary small-btn" data-testid="open-primary" onClick={() => void open()}>
          Open primary
        </button>
      )}
    </div>
  );
}

// The bundle loaded: index.html's reloads for a failed one start over.
try {
  sessionStorage.removeItem("app.reloads");
} catch {
  // Storage blocked: index.html cannot count reloads either.
}

/** Permissions change on another device (the phone's approvals setting), so every screen sees it within one poll. */
const ME_POLL_MS = 3000;

function App() {
  const [auth, setAuth] = useState<Auth>("loading");
  const [access, setAccess] = useState<Access>(NO_ACCESS);
  const [route, setRoute] = useState(() => routeOf(location.pathname));
  const [fragment] = useState(takeFragment);

  const inflight = useRef<ReturnType<typeof api.me> | null>(null);
  const check = () => {
    inflight.current ??= settle(api.me, (ms) => new Promise((done) => setTimeout(done, ms))).then((r) => {
      inflight.current = null;
      if (r.ok) {
        setAccess(accessOf(r.value));
        document.documentElement.dataset.scope = r.value.scope;
      }
      setAuth(reachOf(r));
      return r;
    });
    return inflight.current;
  };
  useEffect(() => {
    document.documentElement.dataset.transport = transport();
    if (fragment && "login" in fragment) void api.login(fragment.login).then(check);
    else void check();
  }, []);
  /** One `/api/me` with no retries, for the views' polls: a lost reply keeps what is shown. */
  const refresh = () =>
    void api.me().then((r) => {
      if (r.ok) setAccess(accessOf(r.value));
      else if (r.failure.error === "unauthorized") setAuth("unpaired");
    });
  useEffect(() => {
    if (auth !== "paired") return;
    const again = () => document.visibilityState === "visible" && refresh();
    const t = setInterval(again, ME_POLL_MS);
    document.addEventListener("visibilitychange", again);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", again);
    };
  }, [auth]);
  useEffect(() => {
    if (auth !== "offline") return;
    const again = () => void check();
    const t = setInterval(again, OFFLINE_POLL_MS);
    addEventListener("online", again);
    return () => {
      clearInterval(t);
      removeEventListener("online", again);
    };
  }, [auth]);
  useEffect(() => {
    document.documentElement.dataset.kind = access.kind;
  }, [access.kind]);
  useEffect(() => {
    const onPop = () => setRoute(routeOf(location.pathname));
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, []);

  const nav: Navigate = (path) => {
    const target = appearance.path(path);
    if (target !== `${location.pathname}${location.search}${location.hash}`) history.pushState(null, "", target);
    setRoute(routeOf(path));
  };

  if (auth === "loading") return <main class="center" aria-busy="true" />;
  if (auth === "offline")
    return (
      <main class="center">
        <p class="muted" data-testid="offline">
          Can't reach the control plane.
        </p>
        <button class="btn secondary" onClick={() => void check()}>
          Retry
        </button>
      </main>
    );
  if (auth === "unpaired" && transport() === "desktop") return <DesktopNeedsSetup />;
  if (auth === "unpaired") return <Pair onPaired={() => void check()} link={fragment && "pair" in fragment ? fragment.pair : null} />;
  const screen = <DirectoryProvider>{route.name === "settings" ? <Screen route={route} nav={nav} onUnauthorized={() => setAuth("unpaired")} /> : <Shell route={route} nav={nav}><Screen route={route} nav={nav} onUnauthorized={() => setAuth("unpaired")} /></Shell>}</DirectoryProvider>;
  return (
    <PermissionsContext.Provider value={{ ...access, refresh }}>
      {access.kind === "viewer" ? <div class="view-only-layout"><div class="view-only-content">{screen}</div><ViewOnlyBanner /></div> : <><ReadOnlyBanner />{screen}</>}
    </PermissionsContext.Provider>
  );
}

function Screen({ route, nav, onUnauthorized }: { route: Route; nav: Navigate; onUnauthorized: () => void }) {
  const can = useCan();
  switch (route.name) {
    case "high": return can("act") ? <HighStart nav={nav} /> : <SessionList nav={nav} sheet={false} />;
    case "high-session": return <HighSession key={route.ulid} ulid={route.ulid} nav={nav} onUnauthorized={onUnauthorized} />;
    case "events": return <EventsScreen ulid={route.ulid} nav={nav} onUnauthorized={onUnauthorized} />;
    case "approval": return <ApprovalScreen ulid={route.ulid} requestId={route.requestId} nav={nav} onUnauthorized={onUnauthorized} />;
    case "session":
      return <SessionScreen key={route.ulid} ulid={route.ulid} nav={nav} onUnauthorized={onUnauthorized} />;
    case "settings":
      return <Settings nav={nav} />;
    case "tree":
      return <TreeScreen ulid={route.ulid} nav={nav} />;
    case "machines":
      return <Machines nav={nav} />;
    case "replication":
      return <Replication nav={nav} />;
    case "inbox":
      return <Inbox nav={nav} />;
    case "new":
    case "sessions":
      return <SessionList nav={nav} sheet={route.name === "new"} />;
  }
}

function AppearanceNotice() {
  const [message, setMessage] = useState(appearance.issue);
  useEffect(() => appearance.subscribeIssue(setMessage), []);
  return message ? <p class="appearance-notice" role="status">{message}</p> : null;
}

await appearance.ready;
render(<><AppearanceNotice /><App /></>, document.getElementById("app")!);
