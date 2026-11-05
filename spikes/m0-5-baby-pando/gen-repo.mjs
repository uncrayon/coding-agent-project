// Usage: node gen-repo.mjs <files> <commits> <seed> | git fast-import
// Emits a deterministic history of source-like text files on refs/heads/main.
const [files, commits, seed] = process.argv.slice(2).map(Number);
let s = seed >>> 0;
const rnd = () => {
  s = (s + 0x6d2b79f5) >>> 0;
  let t = s;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = (a) => a[Math.floor(rnd() * a.length)];
const words = ['agent', 'session', 'event', 'repo', 'pack', 'ref', 'version', 'commit', 'tree', 'blob', 'node', 'lease', 'alarm', 'state', 'worker', 'object', 'stream', 'chunk', 'index', 'delta', 'tip', 'trunk', 'branch', 'merge', 'fetch', 'push', 'clone', 'cas', 'log', 'cursor'];
const ident = () => pick(words) + pick(words).replace(/^./, (c) => c.toUpperCase());
const line = () => {
  const r = rnd();
  if (r < 0.15) return `export function ${ident()}(${ident()}, ${ident()}) {`;
  if (r < 0.3) return `  const ${ident()} = await ${ident()}.${pick(words)}(${ident()}, ${Math.floor(rnd() * 1000)});`;
  if (r < 0.45) return `  if (${ident()} === ${ident()}) return ${ident()};`;
  if (r < 0.55) return '}';
  if (r < 0.7) return `  // ${pick(words)} ${pick(words)} ${pick(words)} ${pick(words)} ${pick(words)}`;
  return `  ${ident()}.${pick(words)} = ${ident()}.${pick(words)}(${JSON.stringify(pick(words))});`;
};
const tree = new Map();
for (let i = 0; i < files; i++) {
  const n = 80 + Math.floor(rnd() * 400);
  tree.set(`src/${pick(words)}/${pick(words)}-${i}.js`, Array.from({ length: n }, line));
}
const out = [];
const data = (str) => {
  const b = Buffer.from(str);
  out.push(Buffer.from(`data ${b.length}\n`), b, Buffer.from('\n'));
};
const flushOut = () => {
  process.stdout.write(Buffer.concat(out));
  out.length = 0;
};
for (let c = 1; c <= commits; c++) {
  const touched = c === 1 ? [...tree.keys()] : [];
  if (c > 1) {
    const keys = [...tree.keys()];
    const k = 1 + Math.floor(rnd() * 4);
    for (let j = 0; j < k; j++) {
      const path = pick(keys);
      const lines = tree.get(path);
      const edits = 1 + Math.floor(rnd() * 6);
      for (let e = 0; e < edits; e++) {
        const at = Math.floor(rnd() * lines.length);
        const r = rnd();
        if (r < 0.4) lines.splice(at, 0, line(), line());
        else if (r < 0.6 && lines.length > 10) lines.splice(at, 1);
        else lines[at] = line();
      }
      touched.push(path);
    }
  }
  out.push(Buffer.from(`commit refs/heads/main\nmark :${c}\ncommitter Gen <gen@example.com> ${1700000000 + c * 60} +0000\n`));
  data(`change ${c}: ${pick(words)} ${pick(words)}\n`);
  if (c > 1) out.push(Buffer.from(`from :${c - 1}\n`));
  for (const path of new Set(touched)) {
    out.push(Buffer.from(`M 100644 inline ${path}\n`));
    data(tree.get(path).join('\n') + '\n');
  }
  out.push(Buffer.from('\n'));
  if (out.length > 1000) flushOut();
}
flushOut();
