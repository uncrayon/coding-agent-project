// What a node's bearer reaches on /git (docs/REMOTE-MACHINES-PLAN.md §1.3): the repo of a session
// that runs on that node, and the whole repo for `import` only from the home machine.
import type { NodeId, SessionId } from "@alethio/protocol";
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { AGENT_CAPABILITIES, FakeNode } from "../dev/fake-node.ts";
import { gitStack, seedRepo, type GitStack } from "./git-stack.ts";
import { until } from "./lib.ts";
import { deployment, type Deployment } from "./repl-stack.ts";

const SERVICES = ["git-upload-pack", "git-receive-pack"] as const;
const UNKNOWN = "01JB4TWKCRQRP9P82N4BENY100";
const CAPS = { ...AGENT_CAPABILITIES, workspaces: [{ provider: "repo" as const, ready: true, detail: null }] };

const refs = (url: string, token: string, repo: string, pusher: string, service: string = "git-receive-pack") =>
  fetch(`${url}/git/${repo}/a/${pusher}/info/refs?service=${service}`, { headers: { authorization: `Bearer ${token}` } });
const status = async (url: string, token: string, repo: string, pusher: string, service?: string) => (await refs(url, token, repo, pusher, service)).status;

/** Every request git makes, as `token`: both advertisements and both POSTs, each as [status, body]. */
async function everyRequest(url: string, token: string, repo: string, pusher: string): Promise<[number, string][]> {
  const posts = SERVICES.map((op) => fetch(`${url}/git/${repo}/a/${pusher}/${op}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: "0000" }));
  const all = await Promise.all([...SERVICES.map((service) => refs(url, token, repo, pusher, service)), ...posts]);
  return Promise.all(all.map(async (r) => [r.status, await r.text()] as [number, string]));
}
const refusal = (pusher: string, repo: string) => `this machine runs no session ${pusher} on repo ${repo}\n`;

describe("git-access", () => {
  let s: GitStack;
  let b: { node: string; token: string };
  let seed: string;
  let a1: string, b1: string, b2: string;
  const fakes: FakeNode[] = [];
  const connect = async (node: string, token: string) => {
    const f = await FakeNode.connect(s.url, token, node as NodeId);
    await f.hello(node === s.node ? "a" : "b", CAPS);
    fakes.push(f);
    return f;
  };
  const refused = async (token: string, repo: string, pusher: string) => assert.deepEqual(await everyRequest(s.url, token, repo, pusher), Array(4).fill([403, refusal(pusher, repo)]));

  before(async () => {
    s = await gitStack();
    b = await s.enroll("b");
    seed = join(s.tmp, "seed");
    seedRepo(seed, [{ "README.md": "access\n" }]);
    for (const repo of ["r1", "r2"]) await s.git(seed, ["push", "-q", s.remote(repo, "import"), "main"]);
    [a1, b1, b2] = [await s.session("r1"), await s.session("r1", b.node), await s.session("r2", b.node)];
  });
  after(async () => {
    for (const f of fakes) f.close();
    await s.stop();
  });

  test("a machine fetches and pushes as its own session on that session's repo", async () => {
    await s.git(seed, ["push", "-q", s.remote("r1", b1), `main:alethio/${b1}`], { token: b.token });
    const shown = await s.git(seed, ["ls-remote", s.remote("r1", b1)], { token: b.token });
    assert.match(shown.out, new RegExp(`refs/heads/alethio/${b1}`));
  });

  test("another machine's session, another repo and an unknown session are refused alike", async () => {
    await refused(b.token, "r1", a1);
    await refused(b.token, "r1", b2);
    await refused(b.token, "r1", UNKNOWN);
    await refused(s.token, "r1", b1);
  });

  test("a session whose workspace is not on the repo remote reaches no repo", async () => {
    const r = await s.api("/api/sessions", { body: { client_request_id: "crq-local", prompt: "local", node: b.node, harness: "codex", model: "deepseek-flash", repo: { provider: "node_local", node: b.node, name: "r1" } } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    await refused(b.token, "r1", String(r.body.session).slice("session:".length));
  });

  test("only the home machine can import or clone a whole repo", async () => {
    assert.deepEqual(await everyRequest(s.url, b.token, "r1", "import"), Array(4).fill([403, "only the home machine can import or clone a whole repo\n"]));
    for (const service of SERVICES) assert.equal(await status(s.url, s.token, "r1", "import", service), 200);
  });

  test("a parent's snapshot reaches its child on another machine, and the child's branch reaches the parent", async () => {
    await s.git(seed, ["push", "-q", s.remote("r1", a1), `main:alethio/snap/${a1}/call`]);
    const child = join(s.tmp, "child");
    await s.git(s.tmp, ["clone", "-q", s.remote("r1", b1), child], { token: b.token });
    await s.git(child, ["rev-parse", `origin/alethio/snap/${a1}/call`]);
    const parent = join(s.tmp, "parent");
    await s.git(s.tmp, ["clone", "-q", s.remote("r1", a1), parent]);
    await s.git(parent, ["rev-parse", `origin/alethio/${b1}`]);
  });

  test("an ended session keeps git for 24 h from its first terminal status, whatever it appends later", async () => {
    const ulid = await s.session("r1", b.node);
    const session = `session:${ulid}` as SessionId;
    const node = await connect(b.node, b.token);
    node.ack(await node.job(session));
    await node.emit(session, [
      { type: "status", payload: { state: "starting" } },
      { type: "status", payload: { state: "running", turn: 1 } },
      { type: "status", payload: { state: "done" } },
      { type: "error", payload: { where: "workspace", message: "a later event" } },
      { type: "status", payload: { state: "failed" } },
    ]);
    node.close();
    const endedAgo = (hours: number) =>
      s.edit(
        [`UPDATE events SET ts = '${new Date(Date.now() - hours * 3_600_000).toISOString()}' WHERE type = 'status' AND json_extract(payload, '$.state') = 'done'`],
        `SELECT 1 FROM meta WHERE key = 'info' AND instr(value, '${ulid}') > 0`,
        "SessionDO",
      );
    await endedAgo(23);
    await s.git(seed, ["push", "-q", s.remote("r1", ulid), `main:alethio/${ulid}`], { token: b.token });
    await endedAgo(25);
    await refused(b.token, "r1", ulid);
  });

  test("after an offline move the old machine is refused and the new one accepted", async () => {
    await connect(s.node, s.token);
    const away = await connect(b.node, b.token);
    away.close();
    await away.closed;
    const r = await s.api("/api/sessions", { body: { client_request_id: "crq-move", prompt: "move", node: b.node, nodes: "any", harness: "codex", model: "deepseek-flash", repo: { provider: "remote", repo: "r1", base: "refs/heads/main" }, on_offline: "move", move_after_ms: 10_000 } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const ulid = String(r.body.session).slice("session:".length);
    assert.deepEqual([await status(s.url, b.token, "r1", ulid), await status(s.url, s.token, "r1", ulid)], [200, 403]);
    await until("the move", async () => (await status(s.url, s.token, "r1", ulid)) === 200, 30_000);
    await refused(b.token, "r1", ulid);
  });
});

describe("git-access: the home machine", () => {
  let s: GitStack;
  const importAs = (token: string) => status(s.url, token, "r1", "import");
  const remove = (node: string) => s.edit([`UPDATE devices SET revoked_at = '${new Date().toISOString()}' WHERE device_id = '${node}'`], `SELECT 1 FROM devices WHERE device_id = '${node}'`, "UserDO");

  before(async () => {
    s = await gitStack();
  });
  after(() => s.stop());

  test("the first machine is home; a removed home passes to the next one enrolled, never to one already there", async () => {
    const early = await s.enroll("early");
    assert.deepEqual([await importAs(s.token), await importAs(early.token)], [200, 403]);
    await remove(s.node);
    assert.deepEqual([await importAs(s.token), await importAs(early.token)], [401, 403]);
    const next = await s.enroll("next");
    const late = await s.enroll("late");
    assert.deepEqual([await importAs(early.token), await importAs(next.token), await importAs(late.token)], [403, 200, 403]);
    await remove(next.node);
    const last = await s.enroll("last");
    assert.deepEqual([await importAs(early.token), await importAs(late.token), await importAs(last.token)], [403, 403, 200]);
  });
});

describe("git-access on a replica", () => {
  let L: Deployment;
  let R: Deployment;
  let home: { node: string; token: string };
  let other: { node: string; token: string };
  let ulid = "";

  before(async () => {
    L = await deployment("local", 1);
    R = await deployment("cf", 2);
    const post = async (path: string, body: unknown, cookie = "") => {
      const r = await fetch(`${L.url}${path}`, { method: "POST", headers: { "content-type": "application/json", origin: L.url, cookie }, body: JSON.stringify(body) });
      assert.equal(r.status, 200, `${path}: ${await r.clone().text()}`);
      return r;
    };
    home = (await (await post("/api/pair/claim", { code: L.codes.node, kind: "node", name: "home" })).json()) as typeof home;
    const cookie = (await post("/api/pair/claim", { code: L.codes.device, kind: "device", name: "phone" })).headers.get("set-cookie")!.split(";")[0]!;
    const { code } = (await (await post("/api/pair/codes", { kind: "node" }, cookie)).json()) as { code: string };
    other = (await (await post("/api/pair/claim", { code, kind: "node", name: "other" })).json()) as typeof other;
    const created = (await (await post("/api/sessions", { client_request_id: "crq-replica", prompt: "replica", node: other.node, harness: "codex", model: "deepseek-flash", repo: { provider: "remote", repo: "r1", base: "refs/heads/main" } }, cookie)).json()) as { session: string };
    ulid = created.session.slice("session:".length);
    await post("/api/replication/deployments", { url: R.url, sync: null, client_request_id: "git-access-rep" }, cookie);
    await until("the session on the replica", async () => (await status(R.url, other.token, "r1", ulid)) === 200, 40_000);
  });
  after(async () => {
    for (const d of [L, R]) await d?.stop();
  });

  test("the replica serves the session's machine and the home machine, and refuses the others", async () => {
    assert.equal(await status(R.url, home.token, "r1", ulid), 403);
    assert.deepEqual([await status(R.url, home.token, "r1", "import"), await status(R.url, other.token, "r1", "import")], [200, 403]);
  });
});
