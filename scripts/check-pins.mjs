// Fails on any dependency that is not pinned exactly, and on a missing lockfile.
// Usage: node scripts/check-pins.mjs [repo_root]
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const root = resolve(process.argv[2] ?? join(import.meta.dirname, '..'));
const SKIP = new Set(['node_modules', 'target', 'spikes', '.git', '.e2e', '.probe', 'dist', '.wrangler']);
const EXACT = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
const PACKAGE_MANAGER = 'pnpm@10.28.0';

const problems = [];
let npmExact = 0;
let cargoExact = 0;

function find(dir, name) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    if (d.isDirectory()) return SKIP.has(d.name) ? [] : find(join(dir, d.name), name);
    return d.name === name ? [join(dir, d.name)] : [];
  });
}

const rel = (f) => relative(root, f);

for (const file of find(root, 'package.json')) {
  const pkg = JSON.parse(readFileSync(file, 'utf8'));
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    for (const [dep, spec] of Object.entries(pkg[field] ?? {})) {
      if (spec === 'catalog:' || spec === 'workspace:*') continue;
      if (EXACT.test(spec)) npmExact++;
      else problems.push(`RANGE ${rel(file)} ${dep}`);
    }
  }
}

const workspace = join(root, 'pnpm-workspace.yaml');
if (existsSync(workspace)) {
  let inCatalog = false;
  for (const line of readFileSync(workspace, 'utf8').split('\n')) {
    if (/^\S/.test(line)) inCatalog = line.trim() === 'catalog:';
    const m = inCatalog && line.match(/^\s+"?([^":]+)"?:\s*"?([^"\s]+)"?\s*$/);
    if (!m) continue;
    if (EXACT.test(m[2])) npmExact++;
    else problems.push(`RANGE pnpm-workspace.yaml ${m[1]}`);
  }
}

const rootPkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
if (rootPkg.packageManager !== PACKAGE_MANAGER) problems.push(`RANGE package.json packageManager (want ${PACKAGE_MANAGER})`);

for (const file of find(root, 'Cargo.toml')) {
  let inDeps = false;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const section = line.match(/^\s*\[([^\]]+)\]/);
    if (section) {
      inDeps = /(^|\.)(dependencies|dev-dependencies|build-dependencies)$/.test(section[1]);
      if (/(dependencies)\.[^.]+$/.test(section[1])) problems.push(`RANGE ${rel(file)} [${section[1]}] (use an inline table)`);
      continue;
    }
    const entry = inDeps && line.match(/^\s*([\w-]+)(\.workspace)?\s*=\s*(.+?)\s*$/);
    if (!entry) continue;
    const [, dep, dotted, value] = entry;
    if (dotted || /workspace\s*=\s*true/.test(value)) continue;
    const version = value.startsWith('"') ? value.slice(1, -1) : value.match(/version\s*=\s*"([^"]*)"/)?.[1];
    if (version === undefined && /path\s*=/.test(value)) continue;
    if (version?.startsWith('=')) cargoExact++;
    else problems.push(`RANGE ${rel(file)} ${dep}`);
  }
}

for (const lock of ['pnpm-lock.yaml', 'Cargo.lock']) {
  if (!existsSync(join(root, lock))) problems.push(`MISSING ${lock}`);
}

if (problems.length > 0) {
  for (const p of problems) console.log(p);
  process.exit(1);
}
console.log(`OK pins: ${npmExact} npm exact, ${cargoExact} cargo "=", 0 ranges, packageManager ${PACKAGE_MANAGER}`);
