// HTTP to control planes with `fetch`: device-cookie routes for a logged-in agentctl, and the
// replication routes behind the shared secret.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface Reply {
  status: number;
  body: any;
}

export const DEFAULT_STATE = join(homedir(), ".config/alethio/agentctl.json");

interface State {
  cookies: Record<string, string>;
}

export function loadState(file: string): State {
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as State) : { cookies: {} };
}

export function saveState(file: string, s: State): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(s, null, 2), { mode: 0o600 });
  chmodSync(file, 0o600);
}

const origin = (cp: string) => new URL(cp).origin;

async function parse(r: Response): Promise<Reply> {
  const text = await r.text();
  try {
    return { status: r.status, body: JSON.parse(text) };
  } catch {
    return { status: r.status, body: text };
  }
}

export async function request(url: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Reply> {
  const headers: Record<string, string> = { ...init.headers };
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const r = await fetch(url, {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    headers,
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    signal: AbortSignal.timeout(60_000),
  });
  return parse(r);
}

/** A device-authenticated call to `cp` with the cookie `login` saved. */
export function device(stateFile: string, cp: string) {
  const cookie = loadState(stateFile).cookies[origin(cp)];
  if (!cookie) throw new Error(`not logged in to ${origin(cp)}: run agentctl login --cp ${origin(cp)} --code-stdin`);
  return (path: string, body?: unknown) => request(`${origin(cp)}${path}`, { body, headers: { cookie, origin: origin(cp) } });
}

export async function login(stateFile: string, cp: string, code: string): Promise<string> {
  const r = await fetch(`${origin(cp)}/api/pair/claim`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: origin(cp) },
    body: JSON.stringify({ code, kind: "device", name: "agentctl" }),
  });
  const reply = await parse(r);
  if (r.status !== 200) throw new Error(`login: ${r.status} ${JSON.stringify(reply.body)}`);
  const cookie = r.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("login: no cookie");
  const s = loadState(stateFile);
  s.cookies[origin(cp)] = cookie;
  saveState(stateFile, s);
  return reply.body.device as string;
}

/** `POST /repl/...` or `/admin/...` with the replication secret. */
export function secretCall(cp: string, secret: string) {
  return (path: string, body: unknown = {}) => request(`${origin(cp)}${path}`, { body, headers: { authorization: `Bearer ${secret}` } });
}

export async function readStdinLines(n: number): Promise<string[]> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  const lines = Buffer.concat(chunks).toString("utf8").split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines.length < n) throw new Error(`expected ${n} line(s) on stdin, got ${lines.length}`);
  return lines.slice(0, n);
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
