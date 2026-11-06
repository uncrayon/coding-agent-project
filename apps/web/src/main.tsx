import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import { api } from "./api.ts";
import { Pair } from "./views/Pair.tsx";
import { SessionList } from "./views/SessionList.tsx";
import { SessionScreen } from "./views/Session.tsx";
import { Settings } from "./views/Settings.tsx";
import { TreeScreen } from "./views/Tree.tsx";
import { Inbox } from "./views/Inbox.tsx";
import { Machines } from "./views/Machines.tsx";
import { Replication } from "./views/Replication.tsx";
import { useReplication } from "./poll.ts";

export type Route =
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
    const m = path.match(re);
    if (m) return make(m);
  }
  return { name: "sessions" };
}

type Auth = "loading" | "paired" | "unpaired" | "offline";

/**
 * A link in the fragment, which browsers never send to a server: `#login=<ticket>` (a login link
 * for this deployment, §1.11) or `#pair=<code>.<ticket>` (a pairing link, carry-over a). Read once
 * and removed from the address bar and history.
 */
function takeFragment(): { login: string } | { pair: { code: string; ticket: string } } | null {
  const login = location.hash.match(/^#login=([A-Za-z0-9_.-]+)$/)?.[1];
  const pair = location.hash.match(/^#pair=([\d-]+)\.([A-Za-z0-9_-]+)$/);
  if (!login && !pair) return null;
  history.replaceState(null, "", location.pathname);
  return login ? { login } : { pair: { code: pair![1]!, ticket: pair![2]! } };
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

function App() {
  const [auth, setAuth] = useState<Auth>("loading");
  const [route, setRoute] = useState(() => routeOf(location.pathname));
  const [fragment] = useState(takeFragment);

  const check = () =>
    void api.me().then((r) => setAuth(r.ok ? "paired" : r.failure.error === "unauthorized" ? "unpaired" : "offline"));
  useEffect(() => {
    if (fragment && "login" in fragment) void api.login(fragment.login).then(check);
    else check();
  }, []);
  useEffect(() => {
    const onPop = () => setRoute(routeOf(location.pathname));
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, []);

  const nav: Navigate = (path) => {
    if (path !== location.pathname) history.pushState(null, "", path);
    setRoute(routeOf(path));
  };

  if (auth === "loading") return <main class="center" aria-busy="true" />;
  if (auth === "offline")
    return (
      <main class="center">
        <p class="muted">Can't reach the control plane.</p>
        <button class="btn secondary" onClick={check}>
          Retry
        </button>
      </main>
    );
  if (auth === "unpaired") return <Pair onPaired={() => setAuth("paired")} link={fragment && "pair" in fragment ? fragment.pair : null} />;
  return (
    <>
      <ReadOnlyBanner />
      <Screen route={route} nav={nav} onUnauthorized={() => setAuth("unpaired")} />
    </>
  );
}

function Screen({ route, nav, onUnauthorized }: { route: Route; nav: Navigate; onUnauthorized: () => void }) {
  switch (route.name) {
    case "session":
      return <SessionScreen ulid={route.ulid} nav={nav} onUnauthorized={onUnauthorized} />;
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

render(<App />, document.getElementById("app")!);
