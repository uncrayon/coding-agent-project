// A bundle the network failed to deliver (a 503 from the edge) is asked for again: three reloads,
// 2 s apart. A file of its own because the page's CSP refuses inline script and handlers.
addEventListener(
  "error",
  (e) => {
    if (!(e.target instanceof HTMLScriptElement) || new URL(e.target.src).pathname !== "/app.js") return;
    try {
      const n = Number(sessionStorage.getItem("app.reloads") || 0);
      if (n >= 3) return;
      sessionStorage.setItem("app.reloads", String(n + 1));
    } catch {
      return;
    }
    setTimeout(() => location.reload(), 2000);
  },
  true,
);
