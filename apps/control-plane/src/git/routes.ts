// The Worker's git and repo routes (docs/M4-PLAN.md §1.8, §1.11), in index.ts's route-table shape so
// the table takes them as they are. Git is node-bearer only: the node fixed `<pusher>` from the
// session's own token before it forwarded the request (§1.7).
import { parseApi } from "@alethio/protocol";
import { repo, user, type Env } from "../env.ts";
import { fail, failure, json } from "../util.ts";
import { MIRROR_URL } from "./mirror.ts";
import { PUSHER, trunkOk } from "./receive.ts";

type Auth = "none" | "device" | "node";
interface Ctx {
  req: Request;
  env: Env;
  url: URL;
  params: string[];
  who: string;
}
export type RepoRoute = [method: string, path: RegExp, auth: Auth, writes: boolean, run: (c: Ctx) => Promise<Response>];

const NAME = "([a-z][a-z0-9-]{0,31})";
/** Headers git's smart HTTP needs on the way to RepoDO; everything else, credentials included, stays behind. */
const FORWARD = ["content-type", "content-encoding", "accept", "git-protocol"];


async function git(c: Ctx): Promise<Response> {
  const [name, pusher] = c.params as [string, string];
  if (!PUSHER.test(pusher)) return new Response("not found\n", { status: 404 });
  const op = c.url.pathname.slice(`/git/${name}/a/${pusher}/`.length);
  const headers = new Headers({ "x-alethio-repo": name, "x-alethio-pusher": pusher, "x-alethio-node": c.who });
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

export const REPO_ROUTES: RepoRoute[] = [
  ["GET", new RegExp(`^/git/${NAME}/a/([^/]+)/info/refs$`), "node", false, git],
  ["POST", new RegExp(`^/git/${NAME}/a/([^/]+)/git-upload-pack$`), "node", false, git],
  ["POST", new RegExp(`^/git/${NAME}/a/([^/]+)/git-receive-pack$`), "node", true, git],
  ["GET", /^\/api\/repos$/, "device", false, list],
  ["GET", new RegExp(`^/api/repos/${NAME}/refs$`), "device", false, refs],
  ["PUT", new RegExp(`^/api/repos/${NAME}$`), "device", true, put],
];
