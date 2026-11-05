// Usage: curl .../_log | node logq.mjs '<expression over `log`>'
let input = '';
for await (const chunk of process.stdin) input += chunk;
const log = JSON.parse(input);
const pushes = Array.isArray(log) ? log.filter((e) => e.kind === 'push') : [];
const fetches = Array.isArray(log) ? log.filter((e) => e.kind === 'fetch') : [];
const state = log;
const value = eval(process.argv[2]);
console.log(typeof value === 'string' ? value : JSON.stringify(value));
