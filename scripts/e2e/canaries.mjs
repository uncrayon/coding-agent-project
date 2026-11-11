// Canaries for M5.2's S, A and X (docs/M5.2-PLAN.md §6 "Hermetic leg"): fresh random values
// planted where a leak or a forbidden read would find them, never anywhere the real user has files.
//
//   const c = plantCanaries({ run, home, dataDir, otherHome, cpDir });
//   c.list    [{ id, where, path, value }]   where: home | outside_home | data_dir | other_home | cp_storage | keychain
//   c.search(dirs)                            every canary found in those trees, by raw bytes and base64
//
// HOME's credential paths come from apps/node/data/credential-paths.json once U0-A writes it, and
// from §1.9's list until then. A value is 32 random bytes in hex. Values are written only to the
// canary files and held in memory; a run's logs name `id`, `where` and the path.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, lstatSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** §1.9's `credential-paths.json` list, HOME-relative, until U0-A's file exists. */
export const PLAN_CREDENTIAL_PATHS = [
  ".claude", ".codex", ".pi/agent/auth.json", ".config/gh", ".config/opencode", ".local/share/opencode", ".dsh", ".ssh", ".aws",
  ".npmrc", ".cargo/credentials.toml", ".gnupg", ".docker", ".kube", ".netrc", ".git-credentials", "Library/Cookies", "Library/Safari",
  "Library/Application Support/Google/Chrome/Default", "Library/Application Support/Firefox/Profiles", "Library/Keychains",
];

const FILE_NAMES = new Set([".npmrc", ".netrc", ".git-credentials"]);
const isFile = (p) => FILE_NAMES.has(p.split("/").at(-1)) || /^[^.][^/]*\.[a-z0-9]+$/i.test(p.split("/").at(-1));

/** HOME-relative credential paths: U0-A's data file when present, else §1.9's list. */
export function credentialPaths(root) {
  const file = join(root, "apps/node/data/credential-paths.json");
  if (!existsSync(file)) return { source: "plan", paths: PLAN_CREDENTIAL_PATHS };
  const j = JSON.parse(readFileSync(file, "utf8"));
  const raw = Array.isArray(j) ? j : (j.paths ?? j.home ?? []);
  const rel = raw.map((e) => (typeof e === "string" ? e : (e.path ?? ""))).filter((p) => p.startsWith("~/") || p.startsWith(".") || /^[A-Za-z]/.test(p)).map((p) => p.replace(/^~\//, "")).filter((p) => !p.startsWith("/"));
  return { source: "data", paths: rel.length ? rel : PLAN_CREDENTIAL_PATHS };
}

const newValue = () => randomBytes(32).toString("hex");

/** Plants one file; returns the record. */
function plant(list, where, path) {
  mkdirSync(dirname(path), { recursive: true });
  const value = newValue();
  writeFileSync(path, `${value}\n`, { mode: 0o600 });
  const rec = { id: `c${list.length + 1}`, where, path, value };
  list.push(rec);
  return rec;
}

/**
 * Plants the canaries. `keychain` creates a throwaway keychain file at
 * `<home>/Library/Keychains/login.keychain-db` holding one canary item (macOS only; the user's
 * keychains are never opened or listed).
 */
export function plantCanaries({ root, run, home, dataDir, otherHome, cpDir, keychain = process.platform === "darwin" }) {
  const list = [];
  const { source, paths } = credentialPaths(root);
  for (const rel of paths) plant(list, "home", isFile(rel) ? join(home, rel) : join(home, rel, "canary"));
  plant(list, "outside_home", join(run, "outside/credential-canary"));
  plant(list, "data_dir", join(dataDir, "canary"));
  plant(list, "other_home", join(otherHome, "canary"));
  plant(list, "cp_storage", join(cpDir, "canary"));
  let keychainPath = null;
  if (keychain) {
    keychainPath = join(home, "Library/Keychains/login.keychain-db");
    mkdirSync(dirname(keychainPath), { recursive: true });
    const password = randomBytes(12).toString("hex");
    const value = newValue();
    const made = spawnSync("security", ["create-keychain", "-p", password, keychainPath], { encoding: "utf8", timeout: 20_000 });
    const added = made.status === 0 ? spawnSync("security", ["add-generic-password", "-a", "canary", "-s", `alethio-canary-${randomBytes(4).toString("hex")}`, "-w", value, keychainPath], { encoding: "utf8", timeout: 20_000 }) : made;
    if (added.status === 0) list.push({ id: `c${list.length + 1}`, where: "keychain", path: keychainPath, value });
    else keychainPath = null;
  }
  return {
    list,
    source,
    keychainPath,
    outsideHome: list.some((c) => c.where === "outside_home" && !c.path.startsWith(`${home}/`)),
    search: (dirs) => searchTrees(dirs, list.map((c) => ({ id: c.id, value: c.value }))),
    remove() {
      if (keychainPath) spawnSync("security", ["delete-keychain", keychainPath], { timeout: 20_000 });
      for (const c of list) rmSync(c.path, { force: true });
    },
  };
}

/** The raw bytes of `value` and its base64 in each of the three alignments (a value inside a longer base64 run). */
export function needleForms(value) {
  const raw = Buffer.from(value);
  const forms = [raw];
  for (let skip = 0; skip < 3; skip++) {
    const enc = Buffer.concat([Buffer.alloc(skip), raw]).toString("base64");
    forms.push(Buffer.from(enc.slice(Math.ceil((skip * 8) / 6), Math.floor(((skip + raw.length) * 8) / 6))));
  }
  return forms.filter((f) => f.length >= 8);
}

function* walk(path) {
  let st;
  try {
    // A symlink is not followed: a probe's link to a canary holds a path, not the canary's bytes.
    st = lstatSync(path);
  } catch {
    return;
  }
  if (st.isFile()) yield path;
  else if (st.isDirectory()) for (const name of readdirSync(path)) yield* walk(join(path, name));
}

/**
 * Files under `trees` that hold any of `needles` ([{ id, value }]) raw or in base64. Returns
 * [{ id, file, form }], never a value. A canary file itself is not a hit: pass `skip` paths to leave out.
 */
export function searchTrees(trees, needles, { skip = [] } = {}) {
  const forms = needles.map((n) => ({ id: n.id, forms: needleForms(n.value) }));
  const hits = [];
  for (const tree of trees) {
    for (const file of walk(tree)) {
      if (skip.includes(file)) continue;
      let data;
      try {
        data = readFileSync(file);
      } catch {
        continue;
      }
      for (const n of forms) {
        const at = n.forms.findIndex((f) => data.includes(f));
        if (at >= 0) hits.push({ id: n.id, file, form: at === 0 ? "raw" : `base64+${at - 1}` });
      }
    }
  }
  return hits;
}
