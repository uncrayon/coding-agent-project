// A W3C WebDriver client for tauri-driver, the commands P0 row 2 needs and nothing else.
const ELEMENT = "element-6066-11e4-a52e-4f735466cecf";

export class WebDriver {
  constructor(base) {
    this.base = base;
    this.id = null;
  }
  async req(method, path, body) {
    const res = await fetch(`${this.base}${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(`${method} ${path}: ${res.status} ${json.value?.error ?? ""} ${json.value?.message ?? ""}`.trim()), { status: res.status, value: json.value });
    return json.value;
  }
  s(path) {
    return `/session/${this.id}${path}`;
  }
  async start(application, args = []) {
    const v = await this.req("POST", "/session", { capabilities: { alwaysMatch: { "tauri:options": { application, args } } } });
    this.id = v.sessionId;
    return v;
  }
  handles() {
    return this.req("GET", this.s("/window/handles"));
  }
  switchTo(handle) {
    return this.req("POST", this.s("/window"), { handle });
  }
  exec(script, args = []) {
    return this.req("POST", this.s("/execute/sync"), { script, args });
  }
  execAsync(script, args = []) {
    return this.req("POST", this.s("/execute/async"), { script, args });
  }
  async find(css) {
    return (await this.req("POST", this.s("/element"), { using: "css selector", value: css }))[ELEMENT];
  }
  click(el) {
    return this.req("POST", this.s(`/element/${el}/click`), {});
  }
  type(el, text) {
    return this.req("POST", this.s(`/element/${el}/value`), { text });
  }
  attr(el, name) {
    return this.req("GET", this.s(`/element/${el}/attribute/${name}`));
  }
  text(el) {
    return this.req("GET", this.s(`/element/${el}/text`));
  }
  screenshot() {
    return this.req("GET", this.s("/screenshot"));
  }
  async quit() {
    if (!this.id) return;
    await this.req("DELETE", `/session/${this.id}`).catch(() => {});
    this.id = null;
  }
  /** Polls `fn` until it returns a truthy value or `ms` passes. */
  async until(fn, ms = 15_000, step = 250) {
    const end = Date.now() + ms;
    let last;
    while (Date.now() < end) {
      try {
        last = await fn();
        if (last) return last;
      } catch (e) {
        last = e;
      }
      await new Promise((r) => setTimeout(r, step));
    }
    throw new Error(`timed out: ${last?.message ?? JSON.stringify(last)}`);
  }
}
