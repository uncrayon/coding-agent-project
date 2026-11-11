// P0-A's live client and recording proxy (docs/M5.2-PLAN.md §5 "P0 rows", rows L1 to L6). A
// library that m52-probe.mjs imports; it has no CLI and reads no environment variable that could
// point it elsewhere. Production endpoints are fixed to https://auth.openai.com and
// https://api.openai.com; only the constructor's `testOrigin` (a loopback http origin, the fake)
// replaces them.
//
// Every token stays inside createLiveClient's closure. Callers get grant handles ({ id }) and
// facts: names, booleans, counts, lengths. The one file written is registration.json (the issued
// client id and the host id, neither a credential) in `registrationDir`.
import { execFile } from "node:child_process";
import { createHash, createPublicKey, randomBytes, randomUUID, timingSafeEqual, verify as verifySignature } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { homedir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { crc32, deflateSync, zstdCompressSync } from "node:zlib";

export const PRODUCTION = Object.freeze({ issuer: "https://auth.openai.com", api: "https://api.openai.com" });
export const RESOURCE = "https://api.openai.com/v1";
export const SCOPES = Object.freeze(["openid", "profile", "email", "offline_access", "resource.invoke", "chatgpt.tokens.use.direct"]);
export const PLAN_SCOPE = "chatgpt.tokens.use.direct";
export const DYNAMIC_CLIENT_ID = "dynamic_agent_client";
export const AGENT_NAME = "Alethio";
export const USER_AGENT = "Alethio/m52-probe";
export const SPEND_CAP = 23;
export const MODELS_CAP = 2;
export const DEFAULT_REGISTRATION_DIR = join(homedir(), "Library", "Application Support", "dev.alethio.m52-registration");
/** §1.8's draft rules, before L3 replaces them. */
export const DRAFT_RULES = Object.freeze({
  strip: [
    "max_output_tokens", "temperature", "top_p", "top_logprobs", "metadata", "max_tool_calls", "moderation", "multi_agent", "prompt",
    "prompt_cache_retention", "safety_identifier", "truncation", "user", "conversation", "prompt_cache_options", "client_metadata", "service_tier",
  ],
  dropToolTypes: ["image_generation", "tool_search", "file_search", "code_interpreter", "computer_use_preview", "mcp", "programmatic_tool_calling"],
  dropInputItems: ["configuration_update"],
  headers: ["content-type", "accept"],
});
export const TOOL_NAMESPACE = "alethio";

const ISSUED_ID = /^oaiapp_[A-Za-z0-9_-]{1,128}$/;
const UUID_HOST = /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SLUG = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const ID_TOKEN_ALGS = { RS256: { kty: "RSA" }, ES256: { kty: "EC", crv: "P-256", dsaEncoding: "ieee-p1363" } };
const CLOCK_SKEW_S = 5;
const MIB = 1024 * 1024;

export class ProbeError extends Error {
  constructor(code, facts = {}) {
    super(code);
    this.code = code;
    this.facts = facts;
  }
}

const rand = (n = 32) => randomBytes(n).toString("base64url");
const s256 = (v) => createHash("sha256").update(v).digest();
const keysOf = (o) => (o && typeof o === "object" && !Array.isArray(o) ? Object.keys(o).sort() : []);
/** An upstream code or param, kept only when it looks like a name. */
const safeName = (v) => (v === undefined || v === null ? null : typeof v === "string" && /^[A-Za-z0-9_.:\-[\]]{1,100}$/.test(v) ? v : "other");

/** Production pins, or the test-only override's one loopback origin. */
export function pinsFor(testOrigin = null) {
  if (testOrigin === null) {
    return Object.freeze({ ...PRODUCTION, origins: [PRODUCTION.issuer, PRODUCTION.api], hosts: ["auth.openai.com", "api.openai.com"], test: false });
  }
  let u;
  try {
    u = new URL(testOrigin);
  } catch {
    throw new ProbeError("test_origin_refused");
  }
  if (u.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(u.hostname) || u.origin !== String(testOrigin).replace(/\/$/, "")) {
    throw new ProbeError("test_origin_refused");
  }
  return Object.freeze({ issuer: u.origin, api: u.origin, origins: [u.origin], hosts: [u.host], test: true });
}

/** The first environment setting that would send a production call through a proxy or a CA it names. */
export function productionEnvRefusal(env) {
  if (env.NODE_USE_ENV_PROXY && env.NODE_USE_ENV_PROXY !== "0") return "NODE_USE_ENV_PROXY";
  if (/--use-env-proxy|--use-openssl-ca/.test(env.NODE_OPTIONS ?? "")) return "NODE_OPTIONS";
  if (env.NODE_EXTRA_CA_CERTS) return "NODE_EXTRA_CA_CERTS";
  if (env.NODE_TLS_REJECT_UNAUTHORIZED === "0") return "NODE_TLS_REJECT_UNAUTHORIZED";
  return null;
}

/** Names and hosts of an OpenID configuration, and the four endpoints the client uses when each is pinned. */
export function checkOpenidConfig(doc, pins) {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return { refused: "not_an_object", issuer: null, keys: [], hosts: {}, foreign: [], revocation_endpoint: false, jwks_uri: false };
  const keys = Object.keys(doc).sort();
  const hosts = {};
  for (const k of keys) {
    if (!(k.endsWith("_endpoint") || k === "jwks_uri") || typeof doc[k] !== "string") continue;
    try {
      hosts[k] = new URL(doc[k]).host;
    } catch {
      hosts[k] = "unparsable";
    }
  }
  const facts = {
    issuer: typeof doc.issuer === "string" ? doc.issuer : null,
    keys,
    hosts,
    foreign: Object.keys(hosts).filter((k) => !pins.hosts.includes(hosts[k])),
    revocation_endpoint: typeof doc.revocation_endpoint === "string",
    jwks_uri: typeof doc.jwks_uri === "string",
  };
  if (doc.issuer !== pins.issuer) return { ...facts, refused: "issuer" };
  const endpoints = {};
  for (const [name, key] of [["authorize", "authorization_endpoint"], ["token", "token_endpoint"], ["revocation", "revocation_endpoint"], ["jwks", "jwks_uri"]]) {
    let u;
    try {
      u = new URL(doc[key]);
    } catch {
      return { ...facts, refused: key };
    }
    if (!pins.origins.includes(u.origin) || u.username || u.password) return { ...facts, refused: key };
    endpoints[name] = u.href;
  }
  return { ...facts, refused: null, endpoints };
}

/** One request to a pinned origin, on its own connection; never follows a redirect. */
function pinnedRequest(pins, { url, method = "GET", headers = {}, body = null, timeoutMs, stream = false }) {
  const u = new URL(url);
  if (!pins.origins.includes(u.origin)) return Promise.reject(new ProbeError("host_refused"));
  const send = u.protocol === "https:" ? httpsRequest : httpRequest;
  const all = { ...headers, ...(body ? { "content-length": String(body.length) } : {}) };
  const sentHeaders = Object.keys(all).map((h) => h.toLowerCase()).sort();
  return new Promise((resolve, reject) => {
    let timedOut = false;
    const fail = (e) => {
      clearTimeout(timer);
      const code = typeof e?.code === "string" ? e.code : "";
      const transport = timedOut ? "timeout" : ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH"].includes(code) ? "connect" : /CERT|SSL|TLS/.test(code) ? "tls" : "reset";
      reject(new ProbeError("transport", { transport }));
    };
    const req = send(u, { method, headers: all, agent: false }, (res) => {
      const status = res.statusCode;
      if (status >= 300 && status < 400) {
        clearTimeout(timer);
        res.destroy();
        return resolve({ status, redirect: true, sentHeaders });
      }
      if (stream) {
        clearTimeout(timer);
        return resolve({ status, headers: res.headers, res, sentHeaders });
      }
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        clearTimeout(timer);
        resolve({ status, headers: res.headers, body: Buffer.concat(chunks), sentHeaders });
      });
      res.on("error", fail);
      res.on("close", () => res.complete || fail(new Error("aborted")));
    });
    const timer = setTimeout(() => {
      timedOut = true;
      req.destroy();
    }, timeoutMs);
    req.on("error", fail);
    req.end(body ?? undefined);
  });
}

/** `error` as a string (OAuth), `error.code` (API) or a top-level `code`. */
function errorCode(json) {
  if (!json || typeof json !== "object") return null;
  if (typeof json.error === "string") return safeName(json.error);
  return safeName(json.error?.code ?? json.code ?? null);
}

/** Unix seconds from a number (seconds or milliseconds) or a date string, with the format seen. */
function parseTime(v) {
  if (typeof v === "number" && Number.isFinite(v)) return v > 1e12 ? { at: Math.floor(v / 1000), format: "unix_ms" } : { at: Math.floor(v), format: "unix_seconds" };
  if (typeof v === "string" && /^\d+$/.test(v)) return parseTime(Number(v));
  if (typeof v === "string" && !Number.isNaN(Date.parse(v))) return { at: Math.floor(Date.parse(v) / 1000), format: "date_string" };
  return v === undefined || v === null ? null : { at: null, format: "other" };
}

function sseWatcher() {
  const decoder = new StringDecoder("utf8");
  let buf = "";
  let terminal = null;
  let code = null;
  const line = (l) => {
    if (!l.startsWith("data:")) return;
    const m = /"type"\s*:\s*"(response\.(?:completed|failed|incomplete))"/.exec(l.slice(0, 200));
    if (!m) return;
    terminal = m[1];
    if (terminal !== "response.failed") return;
    try {
      code = safeName(JSON.parse(l.slice(5)).response?.error?.code ?? null);
    } catch {
      code = "unparsable";
    }
  };
  return {
    push(chunk) {
      buf += decoder.write(chunk);
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        line(buf.slice(0, i).replace(/\r$/, ""));
        buf = buf.slice(i + 1);
      }
    },
    facts: () => ({ terminal, stream_error_code: code }),
  };
}

function idTokenFacts(token, { jwks, issuer, clientId, nonce, nowSec }) {
  const parts = typeof token === "string" ? token.split(".") : [];
  if (parts.length !== 3) return { alg: null, azp: false, aud: null, reason: "malformed" };
  let header;
  let claims;
  try {
    header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return { alg: null, azp: false, aud: null, reason: "malformed" };
  }
  const facts = { alg: safeName(header?.alg), azp: claims?.azp !== undefined, aud: Array.isArray(claims?.aud) ? "array" : typeof claims?.aud === "string" ? "string" : "other" };
  const spec = Object.hasOwn(ID_TOKEN_ALGS, header?.alg) ? ID_TOKEN_ALGS[header.alg] : null;
  if (!spec) return { ...facts, reason: "alg_refused" };
  const candidates = (jwks?.keys ?? []).filter((k) => k?.kty === spec.kty && (spec.crv === undefined || k.crv === spec.crv) && (k.alg === undefined || k.alg === header.alg) && (k.use === undefined || k.use === "sig"));
  const jwk = header.kid !== undefined ? candidates.find((k) => k.kid === header.kid) : candidates.length === 1 ? candidates[0] : undefined;
  if (!jwk) return { ...facts, reason: "unknown_kid" };
  let ok = false;
  try {
    const key = createPublicKey({ key: jwk, format: "jwk" });
    ok = verifySignature("sha256", Buffer.from(`${parts[0]}.${parts[1]}`), spec.dsaEncoding ? { key, dsaEncoding: spec.dsaEncoding } : key, Buffer.from(parts[2], "base64url"));
  } catch {
    ok = false;
  }
  if (!ok) return { ...facts, reason: "bad_signature" };
  if (claims.iss !== issuer) return { ...facts, reason: "iss" };
  if (!(claims.aud === clientId || (Array.isArray(claims.aud) && claims.aud.includes(clientId)))) return { ...facts, reason: "aud" };
  if (claims.azp !== undefined && claims.azp !== clientId) return { ...facts, reason: "azp" };
  if (claims.nonce !== nonce) return { ...facts, reason: "nonce" };
  if (typeof claims.exp !== "number" || claims.exp + CLOCK_SKEW_S < nowSec) return { ...facts, reason: "expired" };
  if (typeof claims.sub !== "string" || !claims.sub) return { ...facts, reason: "no_sub" };
  return { ...facts, reason: null, sub: claims.sub };
}

function readRegistration(dir) {
  let raw;
  try {
    raw = readFileSync(join(dir, "registration.json"), "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw new ProbeError("registration_unreadable");
  }
  let r;
  try {
    r = JSON.parse(raw);
  } catch {
    throw new ProbeError("registration_unreadable");
  }
  const okKeys = keysOf(r).every((k) => k === "client_id" || k === "host_id");
  if (!okKeys || !UUID_HOST.test(r.host_id ?? "") || !(r.client_id === null || ISSUED_ID.test(r.client_id ?? ""))) throw new ProbeError("registration_unreadable");
  return r;
}

function writeRegistration(dir, reg) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const tmp = join(dir, `.registration.json.${process.pid}.tmp`);
  writeFileSync(tmp, `${JSON.stringify({ client_id: reg.client_id, host_id: reg.host_id }, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, join(dir, "registration.json"));
}

function listenCallback(port, state) {
  return new Promise((resolve, reject) => {
    let settle;
    let settled = false;
    const result = new Promise((ok) => (settle = ok));
    const server = createServer((req, res) => {
      const u = new URL(req.url, "http://127.0.0.1");
      if (req.method !== "GET" || u.pathname !== "/auth/callback") return res.writeHead(404).end();
      const q = u.searchParams;
      if (settled || q.get("state") !== state || (!q.get("code") && !q.get("error"))) return res.writeHead(400, { "content-type": "text/plain" }).end("Not this sign-in.");
      settled = true;
      const error = q.get("error");
      res.writeHead(error ? 400 : 200, { "content-type": "text/plain; charset=utf-8", connection: "close" });
      res.end(error ? "Alethio's probe was not connected. You can close this window." : "Alethio's probe is connected. You can close this window.", () =>
        settle({ error: error ? safeName(error) : null, code: q.get("code"), client_id: q.get("client_id") }),
      );
    });
    server.once("error", (e) => reject(e.code === "EADDRINUSE" ? new ProbeError("port_busy") : new ProbeError("listen_failed")));
    server.listen(port, "127.0.0.1", () =>
      resolve({
        port: server.address().port,
        result,
        close: () => {
          server.close();
          server.closeAllConnections();
        },
      }),
    );
  });
}

function waitCallback(result, ms, signal) {
  return new Promise((resolve) => {
    let timer;
    const onAbort = () => done({ none: "cancelled" });
    const done = (v) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(v);
    };
    if (signal?.aborted) return done({ none: "cancelled" });
    timer = setTimeout(() => done({ none: "deadline" }), ms);
    signal?.addEventListener("abort", onAbort, { once: true });
    result.then(done);
  });
}

/** Opens the system browser; the URL holds no credential. */
export const openInBrowser = (url) =>
  new Promise((ok, fail) => execFile("/usr/bin/open", [url], (e) => (e ? fail(new ProbeError("opener_failed")) : ok())));

/**
 * The live client. Grants live in this closure only. `testOrigin` is the test-only override that
 * points every call at the fake.
 */
export function createLiveClient({
  testOrigin = null,
  registrationDir = DEFAULT_REGISTRATION_DIR,
  opener = openInBrowser,
  deadlineMs = 600_000,
  timeoutMs = 30_000,
  fallbackPort = 1455,
  spendCap = SPEND_CAP,
  modelsCap = MODELS_CAP,
  now = Date.now,
  log = () => {},
  env = process.env,
} = {}) {
  const pins = pinsFor(testOrigin);
  if (!pins.test) {
    const bad = productionEnvRefusal(env);
    if (bad) throw new ProbeError("env_refused", { name: bad });
  }
  const nowSec = () => Math.floor(now() / 1000);
  const grants = new Map();
  const registrations = new Map();
  const spent = { responses: 0, models: 0, reached: false };
  let nextGrant = 1;
  let config = null;
  let jwks = null;
  let modelsCache = null;

  async function getJson(url) {
    const r = await pinnedRequest(pins, { url, headers: { accept: "application/json", "user-agent": USER_AGENT }, timeoutMs });
    if (r.redirect) throw new ProbeError("redirect_refused", { status: r.status });
    if (r.status !== 200) throw new ProbeError("http_status", { status: r.status });
    try {
      return JSON.parse(r.body.toString("utf8"));
    } catch {
      throw new ProbeError("unparsable");
    }
  }

  const publicConfig = (c) => ({ issuer: c.issuer, openid_config_keys: c.keys, endpoint_hosts: c.hosts, foreign_endpoints: c.foreign, revocation_endpoint: c.revocation_endpoint, jwks_uri: c.jwks_uri });

  async function discoverConfig() {
    if (config) return config;
    const checked = checkOpenidConfig(await getJson(`${pins.issuer}/.well-known/openid-configuration`), pins);
    if (checked.refused) throw new ProbeError("config_refused", { ...publicConfig(checked), refused: checked.refused });
    config = checked;
    return config;
  }

  async function loadJwks() {
    const doc = await getJson(config.endpoints.jwks);
    if (!Array.isArray(doc?.keys)) throw new ProbeError("jwks_unparsable");
    jwks = doc;
  }

  function registration(name) {
    if (registrations.has(name)) return registrations.get(name);
    const saved = name === "primary" ? readRegistration(registrationDir) : null;
    const reg = { client_id: saved?.client_id ?? null, host_id: saved?.host_id ?? `urn:uuid:${randomUUID()}`, persist: name === "primary" };
    registrations.set(name, reg);
    return reg;
  }

  function grantOf(handle) {
    const g = grants.get(handle?.id);
    if (!g) throw new ProbeError("unknown_grant");
    return g;
  }

  function addGrant(json, clientId, label) {
    const g = {
      id: `g${nextGrant++}`,
      label,
      client_id: clientId,
      access: typeof json.access_token === "string" ? json.access_token : null,
      refresh: typeof json.refresh_token === "string" ? json.refresh_token : null,
      replaced: null,
      accessExp: nowSec() + (typeof json.expires_in === "number" ? json.expires_in : 3600),
      earliest: parseTime(json.earliest_refresh_at),
      revoked: null,
      subDigest: null,
      refreshes: 0,
    };
    grants.set(g.id, g);
    return g;
  }

  const handleOf = (g) => Object.freeze({ id: g.id });
  const form = (fields) => Buffer.from(new URLSearchParams(fields).toString());
  const formHeaders = { "content-type": "application/x-www-form-urlencoded", accept: "application/json", "user-agent": USER_AGENT };

  async function tokenCall(fields) {
    let r;
    try {
      r = await pinnedRequest(pins, { url: config.endpoints.token, method: "POST", headers: formHeaders, body: form(fields), timeoutMs });
    } catch (e) {
      if (e.code !== "transport") throw e;
      return { ok: false, status: null, code: null, outcome: ["connect", "tls"].includes(e.facts.transport) ? "not_sent" : "unknown", transport: e.facts.transport };
    }
    if (r.redirect) return { ok: false, status: r.status, code: null, outcome: "redirect_refused", transport: null };
    let json = null;
    try {
      json = JSON.parse(r.body.toString("utf8"));
    } catch {}
    if (r.status !== 200) return { ok: false, status: r.status, code: errorCode(json), outcome: r.status >= 500 ? "unknown" : "refused", transport: null };
    if (!json || typeof json !== "object" || Array.isArray(json)) return { ok: false, status: 200, code: null, outcome: "unparsable", transport: null };
    return { ok: true, status: 200, json, keys: keysOf(json) };
  }

  const failure = (t) => ({ ok: false, status: t.status, code: t.code, outcome: t.outcome, transport: t.transport });

  async function revokeGrant(g) {
    if (g.revoked === "yes") return "yes";
    const token = g.refresh ?? g.access;
    const hint = g.refresh ? "refresh_token" : "access_token";
    if (!token || !config) return (g.revoked = "no");
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const r = await pinnedRequest(pins, { url: config.endpoints.revocation, method: "POST", headers: formHeaders, body: form({ token, token_type_hint: hint, client_id: g.client_id }), timeoutMs });
        g.revoked = r.status === 200 && !r.redirect ? "yes" : "no";
        if (g.revoked === "yes" || (r.status < 500 && !r.redirect)) break;
      } catch {
        g.revoked = "no";
      }
    }
    return g.revoked;
  }

  async function sendPlan(handle, { path, body = null, headers }) {
    const g = grantOf(handle);
    if (g.revoked === "yes" || !g.access) throw new ProbeError("grant_revoked");
    if (g.accessExp <= nowSec()) throw new ProbeError("access_expired");
    const responses = path === "/v1/responses";
    if (responses) {
      if (spent.responses >= spendCap) {
        spent.reached = true;
        throw new ProbeError("spend_cap_reached");
      }
      spent.responses++;
    } else {
      if (spent.models >= modelsCap) throw new ProbeError("models_cap_reached");
      spent.models++;
    }
    return pinnedRequest(pins, {
      url: `${pins.api}${path}`,
      method: body ? "POST" : "GET",
      headers: { ...headers, "accept-encoding": "identity", authorization: `Bearer ${g.access}` },
      body,
      timeoutMs: responses ? Math.max(timeoutMs, 120_000) : timeoutMs,
      stream: responses,
    });
  }

  const client = {
    endpoints: Object.freeze({ issuer: pins.issuer, api: pins.api }),

    /** The OpenID configuration's key names and endpoint hosts; throws `config_refused` with them. */
    async discover() {
      return publicConfig(await discoverConfig());
    },

    /**
     * One sign-in. `registration` "primary" is the dev registration in registrationDir; any other
     * name is a registration in memory with its own host id. `port` "ephemeral" or "fallback".
     */
    async signIn({ registration: name = "primary", port = "ephemeral", signal } = {}) {
      const cfg = await discoverConfig();
      if (!jwks) await loadJwks();
      const reg = registration(name);
      const first = reg.client_id === null;
      const facts = { registration: first ? "new" : "reused", port, callback: "none" };
      const state = rand();
      const nonce = rand();
      const verifier = rand(32);
      const listener = await listenCallback(port === "fallback" ? fallbackPort : 0, state);
      try {
        const redirectUri = `http://127.0.0.1:${listener.port}/auth/callback`;
        if (reg.persist) writeRegistration(registrationDir, reg);
        const url = new URL(cfg.endpoints.authorize);
        const params = {
          client_id: first ? DYNAMIC_CLIENT_ID : reg.client_id,
          ...(first ? { agent_name_hint: AGENT_NAME } : {}),
          ext_agent_host_id: reg.host_id,
          response_type: "code",
          redirect_uri: redirectUri,
          scope: SCOPES.join(" "),
          resource: RESOURCE,
          state,
          nonce,
          code_challenge: s256(verifier).toString("base64url"),
          code_challenge_method: "S256",
        };
        for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
        log(`sign_in browser registration=${facts.registration} port=${port}`);
        try {
          await opener(url.href);
        } catch {
          throw new ProbeError("opener_failed", facts);
        }
        const cb = await waitCallback(listener.result, deadlineMs, signal);
        if (cb.none) throw new ProbeError(cb.none, facts);
        facts.callback = cb.error ? "error" : "arrived";
        facts.callback_client_id = cb.client_id === null ? "absent" : ISSUED_ID.test(cb.client_id) ? "oaiapp_" : "other";
        if (cb.error) throw new ProbeError("callback_error", { ...facts, error: cb.error });
        if (first) {
          if (!ISSUED_ID.test(cb.client_id ?? "")) throw new ProbeError("no_issued_id", facts);
          reg.client_id = cb.client_id;
          if (reg.persist) writeRegistration(registrationDir, reg);
        } else if (cb.client_id !== null && cb.client_id !== reg.client_id) {
          throw new ProbeError("client_id_mismatch", facts);
        }
        facts.registration_saved = reg.persist;
        const t = await tokenCall({ grant_type: "authorization_code", client_id: reg.client_id, code: cb.code, code_verifier: verifier, redirect_uri: redirectUri, resource: RESOURCE });
        if (!t.ok) throw new ProbeError("exchange_refused", { ...facts, ...failure(t) });
        const g = addGrant(t.json, reg.client_id, name);
        facts.grant = g.id;
        facts.token_response_keys = t.keys;
        facts.refresh_token = typeof t.json.refresh_token === "string";
        facts.scopes = typeof t.json.scope === "string" ? t.json.scope.split(/\s+/).filter(Boolean).map(safeName).sort() : [];
        facts.plan_scope = facts.scopes.includes(PLAN_SCOPE);
        const check = () => idTokenFacts(t.json.id_token, { jwks, issuer: pins.issuer, clientId: reg.client_id, nonce, nowSec: nowSec() });
        let v = check();
        if (v.reason === "unknown_kid") {
          await loadJwks();
          v = check();
        }
        facts.id_token = { alg: v.alg, azp: v.azp, aud: v.aud, verifies: v.reason === null };
        if (v.reason) throw new ProbeError("id_token_invalid", { ...facts, reason: v.reason, revoked: await revokeGrant(g) });
        g.subDigest = s256(v.sub);
        return { grant: handleOf(g), facts };
      } finally {
        listener.close();
      }
    },

    /** One refresh_token grant; rotation and earliest_refresh_at compared in memory. */
    async refresh(handle) {
      const g = grantOf(handle);
      const at = nowSec();
      const before = g.earliest?.at ?? null;
      const facts = { early: before !== null && at < before, earliest_before_s: before === null ? null : before - at };
      if (!g.refresh) return { ...facts, ok: false, status: null, code: null, outcome: "no_refresh_token", transport: null };
      const t = await tokenCall({ grant_type: "refresh_token", client_id: g.client_id, refresh_token: g.refresh, resource: RESOURCE });
      if (!t.ok) return { ...facts, ...failure(t) };
      const returned = typeof t.json.refresh_token === "string";
      const rotation = returned ? (t.json.refresh_token === g.refresh ? "same" : "rotates") : null;
      if (rotation === "rotates") {
        g.replaced = g.refresh;
        g.refresh = t.json.refresh_token;
      }
      g.access = typeof t.json.access_token === "string" ? t.json.access_token : null;
      g.accessExp = nowSec() + (typeof t.json.expires_in === "number" ? t.json.expires_in : 3600);
      g.earliest = parseTime(t.json.earliest_refresh_at);
      g.revoked = null;
      g.refreshes++;
      return {
        ...facts,
        ok: true,
        status: 200,
        response_keys: t.keys,
        refresh_token_returned: returned,
        rotation,
        earliest_refresh_at: g.earliest ? { present: true, seconds_ahead: g.earliest.at === null ? null : g.earliest.at - nowSec(), format: g.earliest.format } : { present: false, seconds_ahead: null, format: null },
      };
    },

    /** Sends the refresh token the last refresh replaced. Tokens an accepted replay returns become a grant of their own. */
    async replayReplaced(handle) {
      const g = grantOf(handle);
      if (!g.replaced) throw new ProbeError("nothing_replaced");
      const t = await tokenCall({ grant_type: "refresh_token", client_id: g.client_id, refresh_token: g.replaced, resource: RESOURCE });
      if (t.ok) return { replay: "accepted", status: 200, code: null, grant: handleOf(addGrant(t.json, g.client_id, `${g.label}-replay`)) };
      return { replay: t.outcome === "refused" ? "refused" : "unknown", status: t.status, code: t.code, grant: null };
    },

    /** One upstream GET /v1/models; its body is cached for the proxy. */
    async models(handle) {
      const r = await sendPlan(handle, { path: "/v1/models", headers: { accept: "application/json", "user-agent": USER_AGENT } });
      if (r.redirect) return { status: r.status, redirect_refused: true };
      let json = null;
      try {
        json = JSON.parse(r.body.toString("utf8"));
      } catch {}
      if (r.status !== 200) return { status: r.status, error_code: errorCode(json) };
      if (json && typeof json === "object") modelsCache = r.body;
      const list = Array.isArray(json?.models) ? json.models : [];
      const listed = list.filter((m) => m?.visibility === "list");
      return {
        status: 200,
        top_keys: keysOf(json),
        entry_keys: [...new Set(list.flatMap(keysOf))].sort(),
        listed_count: listed.length,
        total_count: list.length,
        models: listed.map((m) => ({
          slug: typeof m.slug === "string" && SLUG.test(m.slug) ? m.slug : "invalid",
          keys: keysOf(m),
          numbers: Object.fromEntries(Object.entries(m).filter(([, v]) => typeof v === "number" && Number.isFinite(v))),
        })),
      };
    },

    cachedModels: () => modelsCache,

    /** One upstream POST /v1/responses, counted against the cap; the caller reads the stream. */
    sendResponses: (handle, body, headers) => sendPlan(handle, { path: "/v1/responses", body, headers }),

    revoke: (handle) => revokeGrant(grantOf(handle)),

    /** Revokes every grant not yet revoked; reports each grant once. */
    async revokeAll() {
      const out = [];
      for (const g of grants.values()) {
        const revoked = await revokeGrant(g);
        log(`grant=${g.id} revoked=${revoked}`);
        out.push({ grant: g.id, revoked });
      }
      return out;
    },

    forgetRegistration(name) {
      const reg = registration(name);
      if (reg.persist) throw new ProbeError("primary_is_kept");
      reg.client_id = null;
    },

    sameAccount(a, b) {
      const x = grantOf(a).subDigest;
      const y = grantOf(b).subDigest;
      return x && y ? (timingSafeEqual(x, y) ? "same" : "differs") : "unknown";
    },

    grantFacts(handle) {
      const g = grantOf(handle);
      return { grant: g.id, registration: g.label, revoked: g.revoked, refreshes: g.refreshes, access_expires_in_s: g.accessExp - nowSec() };
    },

    spend: () => ({ responses_used: spent.responses, responses_cap: spendCap, models_used: spent.models, models_cap: modelsCap, spend_cap_reached: spent.reached }),
  };
  return Object.freeze(client);
}

/**
 * Revokes every grant the client holds when `fn` returns, throws, or the process gets SIGINT or
 * SIGTERM (then exits 130 or 143). Resolves `{ value, revocations }`; a throw carries
 * `revocations` on the error.
 */
export async function withGrants(client, fn) {
  let signalled = false;
  const onSignal = (sig) => {
    if (signalled) return;
    signalled = true;
    client.revokeAll().finally(() => process.exit(sig === "SIGINT" ? 130 : 143));
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    const value = await fn(client);
    return { value, revocations: await client.revokeAll() };
  } catch (e) {
    const err = e instanceof Error ? e : new Error(String(e));
    err.revocations = await client.revokeAll();
    throw err;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

/** §1.8's shaping with the draft rules, plus L3's one-change overrides. Pure. */
export function shapeDraft(body, { remove = {}, restore = null, toolShape = null } = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { refusal: "body" };
  if (body.stream !== true) return { refusal: "stream" };
  if (body.previous_response_id !== undefined) return { refusal: "previous_response_id" };
  if (body.background === true) return { refusal: "background" };
  const out = { ...body, store: false };
  if (out.background === false) delete out.background;
  const dropped_fields = DRAFT_RULES.strip.filter((k) => k !== restore && Object.hasOwn(out, k));
  for (const k of dropped_fields) delete out[k];
  const dropped_items = [];
  if (Array.isArray(out.input)) {
    out.input = out.input
      .filter((it) => {
        const drop = DRAFT_RULES.dropInputItems.includes(it?.type) && it.type !== restore;
        if (drop) dropped_items.push(it.type);
        return !drop;
      })
      .map((it) => (it?.role === "system" && (it.type === undefined || it.type === "message") ? { ...it, role: "developer" } : it));
  }
  const dropped_tools = [];
  if (Array.isArray(out.tools)) {
    out.tools = out.tools.filter((t) => {
      const drop = DRAFT_RULES.dropToolTypes.includes(t?.type) && t.type !== restore;
      if (drop) dropped_tools.push(t.type);
      return !drop;
    });
    if (dropped_tools.length && out.tools.length === 0 && out.tool_choice === "required") return { refusal: `tools.${dropped_tools[0]}` };
    if (out.tool_choice && typeof out.tool_choice === "object" && dropped_tools.includes(out.tool_choice.type)) out.tool_choice = "auto";
  }
  if (remove.field) delete out[remove.field];
  if (remove.tool && Array.isArray(out.tools)) out.tools = out.tools.filter((t) => t?.type !== remove.tool && t?.name !== remove.tool);
  const bare = Array.isArray(out.tools) ? out.tools.filter((t) => t?.type === "function" || t?.type === "custom") : [];
  let tool_shape = "as_sent";
  if (toolShape && bare.length) {
    const rest = out.tools.filter((t) => !bare.includes(t));
    if (toolShape === "namespace") {
      out.tools = [...rest, { type: "namespace", name: TOOL_NAMESPACE, description: "The coding agent's tools.", tools: bare }];
    } else {
      const input = Array.isArray(out.input) ? out.input : typeof out.input === "string" ? [{ role: "user", content: out.input }] : [];
      out.input = [{ type: "additional_tools", role: "developer", tools: bare }, ...input];
      if (rest.length) out.tools = rest;
      else delete out.tools;
    }
    const names = new Set(bare.map((t) => t.name));
    if (out.tool_choice && typeof out.tool_choice === "object" && names.has(out.tool_choice.name)) out.tool_choice = "auto";
    tool_shape = toolShape;
  }
  return { refusal: null, body: out, dropped_fields, dropped_tools, dropped_items, tool_shape, bare_tools: bare.length };
}

/** The application headers the plan route forwards, with L3's one-change overrides. */
export function planHeaders(inbound, { remove = {}, restore = null } = {}) {
  const allow = new Set([...DRAFT_RULES.headers, "user-agent", ...(restore ? [restore.toLowerCase()] : [])]);
  if (remove.header) allow.delete(remove.header.toLowerCase());
  const out = {};
  for (const name of allow) if (name !== "user-agent" && typeof inbound[name] === "string") out[name] = inbound[name];
  if (allow.has("content-type")) out["content-type"] ??= "application/json";
  if (allow.has("user-agent")) out["user-agent"] = USER_AGENT;
  return out;
}

const describeTools = (tools) => (Array.isArray(tools) ? tools : []).flatMap((t) => [t?.type ?? "(none)", ...(Array.isArray(t?.tools) ? describeTools(t.tools).map((x) => `${t.type}/${x}`) : [])]);
const alethioError = (res, status, code, extra = {}) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { type: "alethio_plan", code, message: "refused by the probe's proxy", ...extra } }));
};

/**
 * The recording proxy of L3. 127.0.0.1 only, under a random path prefix; answers only
 * `POST <prefix>/v1/responses` (shaped, forwarded with the grant's bearer, counted against the
 * cap) and `GET <prefix>/v1/models` (from the client's cached L2 list, no upstream call).
 * `setOverrides` applies one L3 retry rule to every later request.
 */
export async function startRecordingProxy(client, grant, { prefix = `/p${rand(12)}`, overrides = null } = {}) {
  const records = [];
  let current = overrides ?? {};
  let n = 0;

  async function serve(req, res, rec) {
    const url = new URL(req.url, "http://127.0.0.1");
    rec.route = req.method === "POST" && url.pathname === `${prefix}/v1/responses` ? "responses" : req.method === "GET" && url.pathname === `${prefix}/v1/models` ? "models" : null;
    if (!rec.route) {
      req.resume();
      rec.status = 404;
      return alethioError(res, 404, "not_found");
    }
    if (rec.route === "models") {
      const cached = client.cachedModels();
      rec.status = cached ? 200 : 503;
      if (!cached) return alethioError(res, 503, "models_not_listed");
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(cached);
    }
    const enc = req.headers["content-encoding"];
    if (enc && enc !== "identity") {
      req.resume();
      rec.status = 415;
      rec.local = "encoded_body_unsupported";
      return alethioError(res, 415, "encoded_body_unsupported");
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      rec.status = 400;
      rec.local = "invalid_json";
      return alethioError(res, 400, "invalid_json");
    }
    rec.received_keys = keysOf(body);
    rec.overrides = Object.keys(current).length ? JSON.parse(JSON.stringify(current)) : null;
    const shaped = shapeDraft(body, current);
    if (shaped.refusal) {
      rec.status = 400;
      rec.local = `unsupported:${shaped.refusal}`;
      return alethioError(res, 400, rec.local);
    }
    const sent = shaped.body;
    const buf = Buffer.from(JSON.stringify(sent));
    Object.assign(rec, {
      keys: keysOf(sent),
      tool_types: describeTools(sent.tools),
      input_types: [...new Set((Array.isArray(sent.input) ? sent.input : []).map((i) => i?.type ?? (i?.role ? "message" : "(none)")))].sort(),
      tool_shape: shaped.tool_shape,
      bare_tools: shaped.bare_tools,
      dropped_fields: shaped.dropped_fields,
      dropped_tools: shaped.dropped_tools,
      dropped_items: shaped.dropped_items,
      body_bytes: buf.length,
    });
    let up;
    try {
      up = await client.sendResponses(grant, buf, planHeaders(req.headers, current));
    } catch (e) {
      const status = e.code === "spend_cap_reached" ? 429 : e.code === "transport" ? 502 : 503;
      rec.status = status;
      rec.local = e.code === "transport" ? `transport_${e.facts.transport}` : e.code;
      return alethioError(res, status, rec.local);
    }
    rec.headers_sent = up.sentHeaders;
    rec.status = up.status;
    if (up.redirect) {
      rec.accepted = false;
      rec.redirect_refused = true;
      return alethioError(res, 502, "upstream_redirect");
    }
    if (up.status < 200 || up.status >= 300) {
      const errChunks = [];
      let size = 0;
      for await (const c of up.res) if ((size += c.length) <= 65536) errChunks.push(c);
      let json = null;
      try {
        json = JSON.parse(Buffer.concat(errChunks).toString("utf8"));
      } catch {}
      rec.accepted = false;
      rec.error_code = errorCode(json);
      rec.error_param = safeName(json?.error?.param ?? null);
      rec.detail_body = json !== null && typeof json === "object" && json.detail !== undefined;
      return alethioError(res, up.status === 401 ? 503 : up.status, rec.error_code, { param: rec.error_param });
    }
    rec.accepted = true;
    const watch = sseWatcher();
    const passHeaders = Object.fromEntries(["content-type", "cache-control"].filter((h) => up.headers[h] !== undefined).map((h) => [h, up.headers[h]]));
    res.writeHead(up.status, passHeaders);
    for await (const c of up.res) {
      watch.push(c);
      res.write(c);
    }
    Object.assign(rec, watch.facts());
    res.end();
  }

  const server = createServer((req, res) => {
    const rec = { n: ++n, method: req.method };
    records.push(rec);
    serve(req, res, rec).catch(() => {
      rec.local ??= "proxy_error";
      if (!res.headersSent) alethioError(res, 502, "proxy_error");
      else res.destroy();
    });
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}${prefix}`,
    port,
    prefix,
    records,
    setOverrides: (o) => {
      current = o ?? {};
    },
    spend: () => client.spend(),
    close: () =>
      new Promise((ok) => {
        server.closeAllConnections();
        server.close(() => ok());
      }),
  };
}

/** L3's outcomes from the proxy's records. */
export function l3Outcomes(records) {
  const sent = records.filter((r) => r.route === "responses" && !r.local && r.status !== undefined);
  const ok = sent.filter((r) => r.accepted);
  const has = (r, types) => types.some((t) => r.tool_types.includes(t));
  const WEB = ["web_search", "web_search_preview"];
  const bareAsSent = sent.filter((r) => r.tool_shape === "as_sent" && r.bare_tools > 0);
  const withKey = sent.filter((r) => r.keys.includes("prompt_cache_key"));
  const replays = sent.filter((r) => r.input_types.includes("reasoning"));
  return {
    allow: [...new Set(ok.flatMap((r) => r.keys))].sort(),
    needs: [...new Set(ok.map((r) => r.overrides?.restore).filter(Boolean))].sort(),
    refused_params: [...new Set(sent.filter((r) => !r.accepted).map((r) => r.error_param ?? r.error_code ?? `status_${r.status}`))].sort(),
    web_search: ok.some((r) => has(r, WEB)) ? "keep" : sent.some((r) => has(r, WEB)) ? "drop" : "unexercised",
    largest_accepted_body: ok.length ? Math.max(...ok.map((r) => r.body_bytes)) : null,
    top_level_function_tools: bareAsSent.some((r) => r.accepted)
      ? "accepted"
      : ok.some((r) => r.tool_shape === "namespace")
        ? "needs_namespace"
        : ok.some((r) => r.tool_shape === "additional_tools")
          ? "needs_additional_tools"
          : bareAsSent.length
            ? "refused"
            : "unexercised",
    prompt_cache_key: withKey.some((r) => r.accepted) ? "accepted" : withKey.some((r) => r.error_param === "prompt_cache_key") ? "rejected" : withKey.length ? "undecided" : "not_sent",
    reasoning_replay: replays.some((r) => r.accepted) ? "works" : replays.length ? "fails" : "unexercised",
    upstream_calls: sent.length,
    retries: sent.filter((r) => r.overrides?.remove || r.overrides?.restore).length,
    tool_shape_retries: sent.filter((r) => r.tool_shape !== "as_sent").length,
  };
}

function png(side) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(side, 0);
  ihdr.writeUInt32BE(side, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc(side * (1 + side * 3), 96);
  for (let y = 0; y < side; y++) raw[y * (1 + side * 3)] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw, { level: 0 })), chunk("IEND", Buffer.alloc(0))]);
}

/**
 * L4's body: Pi-shaped, at least `targetBytes`, its bulk one stored (uncompressed) flat-grey PNG
 * as an input_image data URL with detail low. The image is byte-heavy but its zstd encoding is
 * small, so a refused zstd attempt means the plan refuses the encoding, not that the encoded
 * body is still too large.
 */
export function l4Body(model, targetBytes = 1.5 * MIB) {
  const make = (side) =>
    Buffer.from(
      JSON.stringify({
        model,
        instructions: "You are a coding agent's probe. Answer in one word.",
        input: [{ role: "user", content: [{ type: "input_text", text: "What colour is this image?" }, { type: "input_image", image_url: `data:image/png;base64,${png(side).toString("base64")}`, detail: "low" }] }],
        stream: true,
        store: false,
      }),
    );
  let side = Math.floor(Math.sqrt(targetBytes / 4));
  let body = make(side);
  while (body.length < targetBytes) body = make(++side);
  return body;
}

const isSizeRefusal = (a) => a.status === 413 || /too_large|too_long|size|payload|bytes/i.test(a.error_code ?? "") || /size|bytes|body|payload/i.test(a.error_param ?? "");

/** L1: one sign-in on an ephemeral port, then on the fallback port if refused and asked for. */
export async function rowL1(client, { retryOn1455 = false, signal } = {}) {
  let config;
  try {
    config = await client.discover();
  } catch (e) {
    return { sign_in: e.code, ...e.facts, grant: null };
  }
  const attempt = (port) =>
    client.signIn({ port, signal }).then(
      (r) => ({ ok: true, ...r }),
      (e) => {
        if (!(e instanceof ProbeError)) throw e;
        return { ok: false, code: e.code, facts: e.facts };
      },
    );
  const portRefused = (a) => !a.ok && ["deadline", "cancelled", "callback_error"].includes(a.code);
  let a = await attempt("ephemeral");
  const registration = a.facts.registration;
  if (!registration) return { ...config, sign_in: a.code, grant: null };
  const out = {
    ...config,
    registration,
    ephemeral_port: registration === "reused" ? "not_measured" : portRefused(a) ? "refused" : "accepted",
    ephemeral_refused_by: portRefused(a) ? (a.code === "callback_error" ? `callback_error:${a.facts.error}` : a.code) : null,
    port_1455: "not_tried",
  };
  if (portRefused(a) && registration === "new" && retryOn1455) {
    a = await attempt("fallback");
    out.port_1455 = portRefused(a) ? "refused" : "accepted";
  }
  const f = a.facts;
  return {
    ...out,
    first_callback_port: out.ephemeral_port === "accepted" ? "ephemeral" : out.port_1455 === "accepted" ? 1455 : null,
    sign_in: a.ok ? "ok" : a.code,
    issued_id: registration === "reused" ? "reused" : f.callback_client_id === "oaiapp_" ? "oaiapp_" : f.callback === "arrived" ? "missing" : null,
    registration_saved: f.registration_saved ?? false,
    scopes: f.scopes ?? [],
    plan_scope: f.plan_scope ?? false,
    token_response_keys: f.token_response_keys ?? [],
    refresh_token: f.refresh_token ?? false,
    id_token_alg: f.id_token?.alg ?? null,
    id_token_azp: f.id_token?.azp ?? null,
    id_token_aud: f.id_token?.aud ?? null,
    id_token_verifies: f.id_token?.verifies ?? false,
    id_token_refused: a.ok ? null : (f.reason ?? null),
    revoked: f.revoked ?? null,
    grant: a.ok ? a.grant : null,
  };
}

/** L2: one models call. */
export const rowL2 = (client, grant) => client.models(grant);

/** L4: the 1.5 MiB body plain, then zstd if the plain one is refused for its size. */
export async function rowL4(client, grant, { model, targetBytes = 1.5 * MIB } = {}) {
  const plain = l4Body(model, targetBytes);
  const attempts = [];
  const send = async (body, encoding) => {
    const a = { encoding: encoding ?? "identity", body_bytes: body.length, status: null, error_code: null, error_param: null, terminal: null };
    attempts.push(a);
    const up = await client.sendResponses(grant, body, { "content-type": "application/json", accept: "text/event-stream", "user-agent": USER_AGENT, ...(encoding ? { "content-encoding": encoding } : {}) });
    a.status = up.status;
    if (up.redirect) return a;
    const chunks = [];
    const watch = sseWatcher();
    for await (const c of up.res) {
      if (up.status >= 200 && up.status < 300) watch.push(c);
      else chunks.push(c);
    }
    if (up.status >= 200 && up.status < 300) {
      a.terminal = watch.facts().terminal;
      return a;
    }
    let json = null;
    try {
      json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {}
    a.error_code = errorCode(json);
    a.error_param = safeName(json?.error?.param ?? null);
    return a;
  };
  const accepted = (a) => a.status >= 200 && a.status < 300;
  const other = (a) => `other_refusal ${a.error_code ?? `status_${a.status}`}`;
  try {
    const first = await send(plain, null);
    if (accepted(first)) return { outcome: "plain_ok", attempts };
    if (!isSizeRefusal(first)) return { outcome: other(first), attempts };
    const second = await send(zstdCompressSync(plain), "zstd");
    if (accepted(second)) return { outcome: "zstd_ok", attempts };
    return { outcome: isSizeRefusal(second) ? "both_refused" : other(second), attempts };
  } catch (e) {
    if (!(e instanceof ProbeError)) throw e;
    return { outcome: e.code === "transport" ? `transport_${e.facts.transport}` : e.code, attempts };
  }
}

/** L5's first part: one refresh, before any earliest_refresh_at. */
export const rowL5Refresh = (client, grant) => client.refresh(grant);

/** L5's replay, after L6: a refresh, a replay of the token it replaced, and a refresh with the new one. */
export async function rowL5Replay(client, grant) {
  const first = await client.refresh(grant);
  if (!first.ok) return { refresh: first, replay: "not_run", replay_status: null, replay_code: null, new_token: "not_checked", new_token_code: null, token_calls: 1 };
  const replay = await client.replayReplaced(grant);
  const after = await client.refresh(grant);
  return {
    refresh: first,
    replay: replay.replay,
    replay_status: replay.status,
    replay_code: replay.code,
    new_token: after.ok ? "still_valid" : after.outcome === "refused" ? "invalidated" : "unknown",
    new_token_code: after.ok ? null : after.code,
    token_calls: 3,
  };
}

/**
 * L6: a second registration from a second host id, its models call, a refresh of the first grant;
 * then the second registration forgotten and registered again from the same host id. Every grant
 * L6 made is revoked before it returns; the first grant stays for L5's replay.
 */
export async function rowL6(client, firstGrant, { port = "ephemeral", signal } = {}) {
  const attempt = () =>
    client.signIn({ registration: "second-node", port, signal }).then(
      (r) => ({ ok: true, ...r }),
      (e) => {
        if (!(e instanceof ProbeError)) throw e;
        return { ok: false, code: e.code, facts: e.facts };
      },
    );
  const state = (r) => (r.ok ? "still_valid" : r.outcome === "refused" ? "invalidated" : "unknown");
  const second = await attempt();
  if (!second.ok) return { second_sign_in: second.code, revocations: [] };
  const models = await client.models(second.grant).catch((e) => ({ status: null, error_code: e.code }));
  const firstAfterSecond = await client.refresh(firstGrant);
  const secondRevoked = await client.revoke(second.grant);
  client.forgetRegistration("second-node");
  const third = await attempt();
  const out = {
    second_sign_in: "ok",
    second_registration: second.facts.registration,
    second_models: { status: models.status, listed_count: models.listed_count ?? null },
    first_grant: state(firstAfterSecond),
    first_grant_code: firstAfterSecond.ok ? null : firstAfterSecond.code,
    sub_across_clients: client.sameAccount(firstGrant, second.grant),
    same_host_reregistration: third.ok ? "accepted" : ["deadline", "cancelled", "callback_error", "exchange_refused", "no_issued_id"].includes(third.code) ? "refused" : third.code,
    third_registration: third.facts.registration,
  };
  if (third.ok) {
    const firstAfterThird = await client.refresh(firstGrant);
    const secondAfterRevoke = await client.refresh(second.grant);
    out.first_grant_after_reregistration = state(firstAfterThird);
    out.second_grant_after_revoke = state(secondAfterRevoke);
    out.sub_after_reregistration = client.sameAccount(firstGrant, third.grant);
  }
  const revocations = [{ grant: second.grant.id, revoked: await client.revoke(second.grant) }];
  if (secondRevoked !== "yes") revocations[0].first_attempt = secondRevoked;
  if (third.ok) revocations.push({ grant: third.grant.id, revoked: await client.revoke(third.grant) });
  return { ...out, token_calls: third.ok ? 3 : 1, revocations };
}
