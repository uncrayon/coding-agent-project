import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { inflateSync } from "node:zlib";
import { createOauthHalf } from "../e2e/fake-openai-oauth.mjs";
import { defaultReply, startFakeOpenai } from "../e2e/fake-openai.mjs";
import * as live from "./m52-live-openai.mjs";

const T0 = 1_800_000_000_000;
const LIVE_URL = new URL("./m52-live-openai.mjs", import.meta.url).href;
const OAUTH_URL = new URL("../e2e/fake-openai-oauth.mjs", import.meta.url).href;
const SCOPES = ["chatgpt.tokens.use.direct", "email", "offline_access", "openid", "profile", "resource.invoke"];
const TOKEN_KEYS = ["access_token", "expires_in", "id_token", "refresh_token", "scope", "token_type"];
const CONFIG_KEYS = [
  "authorization_endpoint", "code_challenge_methods_supported", "grant_types_supported", "id_token_signing_alg_values_supported", "issuer", "jwks_uri",
  "response_types_supported", "revocation_endpoint", "scopes_supported", "subject_types_supported", "token_endpoint", "token_endpoint_auth_methods_supported",
];

async function fetchOpener(url) {
  const r = await fetch(url, { redirect: "manual" });
  await r.arrayBuffer();
  if (r.status !== 302) return;
  await (await fetch(r.headers.get("location"))).text();
}

async function setup({ oauth: oauthOpts = {}, fake: fakeOpts = {}, client: clientOpts = {}, origin = null } = {}) {
  const minted = [];
  const oauth = createOauthHalf({ onMint: (kind, value) => minted.push({ kind, value }), ...oauthOpts });
  const fake = await startFakeOpenai({ oauth, mode: "strict", ...fakeOpts });
  const front = origin ? await origin(fake) : null;
  oauth.setOrigin(front?.url ?? fake.url);
  const dir = mkdtempSync(join(tmpdir(), "m52-live-test-"));
  const regDir = join(dir, "registration");
  const opened = [];
  const opener = async (url) => {
    opened.push(new URL(url));
    await fetchOpener(url);
  };
  const client = live.createLiveClient({ testOrigin: front?.url ?? fake.url, registrationDir: regDir, opener, deadlineMs: 3000, timeoutMs: 2000, ...clientOpts });
  return {
    oauth, fake, client, minted, regDir, opened, front,
    close: async () => {
      await front?.close();
      await fake.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function freePort() {
  const s = createServer();
  await new Promise((ok) => s.listen(0, "127.0.0.1", ok));
  const { port } = s.address();
  await new Promise((ok) => s.close(ok));
  return port;
}

const records = (oauth, endpoint) => oauth.records.filter((r) => r.endpoint === endpoint);
const planRequests = (fake) => fake.requests.filter((r) => r.route === "responses");

async function post(url, body, headers = {}) {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "text/event-stream", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
  return { status: r.status, text: await r.text() };
}

const harnessBody = (extra = {}) => ({ model: "gpt-5.5", stream: true, store: false, input: [{ role: "user", content: "hi" }], ...extra });

test("L1 registers on an ephemeral port and records the sign-in's names", async () => {
  const s = await setup({ oauth: { now: () => T0 }, client: { now: () => T0 } });
  try {
    const l1 = await live.rowL1(s.client);
    const host = `127.0.0.1:${s.fake.port}`;
    assert.deepEqual({ ...l1, grant: l1.grant?.id }, {
      issuer: s.fake.url,
      openid_config_keys: CONFIG_KEYS,
      endpoint_hosts: { authorization_endpoint: host, jwks_uri: host, revocation_endpoint: host, token_endpoint: host },
      foreign_endpoints: [],
      revocation_endpoint: true,
      jwks_uri: true,
      registration: "new",
      ephemeral_port: "accepted",
      ephemeral_refused_by: null,
      port_1455: "not_tried",
      first_callback_port: "ephemeral",
      sign_in: "ok",
      issued_id: "oaiapp_",
      registration_saved: true,
      scopes: SCOPES,
      plan_scope: true,
      token_response_keys: TOKEN_KEYS,
      refresh_token: true,
      id_token_alg: "RS256",
      id_token_azp: false,
      id_token_aud: "array",
      id_token_verifies: true,
      id_token_refused: null,
      revoked: null,
      grant: "g1",
    });
    const auth = records(s.oauth, "authorize")[0];
    assert.deepEqual(auth, {
      endpoint: "authorize",
      keys: ["agent_name_hint", "client_id", "code_challenge", "code_challenge_method", "ext_agent_host_id", "nonce", "redirect_uri", "resource", "response_type", "scope", "state"],
      client_kind: "dynamic",
      reregistration: false,
      outcome: "redirect",
      callback_client_id: true,
    });
    const q = s.opened[0].searchParams;
    assert.deepEqual([q.get("agent_name_hint"), q.get("scope"), q.get("resource"), q.get("code_challenge_method"), q.get("response_type")], [
      "Alethio", "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct", "https://api.openai.com/v1", "S256", "code",
    ]);
    assert.match(q.get("redirect_uri"), /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
    assert.notEqual(q.get("redirect_uri"), "http://127.0.0.1:1455/auth/callback");

    const file = join(s.regDir, "registration.json");
    const saved = JSON.parse(readFileSync(file, "utf8"));
    assert.deepEqual(Object.keys(saved), ["client_id", "host_id"]);
    assert.match(saved.client_id, /^oaiapp_[A-Za-z0-9_-]{24}$/);
    assert.equal(saved.host_id, q.get("ext_agent_host_id"));
    assert.match(saved.host_id, /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(s.regDir).mode & 0o777, 0o700);
    assert.deepEqual(readdirSync(s.regDir), ["registration.json"]);

    const again = await s.client.signIn();
    assert.equal(again.facts.registration, "reused");
    const reauth = records(s.oauth, "authorize")[1];
    assert.deepEqual([reauth.client_kind, reauth.keys.includes("agent_name_hint"), reauth.keys.includes("ext_agent_host_id"), reauth.callback_client_id], ["issued", false, true, false]);
    const q2 = s.opened[1].searchParams;
    assert.deepEqual([q2.get("client_id"), q2.get("ext_agent_host_id")], [saved.client_id, saved.host_id]);
    assert.notEqual(q2.get("state"), q.get("state"));
    assert.notEqual(q2.get("nonce"), q.get("nonce"));
    const exchanges = records(s.oauth, "token");
    assert.deepEqual(exchanges.map((r) => [r.grant_type, r.keys, r.outcome]), [
      ["authorization_code", ["client_id", "code", "code_verifier", "grant_type", "redirect_uri", "resource"], "ok"],
      ["authorization_code", ["client_id", "code", "code_verifier", "grant_type", "redirect_uri", "resource"], "ok"],
    ]);
  } finally {
    await s.close();
  }
});

test("the host id is on disk before the authorize URL goes out", async () => {
  let atOpen = null;
  const s = await setup();
  try {
    const client = live.createLiveClient({
      testOrigin: s.fake.url,
      registrationDir: s.regDir,
      deadlineMs: 3000,
      opener: async (url) => {
        atOpen = { file: JSON.parse(readFileSync(join(s.regDir, "registration.json"), "utf8")), host: new URL(url).searchParams.get("ext_agent_host_id") };
        await fetchOpener(url);
      },
    });
    await client.signIn();
    assert.deepEqual(atOpen, { file: { client_id: null, host_id: atOpen.host }, host: atOpen.host });
    await client.revokeAll();
  } finally {
    await s.close();
  }
});

test("L1 records a refused ephemeral port and registers on the fallback port when asked", async () => {
  const fallback = await freePort();
  const s = await setup({ oauth: { refuse: ({ kind, port }) => kind === "dynamic" && port !== fallback }, client: { deadlineMs: 300, fallbackPort: fallback } });
  try {
    const l1 = await live.rowL1(s.client, { retryOn1455: true });
    assert.deepEqual([l1.registration, l1.ephemeral_port, l1.ephemeral_refused_by, l1.port_1455, l1.first_callback_port, l1.sign_in, l1.issued_id], ["new", "refused", "deadline", "accepted", 1455, "ok", "oaiapp_"]);
    assert.deepEqual(records(s.oauth, "authorize").map((r) => r.outcome), ["refused policy", "redirect"]);
    assert.deepEqual(s.opened.map((u) => u.searchParams.get("ext_agent_host_id") === s.opened[0].searchParams.get("ext_agent_host_id")), [true, true]);
    assert.equal(s.opened[1].searchParams.get("redirect_uri"), `http://127.0.0.1:${fallback}/auth/callback`);
  } finally {
    await s.close();
  }
});

test("L2 lists the models' key names and listed entries, and the client holds to two models calls", async () => {
  const s = await setup();
  try {
    const { grant } = await live.rowL1(s.client);
    assert.deepEqual(await live.rowL2(s.client, grant), {
      status: 200,
      top_keys: ["data", "models", "object"],
      entry_keys: ["context_window", "display_name", "max_output_tokens", "slug", "visibility"],
      listed_count: 2,
      total_count: 3,
      models: [
        { slug: "gpt-5.5", keys: ["context_window", "display_name", "max_output_tokens", "slug", "visibility"], numbers: { context_window: 272000, max_output_tokens: 128000 } },
        { slug: "gpt-5.5-mini", keys: ["context_window", "display_name", "max_output_tokens", "slug", "visibility"], numbers: { context_window: 272000, max_output_tokens: 128000 } },
      ],
    });
    assert.equal((await s.client.models(grant)).status, 200);
    await assert.rejects(s.client.models(grant), { code: "models_cap_reached" });
    assert.equal(s.fake.requests.filter((r) => r.route === "models").length, 2);
    assert.equal(s.fake.requests.at(-1).bearer, "current");
  } finally {
    await s.close();
  }
});

test("the proxy shapes a harness request by the draft rules and sends only allowlisted headers", async () => {
  const s = await setup();
  try {
    const { grant } = await live.rowL1(s.client);
    const proxy = await live.startRecordingProxy(s.client, grant);
    try {
      const body = harnessBody({
        store: true, temperature: 0.2, client_metadata: { originator: "codex" }, service_tier: "auto", prompt_cache_key: "k1", background: false, parallel_tool_calls: true,
        input: [{ type: "message", role: "system", content: "sys" }, { role: "user", content: "hi" }, { type: "configuration_update" }],
        tools: [{ type: "function", name: "shell", parameters: { type: "object", properties: { command: { type: "string" } } } }, { type: "image_generation" }],
        tool_choice: { type: "image_generation" },
      });
      const r = await post(`${proxy.url}/v1/responses`, body, { originator: "codex_cli_rs", "openai-beta": "responses=v1", "x-codex-turn-metadata": "1", authorization: "Bearer harness-session-token", "chatgpt-account-id": "acct" });
      assert.equal(r.status, 200);
      assert.match(r.text, /event: response\.completed/);
      const rec = proxy.records[0];
      const up = planRequests(s.fake)[0];
      assert.deepEqual({ ...rec, body_bytes: rec.body_bytes === up.body_bytes }, {
        n: 1,
        method: "POST",
        route: "responses",
        received_keys: ["background", "client_metadata", "input", "model", "parallel_tool_calls", "prompt_cache_key", "service_tier", "store", "stream", "temperature", "tool_choice", "tools"],
        overrides: null,
        keys: ["input", "model", "parallel_tool_calls", "prompt_cache_key", "store", "stream", "tool_choice", "tools"],
        tool_types: ["function"],
        input_types: ["message"],
        tool_shape: "as_sent",
        bare_tools: 1,
        dropped_fields: ["temperature", "client_metadata", "service_tier"],
        dropped_tools: ["image_generation"],
        dropped_items: ["configuration_update"],
        body_bytes: true,
        headers_sent: ["accept", "accept-encoding", "authorization", "content-length", "content-type", "user-agent"],
        status: 200,
        accepted: true,
        terminal: "response.completed",
        stream_error_code: null,
      });
      assert.deepEqual([up.headers, up.bearer, up.store, up.tool_choice, up.input], [
        ["accept", "accept-encoding", "authorization", "connection", "content-length", "content-type", "host", "user-agent"],
        "current",
        false,
        "auto",
        [{ type: "message", role: "developer" }, { type: "message(untyped)", role: "user" }],
      ]);
    } finally {
      await proxy.close();
    }
  } finally {
    await s.close();
  }
});

test("the proxy refuses the 24th plan call with spend_cap_reached and never sends it", async () => {
  const s = await setup();
  try {
    const { grant } = await live.rowL1(s.client);
    const proxy = await live.startRecordingProxy(s.client, grant);
    try {
      const statuses = [];
      for (let i = 0; i < 24; i++) statuses.push((await post(`${proxy.url}/v1/responses`, harnessBody())).status);
      assert.deepEqual(statuses, [...Array(23).fill(200), 429]);
      const last = await post(`${proxy.url}/v1/responses`, harnessBody());
      assert.deepEqual([last.status, JSON.parse(last.text).error.code], [429, "spend_cap_reached"]);
      assert.equal(planRequests(s.fake).length, 23);
      assert.deepEqual(proxy.spend(), { responses_used: 23, responses_cap: 23, models_used: 0, models_cap: 2, spend_cap_reached: true });
      assert.deepEqual([proxy.records[23].local, proxy.records[23].status], ["spend_cap_reached", 429]);
    } finally {
      await proxy.close();
    }
  } finally {
    await s.close();
  }
});

test("the proxy answers nothing outside its prefix and two routes, and sends no bearer for them", async () => {
  const s = await setup();
  try {
    const { grant } = await live.rowL1(s.client);
    const proxy = await live.startRecordingProxy(s.client, grant);
    try {
      assert.match(proxy.url, /^http:\/\/127\.0\.0\.1:\d+\/p[A-Za-z0-9_-]{16}$/);
      const base = `http://127.0.0.1:${proxy.port}`;
      const tries = [
        ["POST", `${base}/v1/responses`],
        ["GET", `${base}/v1/models`],
        ["POST", `${proxy.url}/v1/chat/completions`],
        ["GET", `${proxy.url}/v1/responses`],
        ["POST", `${proxy.url}/v1/models`],
        ["POST", `${proxy.url}/v1/responses/compact`],
        ["GET", `${proxy.url}x/v1/models`],
      ];
      const statuses = [];
      for (const [method, url] of tries) {
        const r = await fetch(url, { method, ...(method === "POST" ? { body: JSON.stringify(harnessBody()), headers: { "content-type": "application/json" } } : {}) });
        await r.text();
        statuses.push(r.status);
      }
      assert.deepEqual(statuses, [404, 404, 404, 404, 404, 404, 404]);
      const models = await fetch(`${proxy.url}/v1/models`);
      assert.deepEqual([models.status, (await models.json()).error.code], [503, "models_not_listed"]);
      assert.deepEqual(s.fake.requests, []);
      await live.rowL2(s.client, grant);
      const listed = await fetch(`${proxy.url}/v1/models`);
      assert.deepEqual([listed.status, (await listed.json()).models.map((m) => m.slug)], [200, ["gpt-5.5", "gpt-5.5-mini", "gpt-hidden-internal"]]);
      assert.equal(s.fake.requests.length, 1);
      assert.equal(s.client.spend().models_used, 1);
    } finally {
      await proxy.close();
    }
  } finally {
    await s.close();
  }
});

test("the proxy refuses a body the draft cannot send without calling upstream", async () => {
  const s = await setup({ fake: { reply: (body) => (body.model === "bare-401" ? { kind: "status", status: 401, code: null } : defaultReply(body)) } });
  try {
    const { grant } = await live.rowL1(s.client);
    const proxy = await live.startRecordingProxy(s.client, grant);
    try {
      const cases = [
        harnessBody({ stream: false }),
        harnessBody({ previous_response_id: "resp_1" }),
        harnessBody({ background: true }),
        harnessBody({ tools: [{ type: "image_generation" }], tool_choice: "required" }),
      ];
      const got = [];
      for (const b of cases) {
        const r = await post(`${proxy.url}/v1/responses`, b);
        got.push([r.status, JSON.parse(r.text).error.code]);
      }
      const gz = await post(`${proxy.url}/v1/responses`, harnessBody(), { "content-encoding": "gzip" });
      got.push([gz.status, JSON.parse(gz.text).error.code]);
      assert.deepEqual(got, [
        [400, "unsupported:stream"],
        [400, "unsupported:previous_response_id"],
        [400, "unsupported:background"],
        [400, "unsupported:tools.image_generation"],
        [415, "encoded_body_unsupported"],
      ]);
      assert.equal(planRequests(s.fake).length, 0);
      assert.equal(s.client.spend().responses_used, 0);
      const r401 = await post(`${proxy.url}/v1/responses`, harnessBody({ model: "bare-401" }));
      assert.deepEqual([r401.status, proxy.records.at(-1).status, proxy.records.at(-1).accepted], [503, 401, false]);
    } finally {
      await proxy.close();
    }
  } finally {
    await s.close();
  }
});

test("L3's retry rules reshape one thing each, and l3Outcomes reads the records", async () => {
  const refuseBare = (body) =>
    (body.tools ?? []).some((t) => t.type === "function") ? { kind: "status", status: 400, code: "subscription_sharing_unsupported_capability", param: "tools" } : defaultReply(body);
  const s = await setup({ fake: { reply: refuseBare } });
  try {
    const { grant } = await live.rowL1(s.client);
    const proxy = await live.startRecordingProxy(s.client, grant);
    try {
      const body = harnessBody({
        prompt_cache_key: "k1",
        temperature: 1,
        input: [{ type: "reasoning", summary: [], encrypted_content: "opaque" }, { role: "user", content: "hi" }],
        tools: [{ type: "function", name: "shell", parameters: { type: "object", properties: {} } }, { type: "web_search" }],
      });
      const statuses = [];
      statuses.push((await post(`${proxy.url}/v1/responses`, body)).status);
      proxy.setOverrides({ toolShape: "namespace" });
      statuses.push((await post(`${proxy.url}/v1/responses`, body)).status);
      proxy.setOverrides({ restore: "temperature" });
      statuses.push((await post(`${proxy.url}/v1/responses`, body)).status);
      proxy.setOverrides({ toolShape: "additional_tools", remove: { field: "prompt_cache_key" } });
      statuses.push((await post(`${proxy.url}/v1/responses`, body)).status);
      assert.deepEqual(statuses, [400, 200, 400, 200]);
      assert.deepEqual(proxy.records.map((r) => [r.tool_shape, r.tool_types, r.input_types, r.error_param ?? null]), [
        ["as_sent", ["function", "web_search"], ["message", "reasoning"], "tools"],
        ["namespace", ["web_search", "namespace", "namespace/function"], ["message", "reasoning"], null],
        ["as_sent", ["function", "web_search"], ["message", "reasoning"], "temperature"],
        ["additional_tools", ["web_search"], ["additional_tools", "message", "reasoning"], null],
      ]);
      const accepted = planRequests(s.fake).filter((r) => r.status === 200);
      assert.deepEqual(live.l3Outcomes(proxy.records), {
        allow: ["input", "model", "prompt_cache_key", "store", "stream", "tools"],
        needs: [],
        refused_params: ["temperature", "tools"],
        web_search: "keep",
        largest_accepted_body: Math.max(...accepted.map((r) => r.body_bytes)),
        top_level_function_tools: "needs_namespace",
        prompt_cache_key: "accepted",
        reasoning_replay: "works",
        upstream_calls: 4,
        retries: 2,
        tool_shape_retries: 2,
      });
    } finally {
      await proxy.close();
    }
  } finally {
    await s.close();
  }
});

test("l3Outcomes reports a needed field, a dropped web_search and rejected prompt_cache_key", () => {
  const rec = (o) => ({ route: "responses", status: o.accepted ? 200 : 400, keys: ["input", "model"], tool_types: [], input_types: ["message"], tool_shape: "as_sent", bare_tools: 0, body_bytes: 100, overrides: null, ...o });
  assert.deepEqual(
    live.l3Outcomes([
      rec({ accepted: false, keys: ["input", "model", "prompt_cache_key"], error_param: "prompt_cache_key" }),
      rec({ accepted: true, keys: ["input", "model", "text"], overrides: { restore: "text" }, body_bytes: 900 }),
      rec({ accepted: false, tool_types: ["web_search"], error_param: "tools.web_search" }),
      rec({ accepted: false, tool_types: ["function"], bare_tools: 1, error_param: "tools" }),
      rec({ accepted: false, tool_types: ["namespace", "namespace/function"], tool_shape: "namespace", bare_tools: 1, error_param: "tools" }),
      { route: "responses", status: 429, local: "spend_cap_reached" },
    ]),
    {
      allow: ["input", "model", "text"],
      needs: ["text"],
      refused_params: ["prompt_cache_key", "tools", "tools.web_search"],
      web_search: "drop",
      largest_accepted_body: 900,
      top_level_function_tools: "refused",
      prompt_cache_key: "rejected",
      reasoning_replay: "unexercised",
      upstream_calls: 5,
      retries: 1,
      tool_shape_retries: 1,
    },
  );
});

test("an upstream redirect on models, responses or token calls is not followed", async () => {
  const hits = [];
  const frontOf = async (fake) => {
    const server = createServer((req, res) => {
      const path = new URL(req.url, "http://x").pathname;
      hits.push(path);
      if (path === "/followed") return res.writeHead(200).end("{}");
      if (path === "/v1/responses" || path === "/v1/models") {
        req.resume();
        res.writeHead(path === "/v1/models" ? 307 : 302, { location: `http://127.0.0.1:${server.address().port}/followed` });
        return res.end();
      }
      const up = request(`${fake.url}${req.url}`, { method: req.method, headers: req.headers }, (ur) => {
        res.writeHead(ur.statusCode, ur.headers);
        ur.pipe(res);
      });
      req.pipe(up);
    });
    await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
    return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((ok) => { server.closeAllConnections(); server.close(ok); }) };
  };
  const s = await setup({ origin: frontOf });
  try {
    const { grant } = await live.rowL1(s.client);
    assert.deepEqual(await live.rowL2(s.client, grant), { status: 307, redirect_refused: true });
    const proxy = await live.startRecordingProxy(s.client, grant);
    try {
      const r = await post(`${proxy.url}/v1/responses`, harnessBody());
      assert.deepEqual([r.status, JSON.parse(r.text).error.code, proxy.records[0].status, proxy.records[0].redirect_refused], [502, "upstream_redirect", 302, true]);
    } finally {
      await proxy.close();
    }
    s.oauth.once({ token_redirect: true });
    const refresh = await s.client.refresh(grant);
    assert.deepEqual([refresh.ok, refresh.status, refresh.outcome], [false, 302, "redirect_refused"]);
    assert.equal(hits.includes("/followed"), false);
    assert.deepEqual(records(s.oauth, "redirected"), []);
  } finally {
    await s.close();
  }
});

test("L4 sends the 1.5 MiB image body plain, then zstd only after a size refusal", async () => {
  const MIB = 1024 * 1024;
  const body = live.l4Body("gpt-5.5");
  const parsed = JSON.parse(body.toString("utf8"));
  const image = parsed.input[0].content[1];
  assert.deepEqual([Object.keys(parsed), image.type, image.detail, image.image_url.slice(0, 22)], [["model", "instructions", "input", "stream", "store"], "input_image", "low", "data:image/png;base64,"]);
  const pngBytes = Buffer.from(image.image_url.slice(22), "base64");
  const side = pngBytes.readUInt32BE(16);
  const idatLen = pngBytes.readUInt32BE(33);
  assert.deepEqual([pngBytes.subarray(1, 4).toString(), pngBytes.readUInt32BE(20), inflateSync(pngBytes.subarray(41, 41 + idatLen)).length], ["PNG", side, side * (1 + side * 3)]);
  assert.ok(body.length >= 1.5 * MIB && body.length < 1.5 * MIB + 8192, `body is ${body.length} bytes`);

  const limited = await setup({ fake: { bodyLimit: MIB } });
  try {
    const { grant } = await live.rowL1(limited.client);
    const l4 = await live.rowL4(limited.client, grant, { model: "gpt-5.5" });
    const up = planRequests(limited.fake);
    assert.deepEqual(l4, {
      outcome: "zstd_ok",
      attempts: [
        { encoding: "identity", body_bytes: up[0].body_bytes, status: 413, error_code: "request_too_large", error_param: null, terminal: null },
        { encoding: "zstd", body_bytes: up[1].body_bytes, status: 200, error_code: null, error_param: null, terminal: "response.completed" },
      ],
    });
    assert.deepEqual([up[0].body_bytes, up[1].encoding, up[1].body_bytes < 16 * 1024], [body.length, "zstd", true]);
    assert.equal(limited.client.spend().responses_used, 2);
  } finally {
    await limited.close();
  }

  const open = await setup();
  try {
    const { grant } = await live.rowL1(open.client);
    assert.deepEqual(await live.rowL4(open.client, grant, { model: "gpt-5.5" }), {
      outcome: "plain_ok",
      attempts: [{ encoding: "identity", body_bytes: body.length, status: 200, error_code: null, error_param: null, terminal: "response.completed" }],
    });
  } finally {
    await open.close();
  }

  const other = await setup({ fake: { reply: () => ({ kind: "status", status: 400, code: "invalid_image", param: "input" }) } });
  try {
    const { grant } = await live.rowL1(other.client);
    const l4 = await live.rowL4(other.client, grant, { model: "gpt-5.5" });
    assert.deepEqual([l4.outcome, l4.attempts.length, planRequests(other.fake).length], ["other_refusal invalid_image", 1, 1]);
  } finally {
    await other.close();
  }
});

test("L5 records rotation and earliest_refresh_at, then the replay of the replaced token", async () => {
  const s = await setup({ oauth: { now: () => T0, earliestRefreshIn: 600 }, client: { now: () => T0 } });
  try {
    const { grant } = await live.rowL1(s.client);
    const refreshFacts = {
      early: true,
      earliest_before_s: 600,
      ok: true,
      status: 200,
      response_keys: ["access_token", "earliest_refresh_at", "expires_in", "id_token", "refresh_token", "scope", "token_type"],
      refresh_token_returned: true,
      rotation: "rotates",
      earliest_refresh_at: { present: true, seconds_ahead: 600, format: "unix_seconds" },
    };
    assert.deepEqual(await live.rowL5Refresh(s.client, grant), refreshFacts);
    assert.deepEqual(records(s.oauth, "token").at(-1).keys, ["client_id", "grant_type", "refresh_token", "resource"]);
    assert.deepEqual(await live.rowL5Replay(s.client, grant), {
      refresh: refreshFacts,
      replay: "refused",
      replay_status: 400,
      replay_code: "refresh_token_reused",
      new_token: "invalidated",
      new_token_code: "invalid_grant",
      token_calls: 3,
    });
  } finally {
    await s.close();
  }

  const lenient = await setup({ oauth: { reuseRevokesFamily: false } });
  try {
    const { grant } = await live.rowL1(lenient.client);
    const r = await live.rowL5Replay(lenient.client, grant);
    assert.deepEqual([r.replay, r.replay_code, r.new_token], ["refused", "refresh_token_reused", "still_valid"]);
  } finally {
    await lenient.close();
  }
});

test("an expired access token is refused locally, with no upstream call and no refresh of its own", async () => {
  let clock = T0;
  const s = await setup({ oauth: { now: () => clock, expiresIn: 60 }, client: { now: () => clock } });
  try {
    const { grant } = await live.rowL1(s.client);
    assert.deepEqual(s.client.grantFacts(grant), { grant: "g1", registration: "primary", revoked: null, refreshes: 0, access_expires_in_s: 60 });
    clock += 61_000;
    await assert.rejects(s.client.models(grant), { code: "access_expired" });
    const proxy = await live.startRecordingProxy(s.client, grant);
    try {
      const r = await post(`${proxy.url}/v1/responses`, harnessBody());
      assert.deepEqual([r.status, JSON.parse(r.text).error.code], [503, "access_expired"]);
    } finally {
      await proxy.close();
    }
    assert.deepEqual([s.fake.requests.length, records(s.oauth, "token").length, s.client.spend().responses_used, s.client.spend().models_used], [0, 1, 0, 0]);
    assert.equal((await s.client.refresh(grant)).ok, true);
    assert.equal((await s.client.models(grant)).status, 200);
  } finally {
    await s.close();
  }
});

test("a refresh reports terminal codes, timeouts and dropped connections by name", async () => {
  const s = await setup({ client: { timeoutMs: 300 } });
  try {
    const { grant } = await live.rowL1(s.client);
    const got = [];
    for (const sw of [{ token_error: "refresh_token_expired" }, { token_error: "invalid_client" }, { token_timeout: true }, { token_drop: true }]) {
      s.oauth.once(sw);
      const r = await s.client.refresh(grant);
      got.push([r.ok, r.status, r.code, r.outcome, r.transport]);
    }
    assert.deepEqual(got, [
      [false, 400, "refresh_token_expired", "refused", null],
      [false, 401, "invalid_client", "refused", null],
      [false, null, null, "unknown", "timeout"],
      [false, null, null, "unknown", "reset"],
    ]);
    assert.equal((await s.client.refresh(grant)).rotation, "rotates");
  } finally {
    await s.close();
  }
});

test("L6 registers a second node, re-registers from its host id, compares sub and revokes its grants", async () => {
  const s = await setup();
  try {
    const { grant } = await live.rowL1(s.client);
    const l6 = await live.rowL6(s.client, grant);
    assert.deepEqual(l6, {
      second_sign_in: "ok",
      second_registration: "new",
      second_models: { status: 200, listed_count: 2 },
      first_grant: "still_valid",
      first_grant_code: null,
      sub_across_clients: "same",
      same_host_reregistration: "accepted",
      third_registration: "new",
      first_grant_after_reregistration: "still_valid",
      second_grant_after_revoke: "invalidated",
      sub_after_reregistration: "same",
      token_calls: 3,
      revocations: [{ grant: "g2", revoked: "yes" }, { grant: "g3", revoked: "yes" }],
    });
    const auth = records(s.oauth, "authorize");
    assert.deepEqual(auth.map((r) => [r.client_kind, r.reregistration]), [["dynamic", false], ["dynamic", false], ["dynamic", true]]);
    const hosts = s.opened.map((u) => u.searchParams.get("ext_agent_host_id"));
    assert.deepEqual([hosts[0] === hosts[1], hosts[1] === hosts[2]], [false, true]);
    const revokes = records(s.oauth, "revoke");
    assert.deepEqual(revokes.map((r) => [r.token_type_hint, r.token_kind, r.client_matches]), [["refresh_token", "refresh", true], ["refresh_token", "refresh", true]]);
    assert.notEqual(revokes[0].client_id, revokes[1].client_id);
    assert.equal(JSON.parse(readFileSync(join(s.regDir, "registration.json"), "utf8")).host_id, hosts[0]);
  } finally {
    await s.close();
  }

  for (const [opts, before] of [[{ oauth: { subPerClient: true } }, null], [{}, { account: "fake-user-2" }]]) {
    const d = await setup(opts);
    try {
      const { grant } = await live.rowL1(d.client);
      if (before) d.oauth.once(before);
      assert.equal((await live.rowL6(d.client, grant)).sub_across_clients, "differs");
    } finally {
      await d.close();
    }
  }
});

test("an ID token that fails any check is refused and its grant revoked at once", async () => {
  const s = await setup();
  try {
    await live.rowL1(s.client);
    const got = [];
    for (const mode of ["bad_signature", "alg_none", "hs256", "wrong_nonce", "wrong_aud", "wrong_iss", "expired"]) {
      s.oauth.once({ id_token: mode });
      const before = records(s.oauth, "revoke").length;
      const e = await s.client.signIn().then(() => null, (err) => err);
      const rev = records(s.oauth, "revoke").slice(before);
      got.push([mode, e?.code, e?.facts.reason, e?.facts.revoked, e?.facts.id_token.verifies, rev.map((r) => [r.token_type_hint, r.token_kind, r.client_matches])]);
    }
    const revoked = [["refresh_token", "refresh", true]];
    assert.deepEqual(got, [
      ["bad_signature", "id_token_invalid", "bad_signature", "yes", false, revoked],
      ["alg_none", "id_token_invalid", "alg_refused", "yes", false, revoked],
      ["hs256", "id_token_invalid", "alg_refused", "yes", false, revoked],
      ["wrong_nonce", "id_token_invalid", "nonce", "yes", false, revoked],
      ["wrong_aud", "id_token_invalid", "aud", "yes", false, revoked],
      ["wrong_iss", "id_token_invalid", "iss", "yes", false, revoked],
      ["expired", "id_token_invalid", "expired", "yes", false, revoked],
    ]);
    const count = records(s.oauth, "revoke").length;
    const all = await s.client.revokeAll();
    assert.deepEqual(all.map((r) => r.revoked), Array(8).fill("yes"));
    assert.equal(records(s.oauth, "revoke").length, count + 1);
  } finally {
    await s.close();
  }

  const azp = await setup({ oauth: { azp: true, audArray: false } });
  try {
    const l1 = await live.rowL1(azp.client);
    assert.deepEqual([l1.id_token_azp, l1.id_token_aud, l1.id_token_verifies], [true, "string", true]);
  } finally {
    await azp.close();
  }
});

test("a first callback without the issued id, or a later one with another id, exchanges nothing", async () => {
  const s = await setup();
  try {
    s.oauth.once({ callback_without_client_id: true });
    const l1 = await live.rowL1(s.client);
    assert.deepEqual([l1.sign_in, l1.issued_id, l1.grant, l1.ephemeral_port], ["no_issued_id", "missing", null, "accepted"]);
    assert.deepEqual(records(s.oauth, "token"), []);
    assert.equal(JSON.parse(readFileSync(join(s.regDir, "registration.json"), "utf8")).client_id, null);
    await s.client.signIn();
    s.oauth.once({ callback_client_id: "oaiapp_someoneelse" });
    await assert.rejects(s.client.signIn(), { code: "client_id_mismatch" });
    assert.equal(records(s.oauth, "token").length, 1);
  } finally {
    await s.close();
  }
});

test("withGrants revokes every grant when its body throws", async () => {
  const s = await setup();
  try {
    let issued;
    await assert.rejects(
      live.withGrants(s.client, async (c) => {
        await c.signIn();
        issued = JSON.parse(readFileSync(join(s.regDir, "registration.json"), "utf8")).client_id;
        throw new Error("boom");
      }),
      (e) => {
        assert.deepEqual([e.message, e.revocations], ["boom", [{ grant: "g1", revoked: "yes" }]]);
        return true;
      },
    );
    assert.deepEqual(records(s.oauth, "revoke").map((r) => [r.token_type_hint, r.client_id === issued, r.token_kind, r.client_matches]), [["refresh_token", true, "refresh", true]]);
    assert.equal(s.minted.filter((m) => m.kind === "access").some((m) => s.oauth.isAccessToken(m.value)), false);
  } finally {
    await s.close();
  }
});

function runChild(code, { onLine } = {}) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c) => {
    stdout += c;
    onLine?.(child, stdout);
  });
  child.stderr.on("data", (c) => (stderr += c));
  return new Promise((ok) => child.on("exit", (status, signal) => ok({ status, signal, stdout, stderr })));
}

const childPrelude = (fakeUrl, regDir) => `
import * as live from ${JSON.stringify(LIVE_URL)};
const opener = async (url) => {
  const r = await fetch(url, { redirect: "manual" });
  await r.arrayBuffer();
  if (r.status === 302) await (await fetch(r.headers.get("location"))).text();
};
const client = live.createLiveClient({ testOrigin: ${JSON.stringify(fakeUrl)}, registrationDir: ${JSON.stringify(regDir)}, opener, deadlineMs: 3000, log: (l) => process.stderr.write(l + "\\n") });
`;

for (const sig of ["SIGTERM", "SIGINT"]) {
  test(`withGrants revokes every grant on ${sig} and exits`, async () => {
    const s = await setup();
    try {
      const code = `${childPrelude(s.fake.url, s.regDir)}
await live.withGrants(client, async () => {
  await live.rowL1(client);
  setInterval(() => {}, 1000);
  process.stdout.write("READY\\n");
  await new Promise(() => {});
});`;
      const out = await runChild(code, { onLine: (child, text) => text.includes("READY") && !child.killed && child.kill(sig) });
      const issued = JSON.parse(readFileSync(join(s.regDir, "registration.json"), "utf8")).client_id;
      assert.deepEqual([out.status, out.stderr.trim().split("\n").at(-1)], [sig === "SIGTERM" ? 143 : 130, "grant=g1 revoked=yes"]);
      assert.deepEqual(records(s.oauth, "revoke").map((r) => [r.token_type_hint, r.client_id === issued, r.token_kind, r.client_matches]), [["refresh_token", true, "refresh", true]]);
      assert.equal(s.minted.filter((m) => m.kind === "access").some((m) => s.oauth.isAccessToken(m.value)), false);
    } finally {
      await s.close();
    }
  });
}

test("no token value reaches a returned object, a record, stdout or stderr", async () => {
  const s = await setup({ fake: { bodyLimit: 1024 * 1024 } });
  try {
    const code = `${childPrelude(s.fake.url, s.regDir)}
const { value, revocations } = await live.withGrants(client, async () => {
  const l1 = await live.rowL1(client);
  const l2 = await live.rowL2(client, l1.grant);
  const proxy = await live.startRecordingProxy(client, l1.grant);
  const r = await fetch(proxy.url + "/v1/responses", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "gpt-5.5", stream: true, store: false, input: [{ role: "user", content: "hi" }] }) });
  await r.text();
  await proxy.close();
  const l3 = live.l3Outcomes(proxy.records);
  const l4 = await live.rowL4(client, l1.grant, { model: "gpt-5.5" });
  const l5 = await live.rowL5Refresh(client, l1.grant);
  const l6 = await live.rowL6(client, l1.grant);
  const replay = await live.rowL5Replay(client, l1.grant);
  const failed = await client.signIn({ signal: AbortSignal.abort() }).catch((e) => ({ code: e.code, facts: e.facts, message: e.message }));
  return { l1, l2, records: proxy.records, l3, l4, l5, l6, replay, failed, spend: client.spend(), facts: client.grantFacts(l1.grant), inspect: (await import("node:util")).inspect(client, { showHidden: true, depth: 5 }) };
});
process.stdout.write(JSON.stringify({ value, revocations }));`;
    const out = await runChild(code);
    assert.equal(out.status, 0, out.stderr);
    const result = JSON.parse(out.stdout);
    assert.deepEqual([result.value.l1.sign_in, result.value.l4.outcome, result.value.l6.same_host_reregistration, result.value.replay.replay, result.value.failed.code], ["ok", "zstd_ok", "accepted", "refused", "cancelled"]);
    assert.deepEqual(result.revocations.map((r) => r.revoked), ["yes", "yes", "yes"]);
    const values = s.minted.map((m) => m.value);
    assert.equal(values.length > 10, true);
    const haystacks = { stdout: out.stdout, stderr: out.stderr, oauth_records: JSON.stringify(s.oauth.records), fake_requests: JSON.stringify(s.fake.requests), registration: readFileSync(join(s.regDir, "registration.json"), "utf8") };
    for (const [name, text] of Object.entries(haystacks)) {
      for (const v of values) {
        const tail = v.split(".")[2] || v;
        assert.equal(text.includes(v), false, `${name} holds a token`);
        assert.equal(text.includes(tail.slice(0, 16)) || text.includes(tail.slice(-16)), false, `${name} holds part of a token`);
      }
    }
    assert.equal(s.minted.filter((m) => m.kind === "access").some((m) => s.oauth.isAccessToken(m.value)), false);
  } finally {
    await s.close();
  }
});

test("production endpoints are fixed and only a loopback test origin replaces them", () => {
  const prod = { issuer: "https://auth.openai.com", api: "https://api.openai.com" };
  assert.deepEqual({ ...live.createLiveClient({ env: {} }).endpoints }, prod);
  const redirectish = { OPENAI_BASE_URL: "http://127.0.0.1:9", OPENAI_API_BASE: "http://127.0.0.1:9", ALETHIO_TEST_OPENAI: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9", https_proxy: "http://127.0.0.1:9" };
  assert.deepEqual({ ...live.createLiveClient({ env: redirectish }).endpoints }, prod);
  const refusals = [{ NODE_USE_ENV_PROXY: "1" }, { NODE_OPTIONS: "--use-env-proxy" }, { NODE_EXTRA_CA_CERTS: "/tmp/ca.pem" }, { NODE_TLS_REJECT_UNAUTHORIZED: "0" }].map((env) => {
    try {
      live.createLiveClient({ env });
      return null;
    } catch (e) {
      return [e.code, e.facts.name];
    }
  });
  assert.deepEqual(refusals, [["env_refused", "NODE_USE_ENV_PROXY"], ["env_refused", "NODE_OPTIONS"], ["env_refused", "NODE_EXTRA_CA_CERTS"], ["env_refused", "NODE_TLS_REJECT_UNAUTHORIZED"]]);
  const origins = ["https://auth.example.test", "http://10.0.0.1:80", "http://127.0.0.1:1/v1", "http://evil.example", "http://127.0.0.1.evil.example:80", "file:///etc"].map((o) => {
    try {
      live.createLiveClient({ testOrigin: o });
      return "accepted";
    } catch (e) {
      return e.code;
    }
  });
  assert.deepEqual(origins, Array(6).fill("test_origin_refused"));
  assert.deepEqual({ ...live.createLiveClient({ testOrigin: "http://127.0.0.1:4321" }).endpoints }, { issuer: "http://127.0.0.1:4321", api: "http://127.0.0.1:4321" });
});

test("an OpenID configuration naming another host is refused for the endpoints the client uses", () => {
  const pins = live.pinsFor();
  const doc = {
    issuer: "https://auth.openai.com",
    authorization_endpoint: "https://auth.openai.com/api/accounts/authorize",
    token_endpoint: "https://auth.openai.com/api/accounts/oauth/token",
    revocation_endpoint: "https://auth.openai.com/oauth/revoke",
    jwks_uri: "https://auth.openai.com/.well-known/jwks.json",
    userinfo_endpoint: "https://chatgpt.example/userinfo",
    op_policy_uri: "https://openai.example/policies",
  };
  const ok = live.checkOpenidConfig(doc, pins);
  assert.deepEqual([ok.refused, ok.foreign, ok.endpoints.token, Object.keys(ok.hosts)], [
    null, ["userinfo_endpoint"], "https://auth.openai.com/api/accounts/oauth/token", ["authorization_endpoint", "jwks_uri", "revocation_endpoint", "token_endpoint", "userinfo_endpoint"],
  ]);
  const cases = [
    { token_endpoint: "https://evil.example/token" },
    { token_endpoint: "http://auth.openai.com/api/accounts/oauth/token" },
    { revocation_endpoint: undefined },
    { jwks_uri: "https://user:pw@auth.openai.com/jwks" },
    { issuer: "https://auth.openai.com.evil.example" },
  ].map((patch) => live.checkOpenidConfig({ ...doc, ...patch }, pins).refused);
  assert.deepEqual(cases, ["token_endpoint", "token_endpoint", "revocation_endpoint", "jwks_uri", "issuer"]);
});

test("a fake whose configuration names an unpinned host gets no authorize request", async () => {
  const s = await setup({ oauth: { discoveryPatch: { token_endpoint: "http://127.0.0.2:9/token" } } });
  try {
    const l1 = await live.rowL1(s.client);
    assert.deepEqual([l1.sign_in, l1.refused, l1.foreign_endpoints, l1.grant], ["config_refused", "token_endpoint", ["token_endpoint"], null]);
    assert.deepEqual([s.opened.length, records(s.oauth, "authorize").length], [0, 0]);
  } finally {
    await s.close();
  }
});

test("importing the module and making a production client touches no file, port or host", async () => {
  const home = mkdtempSync(join(tmpdir(), "m52-live-home-"));
  try {
    const code = `const live = await import(${JSON.stringify(LIVE_URL)});
await import(${JSON.stringify(OAUTH_URL)});
live.createLiveClient({ env: {} });
process.stdout.write(JSON.stringify(process.getActiveResourcesInfo().filter((r) => !/TTY|Pipe|FSReqCallback|Timeout/.test(r))));`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], { env: { PATH: process.env.PATH, HOME: home }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (c) => (stdout += c));
    const status = await new Promise((ok) => child.on("exit", ok));
    assert.deepEqual([status, stdout, readdirSync(home), existsSync(join(home, "Library"))], [0, "[]", [], false]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
