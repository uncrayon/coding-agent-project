// Fails on any dependency that is not pinned exactly, and on a missing lockfile.
// Usage: node scripts/check-pins.mjs [repo_root]
import { spawnSync } from 'node:child_process';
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

const HARNESS_PACKAGES = ['@agentclientprotocol/claude-agent-acp', '@agentclientprotocol/codex-acp', '@deepseek-ai/dsh', '@earendil-works/pi-coding-agent', 'pi-acp', 'opencode-ai', 'opencode-darwin-arm64', 'opencode-darwin-x64', 'opencode-linux-arm64', 'opencode-linux-x64'];
const CODEX_RANGE = /^0\.165\.\d+(-(darwin|linux|win32)-(arm64|x64))?$/;
let harnessWithSha = 0;
let codex = 'none';
const lockFile = join(root, 'pnpm-lock.yaml');
if (existsSync(lockFile) && existsSync(workspace)) {
  const lock = readFileSync(lockFile, 'utf8');
  const resolution = (name) => {
    const at = lock.search(new RegExp(`^  '?${name.replace(/[/.]/g, (c) => `\\${c}`)}@[^:\\s(]+'?:\\n    resolution: \\{integrity: (sha\\d+)-`, 'm'));
    return at < 0 ? null : lock.slice(at).match(/integrity: (sha\d+)-/)[1];
  };
  for (const name of HARNESS_PACKAGES) {
    const algo = resolution(name);
    if (algo === 'sha512') harnessWithSha++;
    else problems.push(`INTEGRITY ${name} ${algo ?? 'missing'} (want sha512)`);
  }
  const built = readFileSync(workspace, 'utf8').split(/^onlyBuiltDependencies:\n/m)[1]?.split(/^\S/m)[0] ?? '';
  for (const name of HARNESS_PACKAGES) if (built.includes(name)) problems.push(`BUILD_SCRIPT ${name} is in onlyBuiltDependencies`);
  const versions = [...lock.matchAll(/^  '@openai\/codex@([^':(]+)'?:$/gm)].map((m) => m[1]);
  codex = [...new Set(versions.map((v) => v.replace(/-(darwin|linux|win32)-.*$/, '')))].join(',') || 'none';
  if (!versions.length || !versions.every((v) => CODEX_RANGE.test(v))) problems.push(`CODEX resolved @openai/codex ${codex} not in ^0.165.0`);
}

const BUILD_SCRIPTS = new Set(['esbuild', 'workerd']);
let newBuildScripts = 0;
if (existsSync(workspace)) {
  const built = readFileSync(workspace, 'utf8').split(/^onlyBuiltDependencies:\n/m)[1]?.split(/^\S/m)[0] ?? '';
  for (const m of built.matchAll(/^\s+-\s+(\S+)/gm)) {
    if (!BUILD_SCRIPTS.has(m[1])) {
      newBuildScripts++;
      problems.push(`BUILD_SCRIPT ${m[1]} is new in onlyBuiltDependencies`);
    }
  }
}

// Every Docker image the repo runs is pinned by digest in scripts/e2e/images.json, and every image
// reference in scripts/ and apps/ (a FROM line, or an image@sha256 literal) is one of them.
const imagesFile = join(root, 'scripts/e2e/images.json');
let imagesLine = null;
if (existsSync(imagesFile)) {
  const { images, binaries } = JSON.parse(readFileSync(imagesFile, 'utf8'));
  const refs = new Set(images.map((i) => i.ref));
  for (const i of images) if (!/^[a-z0-9./-]+(:[\w.-]+)?@sha256:[0-9a-f]{64}$/.test(i.ref)) problems.push(`IMAGE ${i.id} not pinned by digest: ${i.ref}`);
  for (const b of binaries) if (!/^[0-9a-f]{64}$/.test(b.sha256 ?? '')) problems.push(`BINARY ${b.id} has no sha256`);
  const SOURCE = /\.(mjs|js|ts|tsx|sh|rs|json|capnp)$|^Dockerfile$/;
  const files = (dir) =>
    existsSync(dir)
      ? readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? (SKIP.has(d.name) || d.name === 'harness' ? [] : files(join(dir, d.name))) : SOURCE.test(d.name) ? [join(dir, d.name)] : []))
      : [];
  for (const f of [...files(join(root, 'scripts')), ...files(join(root, 'apps'))]) {
    if (f === imagesFile) continue;
    const text = readFileSync(f, 'utf8');
    const found = new Set([...text.matchAll(/^FROM\s+(\S+)/gm)].map((m) => m[1]).concat([...text.matchAll(/[a-z0-9./-]+(?::[\w.-]+)?@sha256:[0-9a-f]{64}/g)].map((m) => m[0])));
    for (const ref of found) {
      if (!refs.has(ref)) problems.push(`IMAGE ${rel(f)} names ${ref}, which scripts/e2e/images.json does not list`);
    }
  }
  imagesLine = `OK images: ${images.length} by digest, ${binaries.length} binary by sha256, every docker reference listed`;
}

// Every apt package in scripts/e2e/tools.json is at its pinned version where installed; one that is
// absent is skipped with the run that needs it, which refuses on its own (desktop-preflight.sh).
// The versions are builds of one distro release (apt_release), so no other release can have them.
function hostRelease() {
  if (!existsSync('/etc/os-release')) return { id: process.platform, version_id: '' };
  const text = readFileSync('/etc/os-release', 'utf8');
  const field = (name) => text.match(new RegExp(`^${name}="?([^"\n]*)"?$`, 'm'))?.[1] ?? '';
  return { id: field('ID'), version_id: field('VERSION_ID') };
}

const toolsFile = join(root, 'scripts/e2e/tools.json');
const aptLines = [];
if (existsSync(toolsFile)) {
  const { apt = [], apt_release: pinned } = JSON.parse(readFileSync(toolsFile, 'utf8'));
  const host = hostRelease();
  if (apt.length > 0 && !(pinned?.id && pinned?.version_id !== undefined)) {
    problems.push('APT scripts/e2e/tools.json pins apt packages without apt_release.id and apt_release.version_id');
  } else if (apt.length > 0 && (host.id !== pinned.id || host.version_id !== pinned.version_id)) {
    aptLines.push(`SKIP apt: the ${apt.length} pinned versions are ${pinned.id} ${pinned.version_id} builds, this is ${`${host.id} ${host.version_id}`.trim()}`);
  } else {
    let ok = 0;
    for (const p of apt) {
      const q = spawnSync('dpkg-query', ['-W', '-f=${Version}', p.package], { encoding: 'utf8' });
      const installed = q.status === 0 ? q.stdout.trim() : '';
      if (!installed) aptLines.push(`SKIP ${p.package} not installed (needed by ${p.needed_by ?? 'the desktop build'})`);
      else if (installed !== p.version) problems.push(`APT ${p.package} ${installed} installed, tools.json pins ${p.version}`);
      else ok++;
    }
    aptLines.unshift(`OK apt: ${ok} of ${apt.length} pinned packages installed at their version`);
  }
}

if (problems.length > 0) {
  for (const p of problems) console.log(p);
  process.exit(1);
}
console.log(`OK pins: ${npmExact} npm exact, ${cargoExact} cargo "=", 0 ranges, 0 overrides, ${harnessWithSha} harness packages with sha512, 0 harness build scripts, ${newBuildScripts} new build scripts, resolved @openai/codex ${codex} in ^0.165.0, packageManager ${PACKAGE_MANAGER}`);
if (imagesLine) console.log(imagesLine);
for (const l of aptLines) console.log(l);
