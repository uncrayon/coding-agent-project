// A scripted ACP agent for probe tests. Its behavior is the `mode` file beside it: `ok`,
// `slow-first:<ms>` (the first run waits that long before answering, later runs answer at once),
// `exit1` (exits 1 at start) or `hang` (never answers). Every start appends its epoch ms to
// `spawns.log` beside it, and every request's method to `calls.log`.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const here = (f) => new URL(f, import.meta.url);
// A wrapper that logs the spawn itself (the OpenCode stand-in) passes --spawn-logged, so a start killed
// before node runs still counts.
if (!process.argv.includes('--spawn-logged')) appendFileSync(here('spawns.log'), `${Date.now()}\n`);
const mode = readFileSync(here('mode'), 'utf8').trim();
if (mode === 'exit1') process.exit(1);
let delay = 0;
if (mode.startsWith('slow-first:') && !existsSync(here('slowed'))) {
  writeFileSync(here('slowed'), '');
  delay = Number(mode.split(':')[1]);
}
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
createInterface({ input: process.stdin }).on('line', async (line) => {
  const m = JSON.parse(line);
  appendFileSync(here('calls.log'), `${m.method}\n`);
  if (mode === 'hang') return;
  if (delay) await new Promise((r) => setTimeout(r, delay));
  if (m.method === 'initialize') return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
  if (m.method === 'session/new') return send({ id: m.id, result: { sessionId: 'probe' } });
  send({ id: m.id, error: { code: -32601, message: `probe agent: no ${m.method}` } });
});
