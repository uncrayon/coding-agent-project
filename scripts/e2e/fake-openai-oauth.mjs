// The fake OpenAI's OAuth half (docs/M5.2-PLAN.md §2): the OpenID configuration, the JWKS, an
// authorize endpoint that approves at once, a token endpoint with PKCE, rotation and reuse
// detection, and a revocation endpoint. fake-openai.mjs mounts it in front of the plan half:
//
//   const oauth = createOauthHalf();
//   const fake = await startFakeOpenai({ oauth, mode: "strict" });
//   oauth.setOrigin(fake.url);
//
// `opts` are standing settings (`set` changes them later). `once({...})` arms one-shot switches,
// each consumed by the next request it applies to:
//   account: "<sub>"                the next authorize signs in as another account
//   callback_without_client_id      the next first-registration callback omits the issued id
//   callback_client_id: "<id>"      the next callback carries this client_id
//   scope_drop: "<scope>"           the next grant omits this scope (the plan scope makes a `not_eligible` grant)
//   id_token: "bad_signature" | "alg_none" | "hs256" | "wrong_nonce" | "wrong_aud" | "wrong_iss" | "expired"
//   token_error: "<code>"           the next token call answers 400 (401 for invalid_client) with it
//   token_timeout                   the next token call reads the request and never answers
//   token_drop                      the next token call reads the request and drops the connection
//   token_redirect                  the next token call answers 302 to /redirected
//
// `records` keeps names: endpoint, parameter names, grant types, outcomes, and on revocation the
// hint and the client id. Never a token, a code or a verifier.
import { createHash, createHmac, generateKeyPairSync, randomBytes, sign } from "node:crypto";

export const FAKE_RESOURCE = "https://api.openai.com/v1";
export const FAKE_PATHS = Object.freeze({
  config: "/.well-known/openid-configuration",
  jwks: "/.well-known/jwks.json",
  authorize: "/api/accounts/authorize",
  token: "/api/accounts/oauth/token",
  revoke: "/oauth/revoke",
  redirected: "/redirected",
});
const DYNAMIC = "dynamic_agent_client";
const CALLBACK = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/auth\/callback$/;
const HOST_ID = /^(urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|urn:ietf:params:oauth:jwk-thumbprint:.+|did:key:.+)$/;

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const rand = (n = 24) => randomBytes(n).toString("base64url");
const s256 = (v) => createHash("sha256").update(v).digest("base64url");

export function createOauthHalf(opts = {}) {
  const settings = {
    sub: "fake-user-1",
    expiresIn: 3600,
    earliestRefreshIn: null,
    audArray: true,
    azp: false,
    subPerClient: false,
    reauthCallbackClientId: false,
    reuseRevokesFamily: true,
    refuse: null,
    revokeStatus: null,
    revokeHang: false,
    discoveryPatch: null,
    now: () => Date.now(),
    onMint: null,
    ...opts,
  };
  const keyPair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const otherKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  const kid = `fake-${rand(6)}`;
  const jwks = { keys: [{ ...keyPair.publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" }] };
  let origin = "http://127.0.0.1";
  const pending = {};
  const records = [];
  const registrations = new Map();
  const codes = new Map();
  const families = new Map();
  const refreshTokens = new Map();
  const accessTokens = new Map();

  const nowSec = () => Math.floor(settings.now() / 1000);
  const take = (name) => {
    const v = pending[name];
    delete pending[name];
    return v;
  };
  const mint = (kind, value) => {
    settings.onMint?.(kind, value);
    return value;
  };
  const signJwt = (header, claims, key = keyPair.privateKey) => {
    const data = `${b64(header)}.${b64(claims)}`;
    return `${data}.${sign("sha256", Buffer.from(data), key).toString("base64url")}`;
  };
  const subFor = (account, clientId) => (settings.subPerClient ? `${account}-${createHash("sha256").update(clientId).digest("hex").slice(0, 12)}` : account);

  function idToken(family, nonce, mode) {
    const iat = nowSec();
    const aud = mode === "wrong_aud" ? `oaiapp_${rand(18)}` : family.client_id;
    const claims = {
      iss: mode === "wrong_iss" ? "https://issuer.invalid" : origin,
      sub: family.sub,
      aud: settings.audArray ? [aud] : aud,
      ...(settings.azp ? { azp: family.client_id } : {}),
      ...(nonce !== null ? { nonce: mode === "wrong_nonce" ? rand(16) : nonce } : {}),
      auth_time: iat,
      email: "user@example.test",
      email_verified: true,
      name: "Fake User",
      sid: `sid_${rand(12)}`,
      iat,
      exp: mode === "expired" ? iat - 3600 : iat + 3600,
      jti: rand(16),
    };
    if (mode === "alg_none") return `${b64({ alg: "none", typ: "JWT" })}.${b64(claims)}.`;
    if (mode === "hs256") {
      const data = `${b64({ alg: "HS256", typ: "JWT", kid })}.${b64(claims)}`;
      return `${data}.${createHmac("sha256", keyPair.publicKey.export({ format: "pem", type: "spki" })).update(data).digest("base64url")}`;
    }
    return signJwt({ alg: "RS256", typ: "JWT", kid }, claims, mode === "bad_signature" ? otherKey : keyPair.privateKey);
  }

  function issue(familyId, { nonce = null, idMode = null } = {}) {
    const family = families.get(familyId);
    const iat = nowSec();
    const access = mint("access", signJwt({ alg: "RS256", typ: "JWT", kid }, { iss: origin, sub: family.sub, aud: FAKE_RESOURCE, client_id: family.client_id, scope: family.scope, iat, nbf: iat, exp: iat + settings.expiresIn, jti: rand(16) }));
    const refresh = mint("refresh", `${b64({ alg: "none", typ: "rt" })}.${b64({ jti: rand(16), iat })}.${rand(32)}`);
    const id_token = mint("id", idToken(family, nonce, idMode));
    accessTokens.set(access, { familyId, exp: iat + settings.expiresIn, revoked: false });
    refreshTokens.set(refresh, { familyId, state: "current" });
    return {
      access_token: access,
      refresh_token: refresh,
      id_token,
      token_type: "Bearer",
      expires_in: settings.expiresIn,
      scope: family.scope,
      ...(settings.earliestRefreshIn !== null ? { earliest_refresh_at: iat + settings.earliestRefreshIn } : {}),
    };
  }

  const json = (res, status, body) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  };
  const oauthError = (res, code) => json(res, code === "invalid_client" ? 401 : 400, { error: code, error_description: "fake" });

  async function readForm(req) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const ok = (req.headers["content-type"] ?? "").split(";")[0].trim() === "application/x-www-form-urlencoded";
    return ok ? new URLSearchParams(Buffer.concat(chunks).toString("utf8")) : null;
  }

  function authorize(res, url) {
    const q = url.searchParams;
    const rec = { endpoint: "authorize", keys: [...new Set(q.keys())].sort() };
    records.push(rec);
    const clientId = q.get("client_id") ?? "";
    const kind = clientId === DYNAMIC ? "dynamic" : registrations.has(clientId) ? "issued" : "unknown";
    const port = Number(CALLBACK.exec(q.get("redirect_uri") ?? "")?.[1] ?? NaN);
    const hostId = q.get("ext_agent_host_id") ?? "";
    rec.client_kind = kind;
    const bad =
      q.get("response_type") !== "code" ? "response_type"
      : kind === "unknown" ? "client_id"
      : !Number.isInteger(port) ? "redirect_uri"
      : !HOST_ID.test(hostId) ? "ext_agent_host_id"
      : kind === "dynamic" && !q.get("agent_name_hint") ? "agent_name_hint"
      : kind === "issued" && q.has("agent_name_hint") ? "agent_name_hint"
      : !(q.get("scope") ?? "").split(" ").includes("openid") ? "scope"
      : q.get("resource") !== FAKE_RESOURCE ? "resource"
      : !q.get("state") || !q.get("nonce") ? "state"
      : q.get("code_challenge_method") !== "S256" || !q.get("code_challenge") ? "code_challenge"
      : null;
    const reregistration = kind === "dynamic" && [...registrations.values()].some((r) => r.host_id === hostId);
    if (bad || settings.refuse?.({ kind, port, reregistration })) {
      rec.outcome = `refused ${bad ?? "policy"}`;
      return json(res, 400, { error: bad === "client_id" ? "invalid_client" : "invalid_request", error_description: bad ?? "refused" });
    }
    const account = take("account") ?? settings.sub;
    let issued = clientId;
    if (kind === "dynamic") {
      issued = `oaiapp_${rand(18)}`;
      registrations.set(issued, { host_id: hostId });
      rec.reregistration = reregistration;
    }
    const dropScope = take("scope_drop");
    const scope = (q.get("scope") ?? "").split(" ").filter((s) => s && s !== dropScope).sort().join(" ");
    const code = rand(32);
    codes.set(code, { client_id: issued, redirect_uri: q.get("redirect_uri"), challenge: q.get("code_challenge"), nonce: q.get("nonce"), sub: subFor(account, issued), scope, used: false });
    const back = new URL(q.get("redirect_uri"));
    back.searchParams.set("code", code);
    back.searchParams.set("scope", scope);
    back.searchParams.set("state", q.get("state"));
    const forced = take("callback_client_id");
    const omit = take("callback_without_client_id");
    if (forced !== undefined) back.searchParams.set("client_id", forced);
    else if (kind === "dynamic" ? !omit : settings.reauthCallbackClientId) back.searchParams.set("client_id", issued);
    rec.outcome = "redirect";
    rec.callback_client_id = back.searchParams.has("client_id");
    res.writeHead(302, { location: back.toString(), "cache-control": "no-store" });
    res.end();
  }

  async function token(req, res) {
    const form = await readForm(req);
    const rec = { endpoint: "token", keys: form ? [...new Set(form.keys())].sort() : [], grant_type: form?.get("grant_type") ?? null };
    records.push(rec);
    if (take("token_drop")) {
      rec.outcome = "drop";
      return req.socket.destroy();
    }
    if (take("token_timeout")) {
      rec.outcome = "timeout";
      return;
    }
    if (take("token_redirect")) {
      rec.outcome = "redirect";
      res.writeHead(302, { location: `${origin}${FAKE_PATHS.redirected}` });
      return res.end();
    }
    const scripted = take("token_error");
    const fail = (code) => {
      rec.outcome = `error ${code}`;
      return oauthError(res, code);
    };
    if (scripted) return fail(scripted);
    if (!form) return fail("invalid_request");
    if (form.get("resource") !== FAKE_RESOURCE) return fail("invalid_target");
    if (rec.grant_type === "authorization_code") {
      const c = codes.get(form.get("code") ?? "");
      if (!c || c.used) return fail("invalid_grant");
      if (form.get("client_id") !== c.client_id) return fail("invalid_client");
      if (form.get("redirect_uri") !== c.redirect_uri) return fail("invalid_grant");
      const verifier = form.get("code_verifier") ?? "";
      if (verifier.length < 43 || verifier.length > 128 || s256(verifier) !== c.challenge) return fail("invalid_grant");
      c.used = true;
      const familyId = rand(8);
      families.set(familyId, { client_id: c.client_id, sub: c.sub, scope: c.scope, revoked: false });
      rec.outcome = "ok";
      return json(res, 200, issue(familyId, { nonce: c.nonce, idMode: take("id_token") ?? null }));
    }
    if (rec.grant_type === "refresh_token") {
      const rt = refreshTokens.get(form.get("refresh_token") ?? "");
      const family = rt && families.get(rt.familyId);
      if (!rt) return fail("invalid_grant");
      if (form.get("client_id") !== family.client_id) return fail("invalid_client");
      if (rt.state === "replaced") {
        if (settings.reuseRevokesFamily) family.revoked = true;
        return fail("refresh_token_reused");
      }
      if (rt.state === "revoked" || family.revoked) return fail("invalid_grant");
      rt.state = "replaced";
      rec.outcome = "ok";
      return json(res, 200, issue(rt.familyId));
    }
    return fail("unsupported_grant_type");
  }

  async function revoke(req, res) {
    const form = await readForm(req);
    const value = form?.get("token") ?? "";
    const rt = refreshTokens.get(value);
    const at = accessTokens.get(value);
    const familyId = rt?.familyId ?? at?.familyId;
    const family = familyId && families.get(familyId);
    const clientMatches = !!family && form.get("client_id") === family.client_id;
    if (settings.revokeHang) {
      records.push({ endpoint: "revoke", keys: form ? [...new Set(form.keys())].sort() : [], token_type_hint: form?.get("token_type_hint") ?? null, token_kind: rt ? "refresh" : "unknown", client_matches: clientMatches, outcome: "hang" });
      return;
    }
    if (settings.revokeStatus) {
      records.push({ endpoint: "revoke", keys: form ? [...new Set(form.keys())].sort() : [], token_type_hint: form?.get("token_type_hint") ?? null, token_kind: rt ? "refresh" : "unknown", client_matches: clientMatches, outcome: `fail ${settings.revokeStatus}` });
      res.writeHead(settings.revokeStatus, { "content-length": "0" });
      return res.end();
    }
    records.push({
      endpoint: "revoke",
      keys: form ? [...new Set(form.keys())].sort() : [],
      token_type_hint: form?.get("token_type_hint") ?? null,
      client_id: form?.get("client_id") ?? null,
      token_kind: rt ? "refresh" : at ? "access" : "unknown",
      client_matches: clientMatches,
    });
    if (clientMatches && rt) {
      family.revoked = true;
      rt.state = "revoked";
    }
    if (clientMatches && at) at.revoked = true;
    res.writeHead(200, { "content-length": "0" });
    res.end();
  }

  function config() {
    return {
      issuer: origin,
      authorization_endpoint: `${origin}${FAKE_PATHS.authorize}`,
      token_endpoint: `${origin}${FAKE_PATHS.token}`,
      revocation_endpoint: `${origin}${FAKE_PATHS.revoke}`,
      jwks_uri: `${origin}${FAKE_PATHS.jwks}`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      id_token_signing_alg_values_supported: ["RS256"],
      scopes_supported: ["openid", "profile", "email", "offline_access", "resource.invoke", "chatgpt.tokens.use.direct"],
      subject_types_supported: ["public"],
      token_endpoint_auth_methods_supported: ["none"],
      ...settings.discoveryPatch,
    };
  }

  return {
    records,
    set: (partial) => Object.assign(settings, partial),
    once: (switches) => Object.assign(pending, switches),
    setOrigin: (o) => {
      origin = new URL(o).origin;
    },
    isAccessToken: (value) => {
      const a = accessTokens.get(value);
      return !!a && !a.revoked && !families.get(a.familyId).revoked && a.exp > nowSec();
    },
    async handle(req, res, url) {
      const p = url.pathname;
      if (p === FAKE_PATHS.config && req.method === "GET") {
        records.push({ endpoint: "config" });
        json(res, 200, config());
      } else if (p === FAKE_PATHS.jwks && req.method === "GET") {
        records.push({ endpoint: "jwks" });
        json(res, 200, jwks);
      } else if (p === FAKE_PATHS.authorize && req.method === "GET") authorize(res, url);
      else if (p === FAKE_PATHS.token && req.method === "POST") await token(req, res);
      else if (p === FAKE_PATHS.revoke && req.method === "POST") await revoke(req, res);
      else if (p === FAKE_PATHS.redirected) {
        records.push({ endpoint: "redirected" });
        json(res, 200, {});
      } else return false;
      return true;
    },
  };
}
