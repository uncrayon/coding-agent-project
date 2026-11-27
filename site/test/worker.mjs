// The deployed shape of the site: scripts/deploy-site.sh joins site/index.html and site/worker.js into one
// _worker.js. This builds that file with the deploy script's own snippet and calls its fetch handler.
//
//   node site/test/worker.mjs [--site <dir>]   checks GET / and POST /api/signup against a fake D1 binding
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const repo = join(import.meta.dirname, "../..");

/** The `fetch` handler of the _worker.js that scripts/deploy-site.sh would upload for `siteDir`. */
export async function deployedWorker(siteDir = join(repo, "site")) {
  const deploy = readFileSync(join(repo, "scripts/deploy-site.sh"), "utf8");
  const snippet = deploy.match(/<<'JS'\n([\s\S]*?)\nJS\n/)?.[1];
  assert.ok(snippet, "scripts/deploy-site.sh still builds _worker.js with an inline node snippet");
  const work = mkdtempSync(join(tmpdir(), "alethio-site-"));
  try {
    const out = join(work, "_worker.mjs");
    execFileSync(process.execPath, ["-", join(siteDir, "index.html"), join(siteDir, "worker.js"), out], { input: snippet });
    return (await import(pathToFileURL(out).href)).default;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** A D1 stand-in that records every bound statement and reports `recent` rate rows. */
export function fakeDb(recent = 0) {
  const batches = [];
  const statement = (sql) => ({ sql, args: [], bind(...args) { return { ...this, args }; }, async first() { return { n: recent }; } });
  return { batches, prepare: statement, async batch(list) { batches.push(list.map(({ sql, args }) => ({ sql: sql.replace(/\s+/g, " ").trim(), args }))); } };
}

async function main() {
  const at = process.argv.indexOf("--site");
  const site = at > 0 ? resolve(process.argv[at + 1]) : join(repo, "site");
  const worker = await deployedWorker(site);
  const ctx = { waitUntil() {} };
  const call = (path, init = {}, db = fakeDb()) =>
    worker.fetch(new Request(`https://alethio.pages.dev${path}`, init), { DB: db }, ctx).then((r) => ({ r, db }));
  const post = (body, headers = { "content-type": "application/json", origin: "https://alethio.pages.dev" }) =>
    call("/api/signup", { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });

  const page = await call("/");
  assert.equal(page.r.status, 200);
  assert.equal(page.r.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(page.r.headers.get("cache-control"), "public, max-age=300");
  assert.equal(
    page.r.headers.get("content-security-policy"),
    "default-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  );
  assert.equal(await page.r.text(), readFileSync(join(site, "index.html"), "utf8"), "GET / serves site/index.html byte for byte");
  assert.equal((await call("/", { method: "HEAD" })).r.status, 200);
  assert.equal((await call("/", { method: "POST" })).r.status, 405);
  assert.equal((await call("/nope")).r.status, 404);

  const joined = await post({ email: " Person@Example.COM ", source: "hero", company: "" });
  assert.equal(joined.r.status, 200);
  assert.equal(joined.r.headers.get("content-type"), "application/json; charset=utf-8");
  assert.deepEqual(await joined.r.json(), { ok: true });
  const [rate, prune, insert] = joined.db.batches[0];
  assert.equal(rate.sql, "INSERT INTO rate (ip_hash, at) VALUES (?, ?)");
  assert.match(rate.args[0], /^[0-9a-f]{64}$/);
  assert.equal(prune.sql, "DELETE FROM rate WHERE at < ?");
  assert.match(insert.sql, /^INSERT INTO signups \(email, role, harnesses, country, source, created_at, updated_at\) VALUES/);
  assert.deepEqual(insert.args.slice(0, 5), ["person@example.com", null, null, null, "hero"]);

  const answered = await post({ email: "person@example.com", source: "alpha", role: "software-engineer", harnesses: ["pi", "claude-code", "pi", "other"] });
  assert.deepEqual(await answered.r.json(), { ok: true });
  assert.deepEqual(answered.db.batches[0][2].args.slice(0, 5), ["person@example.com", "software-engineer", "pi,claude-code", null, "alpha"]);

  const bad = await post({ email: "not-an-email", source: "hero", company: "" });
  assert.equal(bad.r.status, 400);
  assert.deepEqual(await bad.r.json(), { ok: false, error: "email" });

  const bot = await post({ email: "bot@example.com", source: "hero", company: "Acme" });
  assert.deepEqual([bot.r.status, await bot.r.json(), bot.db.batches], [200, { ok: true }, []]);

  const limited = await call("/api/signup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "a@b.co" }) }, fakeDb(10));
  assert.deepEqual([limited.r.status, await limited.r.json()], [429, { ok: false, error: "rate" }]);

  const form = await post("email=person%40example.com&source=alpha", { "content-type": "application/x-www-form-urlencoded" });
  assert.deepEqual([form.r.status, form.r.headers.get("location")], [303, "/?joined=1#alpha"]);
  const formBad = await post("email=nope&source=alpha", { "content-type": "application/x-www-form-urlencoded" });
  assert.deepEqual([formBad.r.status, formBad.r.headers.get("location")], [303, "/?error=email#alpha"]);

  const foreign = await post({ email: "a@b.co" }, { "content-type": "application/json", origin: "https://evil.example" });
  assert.deepEqual([foreign.r.status, await foreign.r.json()], [403, { ok: false, error: "origin" }]);

  console.log(`OK deployed worker: GET / serves ${site}/index.html, /api/signup contract unchanged`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) await main();
