import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const repo = join(import.meta.dirname, '..');
const script = join(repo, 'scripts', 'check-pins.mjs');
const FILES = ['package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml', 'Cargo.toml', 'Cargo.lock', 'packages/protocol/ts/package.json', 'packages/protocol/rust/Cargo.toml'];

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'pins-'));
  for (const f of FILES) cpSync(join(repo, f), join(dir, f), { recursive: true });
  return dir;
}

function run(dir) {
  const r = spawnSync(process.execPath, [script, dir], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout.trim() };
}

function edit(dir, file, from, to) {
  const path = join(dir, file);
  const text = readFileSync(path, 'utf8');
  assert.ok(text.includes(from), `${file} contains ${from}`);
  writeFileSync(path, text.replace(from, to));
}

test('the repo itself passes', () => {
  assert.match(execFileSync(process.execPath, [script, repo], { encoding: 'utf8' }), /^OK pins: \d+ npm exact, \d+ cargo "=", 0 ranges, 0 overrides, 10 harness packages with sha512, 0 harness build scripts, 0 new build scripts, resolved @openai\/codex 0\.165\.\d+ in \^0\.165\.0, packageManager pnpm@10\.28\.0/);
});

for (const [name, file, from, to, expected] of [
  ['caret in a package.json', 'packages/protocol/ts/package.json', '"typescript": "catalog:"', '"typescript": "^7.0.2"', 'RANGE packages/protocol/ts/package.json typescript'],
  ['tilde in the catalog', 'pnpm-workspace.yaml', 'preact: 11.1.1', 'preact: ~11.1.1', 'RANGE pnpm-workspace.yaml preact'],
  ['latest tag', 'package.json', '"@types/node": "catalog:"', '"@types/node": "latest"', 'RANGE package.json @types/node'],
  ['cargo dependency without =', 'Cargo.toml', 'serde_json = "=1.0.154"', 'serde_json = "1.0.154"', 'RANGE Cargo.toml serde_json'],
  ['cargo inline table without =', 'Cargo.toml', 'version = "=12.0.1"', 'version = "12"', 'RANGE Cargo.toml ts-rs'],
  ['packageManager range', 'package.json', '"pnpm@10.28.0"', '"pnpm@10"', 'RANGE package.json packageManager (want pnpm@10.28.0)'],
]) {
  test(`fails on ${name}`, () => {
    const dir = scratch();
    try {
      edit(dir, file, from, to);
      const r = run(dir);
      assert.equal(r.code, 1);
      assert.equal(r.out, expected);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('fails on a missing lockfile', () => {
  const dir = scratch();
  try {
    rmSync(join(dir, 'Cargo.lock'));
    assert.deepEqual(run(dir), { code: 1, out: 'MISSING Cargo.lock' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fails on a FROM that images.json does not list', () => {
  const dir = scratch();
  try {
    cpSync(join(repo, 'scripts/e2e/images.json'), join(dir, 'scripts/e2e/images.json'));
    cpSync(join(repo, 'scripts/e2e/node2/Dockerfile'), join(dir, 'scripts/e2e/node2/Dockerfile'));
    assert.match(run(dir).out, /^OK pins: .*\nOK images: 4 by digest, 1 binary by sha256, every docker reference listed/);
    edit(dir, 'scripts/e2e/node2/Dockerfile', 'FROM node:22.23.3-bookworm@', 'FROM node:22.23.2-bookworm@');
    const r = run(dir);
    assert.equal(r.code, 1);
    assert.match(r.out, /^IMAGE scripts\/e2e\/node2\/Dockerfile names node:22\.23\.2-bookworm@sha256:[0-9a-f]{64}, which scripts\/e2e\/images.json does not list$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function hostRelease() {
  if (!existsSync('/etc/os-release')) return { id: process.platform, version_id: '' };
  const text = readFileSync('/etc/os-release', 'utf8');
  const field = (name) => text.match(new RegExp(`^${name}="?([^"\n]*)"?$`, 'm'))?.[1] ?? '';
  return { id: field('ID'), version_id: field('VERSION_ID') };
}

function writeTools(dir, tools) {
  mkdirSync(join(dir, 'scripts/e2e'), { recursive: true });
  writeFileSync(join(dir, 'scripts/e2e/tools.json'), JSON.stringify(tools));
}

test('apt pins: on the pinned release an absent package is skipped with its run, a wrong version fails', () => {
  const dir = scratch();
  try {
    const tools = (apt) => writeTools(dir, { apt_release: hostRelease(), apt });
    tools([{ package: 'alethio-no-such-package', version: '1.0', needed_by: 'e2e-m5.1' }]);
    const skipped = run(dir);
    assert.equal(skipped.code, 0);
    assert.match(skipped.out, /^OK pins: [^\n]*\nOK apt: 0 of 1 pinned packages installed at their version\nSKIP alethio-no-such-package not installed \(needed by e2e-m5\.1\)$/);
    const dpkg = spawnSync('dpkg-query', ['-W', '-f=${Version}', 'dpkg'], { encoding: 'utf8' });
    if (dpkg.status !== 0) return;
    tools([{ package: 'dpkg', version: '0.0-wrong' }]);
    assert.deepEqual(run(dir), { code: 1, out: `APT dpkg ${dpkg.stdout.trim()} installed, tools.json pins 0.0-wrong` });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('apt pins: on another release the versions are not compared, and the reason is printed', () => {
  const dir = scratch();
  try {
    const host = hostRelease();
    for (const other of [{ id: host.id, version_id: `${host.version_id}-other` }, { id: `${host.id}-other`, version_id: host.version_id }]) {
      writeTools(dir, { apt_release: other, apt: [{ package: 'dpkg', version: '0.0-wrong' }] });
      const r = run(dir);
      assert.equal(r.code, 0);
      assert.equal(r.out.split('\n').slice(1).join('\n'), `SKIP apt: the 1 pinned versions are ${other.id} ${other.version_id} builds, this is ${`${host.id} ${host.version_id}`.trim()}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('apt pins: pins that name no release fail', () => {
  const dir = scratch();
  try {
    writeTools(dir, { apt: [{ package: 'dpkg', version: '0.0-wrong' }] });
    assert.deepEqual(run(dir), { code: 1, out: 'APT scripts/e2e/tools.json pins apt packages without apt_release.id and apt_release.version_id' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
