import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_ALLOW, workersHost } from "./forward.mjs";

const cloudflare = (t, answers) => {
  t.mock.method(globalThis, "fetch", async (url) => {
    const [status, body] = answers[new URL(url).pathname];
    return new Response(JSON.stringify(body), { status });
  });
  const saved = process.env.CLOUDFLARE_ACCOUNT_ID;
  delete process.env.CLOUDFLARE_ACCOUNT_ID;
  t.after(() => saved !== undefined && (process.env.CLOUDFLARE_ACCOUNT_ID = saved));
};

test("workersHost is the Worker's name under the account's subdomain", async (t) => {
  cloudflare(t, {
    "/client/v4/accounts": [200, { result: [{ id: "a1" }] }],
    "/client/v4/accounts/a1/workers/subdomain": [200, { result: { subdomain: "someone" } }],
  });
  assert.equal(await workersHost("alethio-dev"), "alethio-dev.someone.workers.dev");
  assert.deepEqual(DEFAULT_ALLOW, ["api.deepseek.com:443"]);
});

test("workersHost says what to set when Cloudflare does not answer for the token", async (t) => {
  cloudflare(t, { "/client/v4/accounts": [401, { success: false }] });
  await assert.rejects(workersHost("alethio-dev"), /cannot resolve the account's workers\.dev subdomain for alethio-dev \(set CLOUDFLARE_API_TOKEN.*GET \/accounts: 401/);
});
