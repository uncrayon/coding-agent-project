// A real workerd with the repo remote (G's test stack) for the node's repo provider tests. Prints
// one JSON line with the URL and the paired node's bearer, creates the repos named in argv, and
// stops workerd when stdin closes.
import { gitStack } from "../../../control-plane/test/git-stack.ts";

const port = Number(process.argv[2]);
const repos = process.argv.slice(3);
const s = await gitStack(port);
for (const name of repos) {
  const r = await s.api(`/api/repos/${name}`, { method: "PUT", body: { trunk: "main" } });
  if (r.status !== 200) throw new Error(`PUT /api/repos/${name}: ${r.status} ${JSON.stringify(r.body)}`);
}
console.log(JSON.stringify({ url: s.url, token: s.token, node: s.node, data: s.data }));
process.stdin.resume();
process.stdin.on("end", async () => {
  await s.stop();
  process.exit(0);
});
