import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type { NodeId } from "@alethio/protocol";
import { FakeNode } from "../dev/fake-node.ts";
import { createSession, freePort, paired, stack, type Paired, type Stack } from "./lib.ts";

const PORT = await freePort();

const skill = (name: string, extra: object = {}) => ({ kind: "skill", name, description: "Says hello.", body: "Say hello.", files: [], ...extra });
const server = (extra: object = {}) => ({ kind: "mcp_server", name: "ticket", command: "/usr/bin/node", args: ["mcp-ticket.mjs"], env: [["MODE", "stdio"]], secret_env: ["TICKET_SECRET"], ...extra });
const policy = (verdict: string) => ({ kind: "tool_policy", name: "default", rules: [{ id: "ticket", server: "ticket", tool: "ticket", harnesses: null, verdict }], default_verdict: "deny" });

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v);
}

describe("registry", () => {
  let s: Stack;
  let p: Paired;

  before(async () => {
    s = await stack(PORT);
    p = await paired(s);
  });
  after(async () => s.stop());

  const put = (item: { kind: string; name: string }, o: { cookie?: string; headers?: Record<string, string> } = {}) =>
    s.api(`/api/registry/items/${item.kind}/${encodeURIComponent(item.name)}`, { method: "PUT", body: item, cookie: o.cookie ?? p.cookie, ...(o.headers ? { headers: o.headers } : {}) });
  const del = (kind: string, name: string) => s.api(`/api/registry/items/${kind}/${name}`, { method: "DELETE", cookie: p.cookie });
  const current = async () => (await s.api("/api/registry", { cookie: p.cookie })).body;
  const at = (v: number) => s.api(`/api/registry/versions/${v}`, { cookie: p.cookie });

  test("put bumps version and snapshot sha changes", async () => {
    const before = await current();
    const r = await put(skill("greet"));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body, { version: before.version + 1 });
    const after = await current();
    assert.equal(after.version, before.version + 1);
    assert.notEqual(after.sha256, before.sha256);
    assert.equal(after.sha256, createHash("sha256").update(canonical(after.items)).digest("hex"), "sha256 is over the canonical JSON of the items");
    assert.deepEqual((await put(skill("greet"))).body, { version: after.version }, "putting the live item again changes nothing");
  });

  test("old version snapshot is unchanged", async () => {
    await put(skill("stable", { body: "one" }));
    const v1 = await current();
    await put(skill("stable", { body: "two" }));
    const old = await at(v1.version);
    assert.equal(old.status, 200);
    assert.deepEqual(old.body, v1);
    assert.equal(old.body.items.find((i: { name: string }) => i.name === "stable").body, "one");
    assert.equal((await at(v1.version + 50)).status, 404);
    const empty = await at(0);
    assert.deepEqual(empty.body, { version: 0, sha256: createHash("sha256").update("[]").digest("hex"), items: [] });
  });

  test("snapshot items are sorted by kind then name and keep only known keys", async () => {
    await put({ ...server(), extra: "dropped" } as never);
    await put(skill("alpha"));
    const items: { kind: string; name: string }[] = (await current()).items;
    const keys = items.map((i) => `${i.kind}/${i.name}`);
    assert.deepEqual(keys, [...keys].sort());
    assert.equal("extra" in items.find((i) => i.kind === "mcp_server")!, false);
  });

  test("delete bumps version", async () => {
    await put(skill("doomed"));
    const before = await current();
    const r = await del("skill", "doomed");
    assert.deepEqual(r.body, { version: before.version + 1 });
    assert.equal((await current()).items.some((i: { name: string }) => i.name === "doomed"), false);
    assert.equal((await del("skill", "doomed")).status, 404);
    assert.equal((await del("widget", "x")).status, 404);
  });

  test("node token cannot write registry", async () => {
    const asNode = { headers: { authorization: `Bearer ${p.token}` }, cookie: "" };
    assert.equal((await put(skill("nope"), asNode)).status, 401);
    assert.equal((await put(skill("nope"), { cookie: `alethio_device=${p.token}` })).status, 401);
    assert.equal((await s.api("/api/registry", { headers: { authorization: `Bearer ${p.token}` } })).status, 401);
    assert.equal((await s.api("/api/registry/items/skill/nope", { method: "PUT", body: skill("nope"), cookie: p.cookie, origin: "http://evil.example" })).status, 403);
  });

  test("bad skill name 400", async () => {
    for (const name of ["../x", "Upper", "-lead", "a".repeat(65)]) {
      const r = await put(skill(name));
      assert.equal(r.status, 400, name);
      assert.equal(r.body.error, "bad_item");
    }
    const mismatch = await s.api("/api/registry/items/skill/other", { method: "PUT", body: skill("greet"), cookie: p.cookie });
    assert.equal(mismatch.body.error, "bad_item", "body name differs from the path");
  });

  test("bad mcp server names and commands 400", async () => {
    for (const bad of [{ name: "a__b" }, { name: "x".repeat(17) }, { command: "node" }]) {
      const item = server(bad);
      assert.equal((await put(item)).body.error, "bad_item", JSON.stringify(bad));
    }
  });

  test("secret_env deepseek 400", async () => {
    for (const secret of ["deepseek", "provider/deepseek", "../x"]) {
      const r = await put(server({ secret_env: [secret] }));
      assert.equal(r.status, 400);
      assert.equal(r.body.error, "bad_item", secret);
    }
    assert.equal((await put(server({ env: [["TICKET_SECRET", "x"]] }))).body.error, "bad_item", "a name in both env and secret_env");
  });

  test("skill file path with backslash 400", async () => {
    const bad = ["a\\b.md", "/abs.md", "a/../b.md", "./a.md", "a//b.md", ".alethio/x", "a\u0001.md", "SKILL.md", `${"x".repeat(256)}.md`];
    for (const path of bad) {
      const r = await put(skill("files", { files: [{ path, content: "x" }] }));
      assert.equal(r.status, 400, path);
      assert.equal(r.body.error, "bad_item", path);
    }
    const twins = await put(skill("files", { files: [{ path: "Ref.md", content: "a" }, { path: "ref.md", content: "b" }] }));
    assert.equal(twins.body.error, "bad_item", "paths equal after case folding");
    const big = await put(skill("files", { files: [{ path: "big.md", content: "x".repeat((64 << 10) + 1) }] }));
    assert.equal(big.body.error, "bad_item", "a file over 64 KiB");
    assert.equal((await put(skill("files", { files: [{ path: "refs/notes.md", content: "ok" }] }))).status, 200);
  });

  test("ask verdict 400 unsupported_verdict", async () => {
    const r = await put(policy("ask"));
    assert.equal(r.status, 400);
    assert.deepEqual(r.body, { error: "unsupported_verdict" });
    assert.equal((await put(policy("allow"))).status, 200);
    assert.equal((await put({ ...policy("allow"), name: "other" })).body.error, "bad_item");
  });

  test("over 512 KiB 413", async () => {
    const files = Array.from({ length: 7 }, (_, i) => ({ path: `f${i}.md`, content: "y".repeat(60 << 10) }));
    assert.equal((await put(skill("big-one", { files }))).status, 200, "420 KiB fits");
    const r = await put(skill("big-two", { files: files.slice(0, 2) }));
    assert.equal(r.status, 413, "the snapshot would pass 512 KiB");
    assert.deepEqual(r.body, { error: "too_large" });
    const raw = await s.api("/api/registry/items/skill/huge", { method: "PUT", body: JSON.stringify({ pad: "z".repeat(513 << 10) }), cookie: p.cookie });
    assert.equal(raw.status, 413, "a body over the cap is refused before parsing");
    assert.equal((await del("skill", "big-one")).status, 200);
  });

  describe("sessions", () => {
    let fake: FakeNode;
    before(async () => {
      fake = await FakeNode.connect(s.url, p.token, p.node as NodeId);
      await fake.hello();
    });
    after(() => fake.close());

    test("job carries the snapshot of the version at create", async () => {
      await put(skill("greet", { body: "at create" }));
      const snap = await current();
      const session = await createSession(s, p);
      const job = await fake.job(session as never);
      fake.ack(job);
      assert.equal(job.body.kind, "start_session");
      assert.deepEqual((job.body as unknown as { registry: unknown }).registry, snap);
      const list = (await s.api("/api/sessions", { cookie: p.cookie })).body;
      assert.equal(list.find((x: { session: string }) => x.session === session).registry_version, snap.version);
    });

    test("registry edit after create does not change the job", async () => {
      const snap = await current();
      const session = await createSession(s, p);
      await put(skill("greet", { body: "after create" }));
      assert.notEqual((await current()).sha256, snap.sha256);
      const job = await fake.job(session as never);
      fake.ack(job);
      assert.deepEqual((job.body as unknown as { registry: unknown }).registry, snap);
    });

    test("M1 create body without effort works", async () => {
      const session = await createSession(s, p);
      const job = await fake.job(session as never);
      fake.ack(job);
      assert.equal((job.body as unknown as { effort: unknown }).effort, null);
      const r = await s.api("/api/sessions", {
        cookie: p.cookie,
        body: { client_request_id: "crq-effort", prompt: "x", node: p.node, harness: "codex", model: "deepseek-flash", effort: "low", repo: { provider: "node_local", node: p.node, name: "scratch" } },
      });
      assert.equal(r.status, 200);
      const low = await fake.job(r.body.session);
      fake.ack(low);
      assert.equal((low.body as unknown as { effort: unknown }).effort, "low");
      const list = (await s.api("/api/sessions", { cookie: p.cookie })).body;
      assert.equal(list.find((x: { session: string }) => x.session === r.body.session).effort, "low");
      const bad = await s.api("/api/sessions", {
        cookie: p.cookie,
        body: { client_request_id: "crq-ultra", prompt: "x", node: p.node, harness: "codex", model: "deepseek-flash", effort: "ultra", repo: { provider: "node_local", node: p.node, name: "scratch" } },
      });
      assert.equal(bad.status, 400);
    });
  });
});
