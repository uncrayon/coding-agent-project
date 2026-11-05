import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  assert.match(execFileSync(process.execPath, [script, repo], { encoding: 'utf8' }), /^OK pins: \d+ npm exact, \d+ cargo "=", 0 ranges, 0 overrides, 5 harness packages with sha512, 0 harness build scripts, resolved @openai\/codex 0\.165\.\d+ in \^0\.165\.0, packageManager pnpm@10\.28\.0/);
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
