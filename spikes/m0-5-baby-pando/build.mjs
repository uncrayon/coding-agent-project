import * as esbuild from 'esbuild';
import { readFile } from 'node:fs/promises';

const exposeGitPackIndex = {
  name: 'expose-git-pack-index',
  setup(build) {
    build.onLoad({ filter: /isomorphic-git[\\/]index\.js$/ }, async (args) => ({
      contents: (await readFile(args.path, 'utf8')) + '\nexport { GitPackIndex };\n',
      loader: 'js',
    }));
  },
};

await esbuild.build({
  entryPoints: ['src/worker.js'],
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  mainFields: ['module', 'main'],
  conditions: ['worker', 'browser'],
  external: ['node:*', 'cloudflare:*', '*.wasm'],
  outfile: 'dist/worker.js',
  plugins: [exposeGitPackIndex],
  logLevel: 'warning',
});
