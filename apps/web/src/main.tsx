import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import { api } from "./api.ts";
import { Pair } from "./views/Pair.tsx";
import { SessionList } from "./views/SessionList.tsx";
import { SessionScreen } from "./views/Session.tsx";
import { Settings } from "./views/Settings.tsx";
import { TreeScreen } from "./views/Tree.tsx";

export type Route = { name: "sessions" } | { name: "new" } | { name: "settings" } | { name: "session"; ulid: string } | { name: "tree"; ulid: string };
export type Navigate = (path: string) => void;

const ROUTES: [RegExp, (m: RegExpMatchArray) => Route][] = [
  [/^\/new$/, () => ({ name: "new" })],
  [/^\/settings$/, () => ({ name: "settings" })],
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

function App() {
  const [auth, setAuth] = useState<Auth>("loading");
  const [route, setRoute] = useState(() => routeOf(location.pathname));

  const check = () =>
    void api.me().then((r) => setAuth(r.ok ? "paired" : r.failure.error === "unauthorized" ? "unpaired" : "offline"));
  useEffect(check, []);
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
  if (auth === "unpaired") return <Pair onPaired={() => setAuth("paired")} />;
  switch (route.name) {
    case "session":
      return <SessionScreen ulid={route.ulid} nav={nav} onUnauthorized={() => setAuth("unpaired")} />;
    case "settings":
      return <Settings nav={nav} />;
    case "tree":
      return <TreeScreen ulid={route.ulid} nav={nav} />;
    case "new":
    case "sessions":
      return <SessionList nav={nav} sheet={route.name === "new"} />;
  }
}

render(<App />, document.getElementById("app")!);
