// Runs a copy of the script in a throwaway repo, with a stand-in cargo that prints fixed metadata.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';

const SCRIPT = join(import.meta.dirname, 'third-party-notices.mjs');

function repo(t, extraCrates = []) {
  const root = mkdtempSync(join(tmpdir(), 'notices-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path, content) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  mkdirSync(join(root, 'scripts'));
  copyFileSync(SCRIPT, join(root, 'scripts/third-party-notices.mjs'));
  put('apps/desktop/bundle.json', JSON.stringify({ workerd: { version: '9.8.7' } }));
  put('licenses/LGPL-3.0.txt', 'lgpl terms\n');
  put('licenses/GPL-3.0.txt', 'gpl terms\n');

  const crates = [
    { name: 'alethio-node', deps: ['zed', 'mpl', ...extraCrates.map((c) => c.name)] },
    { name: 'alethio-desktop', deps: ['abc'], dev: ['devonly'], build: ['buildonly'] },
    { name: 'zed', license: 'MIT OR GPL-3.0', files: { LICENSE: 'shared text\n' } },
    { name: 'abc', license: 'MIT', files: { 'LICENSE-MIT': 'shared text\r\n' } },
    { name: 'mpl', license: 'MPL-2.0' },
    { name: 'devonly', license: 'MIT' },
    { name: 'buildonly', license: 'MIT' },
    ...extraCrates,
  ];
  for (const c of crates) for (const [file, text] of Object.entries(c.files ?? {})) put(`crates/${c.name}/${file}`, text);
  const edges = (names = [], kind) => names.map((pkg) => ({ pkg, dep_kinds: [{ kind }] }));
  put('metadata.json', JSON.stringify({
    workspace_members: ['alethio-node', 'alethio-desktop'],
    packages: crates.map((c) => {
      put(`crates/${c.name}/Cargo.toml`, '');
      return { id: c.name, name: c.name, version: '1.0.0', license: c.license ?? null, license_file: null, repository: null, manifest_path: join(root, 'crates', c.name, 'Cargo.toml') };
    }),
    resolve: { nodes: crates.map((c) => ({ id: c.name, deps: [...edges(c.deps, null), ...edges(c.dev, 'dev'), ...edges(c.build, 'build')] })) },
  }));
  put('bin/cargo', `#!/bin/sh\necho "$@" > "${root}/cargo-args"\ncat "${root}/metadata.json"\n`);
  put('bin/rustc', '#!/bin/sh\necho "host: host-triple"\n');
  chmodSync(join(root, 'bin/cargo'), 0o755);
  chmodSync(join(root, 'bin/rustc'), 0o755);

  put('apps/web/package.json', JSON.stringify({ name: 'web', dependencies: { lib: '1.0.0' }, devDependencies: { tool: '1.0.0' } }));
  put('apps/control-plane/package.json', JSON.stringify({ name: 'cp' }));
  put('node_modules/.store/lib/node_modules/lib/package.json', JSON.stringify({ name: 'lib', version: '2.0.0', license: 'ISC', dependencies: { deep: '1.0.0' } }));
  put('node_modules/.store/lib/node_modules/lib/LICENSE', 'lib text\n');
  put('node_modules/.store/lib/node_modules/deep/package.json', JSON.stringify({ name: 'deep', version: '3.0.0', license: 'MIT' }));
  mkdirSync(join(root, 'apps/web/node_modules'), { recursive: true });
  symlinkSync(join(root, 'node_modules/.store/lib/node_modules/lib'), join(root, 'apps/web/node_modules/lib'));

  const out = join(root, 'out.txt');
  const run = (...args) =>
    spawnSync(process.execPath, [join(root, 'scripts/third-party-notices.mjs'), '--out', out, ...args], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${join(root, 'bin')}${delimiter}${process.env.PATH}` },
    });
  // A staged resources tree: package.json and other files per package folder.
  const stage = (packages) => {
    for (const [dir, { files = {}, ...manifest }] of Object.entries(packages)) {
      put(`res/${dir}/package.json`, JSON.stringify(manifest));
      for (const [file, text] of Object.entries(files)) put(`res/${dir}/${file}`, text);
    }
    return join(root, 'res');
  };
  return { run, stage, out: () => readFileSync(out, 'utf8'), cargoArgs: () => readFileSync(join(root, 'cargo-args'), 'utf8') };
}

test('lists what ships, each license text once', (t) => {
  const r = repo(t);
  const result = r.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'OK third-party notices: 3 crates, 2 npm packages, 2 without a license file\n');
  const text = r.out();
  assert.match(r.cargoArgs(), /--locked .*--filter-platform host-triple/);
  assert.doesNotMatch(text, /devonly|buildonly|^tool |^alethio-/m);
  assert.equal(text.split('shared text').length, 2);
  assert.match(text, /Used by: abc 1\.0\.0, zed 1\.0\.0\n\nshared text/);
  assert.match(text, /^mpl 1\.0\.0\n.*\n.*\n  Source: https:\/\/crates\.io\/crates\/mpl\/1\.0\.0\n  The package ships no license file\./m);
  assert.match(text, /^deep 3\.0\.0\n  License: MIT/m);
  assert.match(text, /Used by: lib 2\.0\.0\n\nlib text/);

  assert.equal(r.run('--target', 'other-triple').status, 0);
  assert.match(r.cargoArgs(), /--filter-platform other-triple/);
  assert.equal(r.out(), text);
});

test('accepts a permissive choice and a license file without an expression', (t) => {
  const r = repo(t, [
    { name: 'choice', license: '(LGPL-2.1 OR Apache-2.0) AND MIT' },
    { name: 'slash', license: 'GPL-2.0/MIT' },
    { name: 'fileonly', files: { COPYING: 'own terms\n' } },
  ]);
  const result = r.run();
  assert.equal(result.status, 0, result.stderr);
});

for (const [why, license] of [
  ['GPL only', 'GPL-3.0-only'],
  ['only GPL-family choices', 'LGPL-2.1 OR AGPL-3.0'],
  ['GPL required beside a permissive license', 'MIT AND GPL-2.0 WITH Classpath-exception-2.0'],
  ['no license at all', null],
]) {
  test(`fails on a crate with ${why}`, (t) => {
    const result = repo(t, [{ name: 'bad', license }]).run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /bad 1\.0\.0/);
  });
}

test('collects license files nested in a crate, never source files or what is not compiled', (t) => {
  const r = repo(t, [
    { name: 'vendoring', license: 'MIT', files: { 'src/spin/LICENSE': 'spin terms\n', 'src/copying.rs': 'not a license\n' } },
    { name: 'libdbus-sys', license: 'MIT', files: { 'vendor/dbus/COPYING': 'dbus terms\n' } },
  ]);
  // The stand-in's alethio-node depends on every extra crate.
  assert.equal(r.run().status, 0);
  assert.match(r.out(), /Used by: vendoring 1\.0\.0\n\nspin terms/);
  assert.doesNotMatch(r.out(), /not a license|dbus terms/);
});

test('lists workerd, and no harness package or LGPL text without a staged tree', (t) => {
  const r = repo(t);
  assert.equal(r.run().status, 0);
  assert.match(r.out(), /^workerd 9\.8\.7\n  License: Apache-2\.0\n  Repository: https:\/\/github\.com\/cloudflare\/workerd$/m);
  assert.match(r.out(), /harness trees are not covered/);
  assert.doesNotMatch(r.out(), /lgpl terms|gpl terms/);
});

const libvips = { name: '@img/sharp-libvips-linux-x64', version: '1.3.4', license: 'LGPL-3.0-or-later', repository: { url: 'git+https://github.com/lovell/sharp-libvips.git' } };

test('lists harness packages without a license file, and every MPL and LGPL one', (t) => {
  const r = repo(t);
  const resources = r.stage({
    'harness/a/node_modules/quiet': { name: 'quiet', version: '1.0.0', license: 'Apache-2.0', repository: 'https://example.test/quiet' },
    'harness/a/node_modules/quiet/node_modules/@s/deeper': { name: '@s/deeper', version: '2.0.0', license: 'MIT' },
    'harness/a/node_modules/fine': { name: 'fine', version: '1.0.0', license: 'MIT', files: { LICENSE: 'fine terms\n' } },
    'harness/a/node_modules/@img/sharp-libvips-linux-x64': libvips,
    'harness-base/b/node_modules/kit': { name: 'kit', version: '0.1.5', license: 'MPL-2.0', repository: 'git+https://example.test/kit.git', files: { LICENSE: 'mpl terms\n' } },
    'harness/c/node_modules/opencode-linux-x64': { name: 'opencode-linux-x64', version: '1.19.6' },
  });
  const result = r.run('--resources', resources);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /, 5 of 6 harness packages listed\n$/);
  const text = r.out();
  assert.match(text, /^quiet 1\.0\.0\n  License: Apache-2\.0\n  Repository: https:\/\/example\.test\/quiet\n  The package ships no license file\.$/m);
  assert.match(text, /^@s\/deeper 2\.0\.0\n  License: MIT/m);
  assert.doesNotMatch(text, /^fine 1\.0\.0/m);
  assert.match(text, /^kit 0\.1\.5\n  License: MPL-2\.0\n.*\n  Source: https:\/\/example\.test\/kit\n\n/m);
  assert.match(text, /^@img\/sharp-libvips-linux-x64 1\.3\.4\n.*\n.*\n  Source: https:\/\/github\.com\/lovell\/sharp-libvips\/tree\/v1\.3\.4 /m);
  assert.match(text, /Used by: @img\/sharp-libvips-linux-x64 1\.3\.4\n\nlgpl terms/);
  assert.match(text, /Used by: @img\/sharp-libvips-linux-x64 1\.3\.4\n\ngpl terms/);
  assert.match(text, /^opencode-linux-x64 1\.19\.6\n  License: MIT\n  Repository: https:\/\/github\.com\/anomalyco\/opencode/m);
});

test('fails on a harness package with no license information at all', (t) => {
  const r = repo(t);
  const result = r.run('--resources', r.stage({ 'harness/a/node_modules/mystery': { name: 'mystery', version: '1.0.0' } }));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /harness package mystery 1\.0\.0/);
});
