// The Worker's git and repo routes (docs/M4-PLAN.md §1.8, §1.11), in index.ts's route-table shape so
// the table takes them as they are. Git is node-bearer only: the node fixed `<pusher>` from the
// session's own token before it forwarded the request (§1.7), and `refusedPusher` checks that the
// node may act as it.
import { parseApi, type NodeId } from "@alethio/protocol";
import { repo, session, user, type Env } from "../env.ts";
import { GRANT, READ, type Ctx, type Route } from "../scope.ts";
import { fail, failure, json } from "../util.ts";
import { MIRROR_URL } from "./mirror.ts";
import { PUSHER, trunkOk } from "./receive.ts";


const NAME = "([a-z][a-z0-9-]{0,31})";
/** Headers git's smart HTTP needs on the way to RepoDO; everything else, credentials included, stays behind. */
const FORWARD = ["content-type", "content-encoding", "accept", "git-protocol"];


/** Why `node` may not use git on `name` as `pusher` (docs/REMOTE-MACHINES-PLAN.md §1.3), or null. */
async function refusedPusher(env: Env, node: NodeId, name: string, pusher: string): Promise<string | null> {
  if (pusher === "import") return (await user(env).isHome(node)) ? null : "only the home machine can import or clone a whole repo";
  const s = await session(env, `session:${pusher}`).gitRepo();
  return s && s.node === node && s.repo === name ? null : `this machine runs no session ${pusher} on repo ${name}`;
}

async function git(c: Ctx): Promise<Response> {
  const [name, pusher] = c.params as [string, string];
  if (!PUSHER.test(pusher)) return new Response("not found\n", { status: 404 });
  const refused = await refusedPusher(c.env, c.who as NodeId, name, pusher);
  // 403, not 401: git answers a 401 by asking for credentials.
  if (refused) return new Response(`${refused}\n`, { status: 403 });
  const op = c.url.pathname.slice(`/git/${name}/a/${pusher}/`.length);
  const headers = new Headers({ "x-alethio-repo": name, "x-alethio-pusher": pusher });
  for (const h of FORWARD) {
    const v = c.req.headers.get(h);
    if (v) headers.set(h, v);
  }
  return repo(c.env, name).fetch(new Request(`http://repo/${op}${c.url.search}`, { method: c.req.method, headers, body: c.req.body }));
}

const badRequest = () => failure(fail(400, { error: "bad_request" }));

async function put(c: Ctx): Promise<Response> {
  const name = c.params[0]!;
  const parsed = parseApi("repo_put_request", await c.req.text());
  if (!parsed.ok) return badRequest();
  const { trunk, mirror } = parsed.value;
  if ((trunk !== undefined && !trunkOk(trunk)) || (mirror && !MIRROR_URL.test(mirror.url))) return badRequest();
  const stub = repo(c.env, name);
  await stub.createRepo(name, trunk ?? (await stub.view())?.trunk ?? "main");
  if (mirror !== undefined) {
    const refused = await stub.setMirror(mirror);
    if (refused) return failure(refused);
  }
  await user(c.env).registerObject(`repo:default:${name}`, "RepoDO");
  const view = (await stub.view())!;
  return json({ repo: view.repo, trunk: view.trunk, refs: view.refs });
}

async function list(c: Ctx): Promise<Response> {
  const names = (await user(c.env).listObjects("RepoDO")).map((n) => n.slice("repo:default:".length)).sort();
  const views = await Promise.all(names.map((n) => repo(c.env, n).view()));
  return json(views.filter((v) => v !== null).map((v) => ({ repo: v.repo, trunk: v.trunk, tip: v.refs.find((r) => r.name === `refs/heads/${v.trunk}`)?.tip ?? null, mirror: v.mirror })));
}

async function refs(c: Ctx): Promise<Response> {
  const view = await repo(c.env, c.params[0]!).view();
  return view ? json(view.refs) : failure(fail(404, { error: "not_found" }));
}

export const REPO_ROUTES: Route[] = [
  ["GET", new RegExp(`^/git/${NAME}/a/([^/]+)/info/refs$`), "node", false, git],
  ["POST", new RegExp(`^/git/${NAME}/a/([^/]+)/git-upload-pack$`), "node", false, git],
  ["POST", new RegExp(`^/git/${NAME}/a/([^/]+)/git-receive-pack$`), "node", true, git],
  ["GET", /^\/api\/repos$/, READ, false, list],
  ["GET", new RegExp(`^/api/repos/${NAME}/refs$`), READ, false, refs],
  ["PUT", new RegExp(`^/api/repos/${NAME}$`), GRANT, true, put],
];
