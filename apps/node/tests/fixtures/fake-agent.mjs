// A scripted ACP agent standing in for the Claude adapter in node tests. No model calls.
// On a prompt it streams thought and answer chunks, a Write tool call, asks permission, and
// writes hello.txt only when an allow option is selected. A prompt containing `noperm` only
// answers with its pid and the prompt's start (`slow`: after 1.5 s), for multi-turn tests. A prompt containing
// `updates=<n> ms=<m>` first streams n `plan` updates m ms apart (each one event, never
// coalesced), since the harness env is built from empty and cannot carry test settings.
// `grandchild` first starts a `sleep 600` in the agent's process group.
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
const update = (sessionId, u) => send({ method: 'session/update', params: { sessionId, update: u } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waiting = new Map();
let nextId = 1;
let cancelled = false;

function request(method, params) {
  const id = `fake-${nextId++}`;
  send({ id, method, params });
  return new Promise((resolve) => waiting.set(id, resolve));
}

async function prompt(id, { sessionId, prompt: blocks }) {
  const text = blocks.map((b) => b.text ?? '').join(' ');
  cancelled = false;
  if (text.includes('noperm')) {
    update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `pid ${process.pid} heard: ${text.slice(0, 40)}` } });
    if (text.includes('slow')) await sleep(1500);
    return send({ id, result: { stopReason: cancelled ? 'cancelled' : 'end_turn' } });
  }
  if (text.includes('grandchild')) spawn('/bin/sleep', ['600'], { stdio: 'ignore' });
  const n = Number(text.match(/updates=(\d+)/)?.[1] ?? 0);
  const ms = Number(text.match(/ms=(\d+)/)?.[1] ?? 1);
  for (let i = 0; i < n && !cancelled; i++) {
    update(sessionId, { sessionUpdate: 'plan', entries: [{ content: `step ${i}`, priority: 'low', status: 'pending' }] });
    await sleep(ms);
  }
  update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } });
  for (let i = 0; i < 3 && !cancelled; i++) {
    update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `c${i} ` }, _meta: { i } });
  }
  const toolCallId = 'call_write_1';
  update(sessionId, { sessionUpdate: 'tool_call', toolCallId, title: 'Write hello.txt', kind: 'edit', status: 'pending', rawInput: { file_path: 'hello.txt', content: 'hi' }, _meta: { claudeCode: { toolName: 'Write' } } });
  const res = cancelled ? { outcome: { outcome: 'cancelled' } } : await request('session/request_permission', {
    sessionId,
    toolCall: { toolCallId, title: 'Write hello.txt' },
    options: [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
    ],
  });
  const allowed = res?.outcome?.outcome === 'selected' && res.outcome.optionId === 'allow';
  if (allowed) writeFileSync('hello.txt', 'hi\n');
  update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status: allowed ? 'completed' : 'failed' });
  update(sessionId, { sessionUpdate: 'usage_update', used: 1234, size: 200000, cost: { amount: 0.01, currency: 'USD' }, _meta: { '_claude/model': 'deepseek-flash' } });
  update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } });
  send({ id, result: { stopReason: cancelled ? 'cancelled' : 'end_turn' } });
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.id !== undefined && waiting.has(m.id) && !m.method) {
    waiting.get(m.id)(m.result);
    waiting.delete(m.id);
    return;
  }
  switch (m.method) {
    case 'initialize':
      return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
    case 'session/new':
      return send({ id: m.id, result: { sessionId: 'fake-session', configOptions: [{ id: 'mode', name: 'Mode', type: 'select', currentValue: 'acceptEdits', options: [{ value: 'default', name: 'Default' }, { value: 'acceptEdits', name: 'Accept edits' }] }] } });
    case 'session/set_config_option':
      return send({ id: m.id, result: { configOptions: [{ id: 'mode', name: 'Mode', type: 'select', currentValue: m.params.value, options: [{ value: 'default', name: 'Default' }] }] } });
    case 'session/prompt':
      return void prompt(m.id, m.params);
    case 'session/cancel':
      cancelled = true;
      for (const [id, resolve] of waiting) {
        resolve({ outcome: { outcome: 'cancelled' } });
        waiting.delete(id);
      }
      return;
    default:
      if (m.id !== undefined) send({ id: m.id, error: { code: -32601, message: `fake agent: no ${m.method}` } });
  }
});
