// Writes THIRD-PARTY-NOTICES.txt for the desktop bundle:
//   node scripts/third-party-notices.mjs --out <file> [--target <triple>] [--resources <dir>]
// Lists the Rust crates alethio-node and alethio-desktop ship for the target (default: the host),
// the npm packages compiled into the PWA and the control plane Worker, and the workerd binary, each
// distinct license text once. With --resources (the staged resources, harness trees deployed) it
// also lists the harness packages that ship no license file and every MPL or LGPL one. The output
// depends only on the lockfiles, installed sources and that tree.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const root = resolve(import.meta.dirname, '..');
const SHIPPED_CRATES = ['alethio-node', 'alethio-desktop'];
const NPM_ROOTS = ['apps/web', 'apps/control-plane'];
const LICENSE_FILE = /licen[cs]e|copying|notice|copyright/i;
const SOURCE_FILE = /\.(rs|c|cc|cpp|h|hpp|go|py|sh|js|mjs|cjs|ts)$/i;
// Folders of a crate's package that are not compiled into the binary.
const NOT_COMPILED = { 'libdbus-sys': ['vendor'] };
// Harness packages that state no license anywhere. OpenCode's per-platform packages hold only the
// binary; opencode-ai, which installs them, is MIT and ships the license text.
const UNSTATED = [{ name: /^opencode-(linux|darwin)-/, license: 'MIT', repository: 'https://github.com/anomalyco/opencode' }];
// LGPL-3.0 adds to the GPL-3.0, so both texts go with the binary.
const LGPL_TEXTS = ['licenses/LGPL-3.0.txt', 'licenses/GPL-3.0.txt'].map((f) => join(root, f));

const { values: opt } = parseArgs({ options: { out: { type: 'string' }, target: { type: 'string' }, resources: { type: 'string' } } });
if (!opt.out) throw new Error('usage: node scripts/third-party-notices.mjs --out <file> [--target <triple>] [--resources <dir>]');

const run = (cmd, args) => execFileSync(cmd, args, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 });
const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const licenseFiles = (dir) =>
  readdirSync(dir)
    .filter((f) => LICENSE_FILE.test(f) && !SOURCE_FILE.test(f) && statSync(join(dir, f)).isFile())
    .sort(byCodeUnit)
    .map((f) => join(dir, f));
// A crate can vendor code under its own terms in any folder.
const crateLicenseFiles = (dir, skip = []) => [
  ...licenseFiles(dir),
  ...readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !skip.includes(e.name))
    .map((e) => e.name)
    .sort(byCodeUnit)
    .flatMap((name) => crateLicenseFiles(join(dir, name))),
];

function crates() {
  const target = opt.target ?? run('rustc', ['-vV']).match(/^host: (\S+)$/m)[1];
  const meta = JSON.parse(run('cargo', ['metadata', '--locked', '--format-version', '1', '--filter-platform', target]));
  const packages = new Map(meta.packages.map((p) => [p.id, p]));
  const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]));
  const queue = meta.packages.filter((p) => SHIPPED_CRATES.includes(p.name) && meta.workspace_members.includes(p.id)).map((p) => p.id);
  const seen = new Set(queue);
  for (const id of queue) {
    for (const dep of nodes.get(id).deps) {
      // kind null is a normal dependency; "dev" and "build" ones are not in the binary.
      if (seen.has(dep.pkg) || !dep.dep_kinds.some((k) => k.kind === null)) continue;
      seen.add(dep.pkg);
      queue.push(dep.pkg);
    }
  }
  return [...seen]
    .filter((id) => !meta.workspace_members.includes(id))
    .map((id) => {
      const p = packages.get(id);
      const dir = dirname(p.manifest_path);
      const files = new Set(crateLicenseFiles(dir, NOT_COMPILED[p.name]));
      if (p.license_file && existsSync(resolve(dir, p.license_file))) files.add(resolve(dir, p.license_file));
      return { name: p.name, version: p.version, license: p.license, repository: p.repository, files: [...files] };
    });
}

// Node's lookup: the nearest node_modules above the dependent's real path (pnpm links its siblings there).
function installed(from, name) {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', name);
    if (existsSync(join(candidate, 'package.json'))) return realpathSync(candidate);
    if (dir === dirname(dir)) return null;
  }
}

function npmPackages() {
  const manifest = (dir) => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  const queue = NPM_ROOTS.map((r) => realpathSync(join(root, r)));
  const seen = new Set(queue);
  const found = new Map();
  for (const dir of queue) {
    const pkg = manifest(dir);
    // Workspace packages are our own code: follow their dependencies, do not list them.
    if (dir.includes('node_modules')) {
      const repository = pkg.repository?.url ?? pkg.repository;
      found.set(`${pkg.name}@${pkg.version}`, { name: pkg.name, version: pkg.version, license: pkg.license, repository, files: licenseFiles(dir) });
    }
    for (const name of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies })) {
      const next = installed(dir, name);
      if (!next && !pkg.optionalDependencies?.[name]) throw new Error(`${name}, a dependency of ${pkg.name}, is not installed; run pnpm install --frozen-lockfile`);
      if (next && !seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return [...found.values()];
}

/** Every package in every node_modules folder under `dir`, once per name and version. */
function harnessPackages(dir) {
  const found = new Map();
  const subdirs = (d) => readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort(byCodeUnit);
  const add = (at) => {
    if (!existsSync(join(at, 'package.json'))) return;
    const pkg = JSON.parse(readFileSync(join(at, 'package.json'), 'utf8'));
    if (!pkg.name || !pkg.version) return;
    let license = pkg.license?.type ?? pkg.license ?? (pkg.licenses?.map((l) => l.type).join(' OR ') || null);
    let repository = pkg.repository?.url ?? pkg.repository;
    // A licenses/ folder counts as much as a LICENSE file.
    const bare = !readdirSync(at).some((f) => LICENSE_FILE.test(f) && !SOURCE_FILE.test(f));
    const known = !license && bare && UNSTATED.find((u) => u.name.test(pkg.name));
    if (known) ({ license, repository } = known);
    const key = `${pkg.name}@${pkg.version}`;
    found.set(key, { name: pkg.name, version: pkg.version, license, repository, bare: bare || Boolean(found.get(key)?.bare) });
  };
  const walk = (d, inModules) => {
    for (const name of subdirs(d)) {
      const at = join(d, name);
      if (inModules && name.startsWith('@')) walk(at, true);
      else {
        if (inModules) add(at);
        walk(at, name === 'node_modules');
      }
    }
  };
  walk(dir, false);
  return [...found.values()];
}

// Where an MPL or LGPL package's source is.
function source(p) {
  const url = p.repository?.replace(/^git\+/, '').replace(/\.git$/, '');
  if (p.name.startsWith('@img/sharp-libvips-')) return `${url}/tree/v${p.version} (the build of the library versions in the package's versions.json)`;
  return url ?? `https://www.npmjs.com/package/${p.name}/v/${p.version}`;
}

// Whether an SPDX expression can be met without a GPL-family license: OR needs one side, AND both.
// "/" is the old Cargo spelling of OR.
function usable(expression) {
  const tokens = expression.match(/\(|\)|\/|[^\s()/]+/g) ?? [];
  let i = 0;
  const either = () => {
    let ok = both();
    while (tokens[i] === 'OR' || tokens[i] === '/') {
      i++;
      ok = both() || ok;
    }
    return ok;
  };
  const both = () => {
    let ok = one();
    while (tokens[i] === 'AND') {
      i++;
      ok = one() && ok;
    }
    return ok;
  };
  const one = () => {
    const token = tokens[i++];
    if (token === '(') {
      const ok = either();
      i++;
      return ok;
    }
    if (tokens[i] === 'WITH') i += 2;
    return !/^(A|L)?GPL/i.test(token);
  };
  return either();
}

const order = (a, b) => byCodeUnit(a.name, b.name) || byCodeUnit(a.version, b.version);
const rust = crates().sort(order);
const npm = npmPackages().sort(order);
const staged = opt.resources ? harnessPackages(resolve(opt.resources)).sort(order) : [];
const copyleft = (p) => /MPL|LGPL/i.test(p.license ?? '');
const harness = staged
  .filter((p) => p.bare || copyleft(p))
  .map((p) => ({ ...p, source: copyleft(p) ? source(p) : null, files: /LGPL-3\.0/i.test(p.license ?? '') ? LGPL_TEXTS : [] }));
const { version: workerd } = JSON.parse(readFileSync(join(root, 'apps/desktop/bundle.json'), 'utf8')).workerd;

const problems = [...rust, ...npm].flatMap((c) => {
  if (c.license) return usable(c.license) ? [] : [`${c.name} ${c.version} is only available under ${c.license}`];
  return c.files.length ? [] : [`${c.name} ${c.version} has neither a license expression nor a license file`];
});
problems.push(...staged.filter((p) => !p.license && p.bare).map((p) => `harness package ${p.name} ${p.version} has neither a license field nor a license file`));
if (problems.length) {
  for (const p of problems) console.error(`FAIL third-party notices: ${p}`);
  process.exit(1);
}

const texts = new Map();
function entry(c, isCrate) {
  const lines = [`${c.name} ${c.version}`, `  License: ${c.license ?? 'see its license file'}`, `  Repository: ${c.repository ?? 'not stated'}`];
  if (isCrate && c.license?.includes('MPL-2.0')) lines.push(`  Source: https://crates.io/crates/${c.name}/${c.version}`);
  if (c.source) lines.push(`  Source: ${c.source}`);
  if (c.bare ?? !c.files.length) lines.push('  The package ships no license file.');
  const refs = new Set();
  for (const file of c.files) {
    const text = readFileSync(file, 'utf8').replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').replace(/^\n+|\n+$/g, '');
    if (!texts.has(text)) texts.set(text, { id: texts.size + 1, users: new Set() });
    const known = texts.get(text);
    known.users.add(`${c.name} ${c.version}`);
    refs.add(`[${known.id}]`);
  }
  if (refs.size) lines.push(`  License texts: ${[...refs].join(' ')}`);
  return lines.join('\n');
}

const RULE = '='.repeat(80);
const section = (title) => `${RULE}\n${title}\n${RULE}`;
const blocks = [
  'THIRD-PARTY NOTICES',
  'Third-party components in this application keep their own licenses. This file lists the Rust crates\ncompiled into it, the npm packages compiled into its web app and control plane, and the workerd binary.',
  opt.resources
    ? 'The harness trees (harness/ and harness-base/) hold npm packages as published. A package there that\nships a license file keeps it beside its code. "Harness packages" below lists those that ship none,\nand every MPL or LGPL one with where its source is. The Node.js license is node/LICENSE.'
    : 'The harness trees are not covered by this copy.',
  section('Binaries'),
  `workerd ${workerd}\n  License: Apache-2.0\n  Repository: https://github.com/cloudflare/workerd\n  License text: the Apache License 2.0, in the LICENSE file beside this one.`,
  section('Rust crates'),
  ...rust.map((c) => entry(c, true)),
  section('npm packages'),
  ...npm.map((c) => entry(c, false)),
  ...(harness.length ? [section('Harness packages'), ...harness.map((c) => entry(c, false))] : []),
  section('License texts'),
  ...[...texts].map(([text, { id, users }]) => `${RULE}\n[${id}] Used by: ${[...users].join(', ')}\n\n${text}`),
];
mkdirSync(dirname(resolve(opt.out)), { recursive: true });
writeFileSync(opt.out, `${blocks.join('\n\n')}\n`);
const bare = [...rust, ...npm].filter((c) => !c.files.length).length;
const listed = opt.resources ? `, ${harness.length} of ${staged.length} harness packages listed` : '';
console.log(`OK third-party notices: ${rust.length} crates, ${npm.length} npm packages, ${bare} without a license file${listed}`);
