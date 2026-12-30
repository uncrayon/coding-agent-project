// A real workerd with the repo remote (G's test stack) for the node's repo provider tests. Prints
// one JSON line with the URL and the paired node's bearer, creates the repos named in argv, then
// answers each repo name read from stdin with the ulid of a new session on it, pinned to that
// node, and stops workerd when stdin closes.
import { createInterface } from "node:readline";
import { gitStack } from "../../../control-plane/test/git-stack.ts";

const repos = process.argv.slice(2);
const s = await gitStack();
for (const name of repos) {
  const r = await s.api(`/api/repos/${name}`, { method: "PUT", body: { trunk: "main" } });
  if (r.status !== 200) throw new Error(`PUT /api/repos/${name}: ${r.status} ${JSON.stringify(r.body)}`);
}
console.log(JSON.stringify({ url: s.url, token: s.token, node: s.node, data: s.data }));
for await (const repo of createInterface({ input: process.stdin })) console.log(await s.session(repo));
await s.stop();
process.exit(0);
