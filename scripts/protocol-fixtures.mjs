// Writes packages/protocol/fixtures/{valid,invalid}/<variant>/<name>.json.
// An invalid fixture named `<name>@<code>.json` must be rejected with that code by both
// parsers. Rerunning rewrites the corpus from this table.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..', 'packages', 'protocol', 'fixtures');

const U = (c) => `01JC2G7Q8M3X9K4T5V6W7Y8Z9${c}`;
const SESSION = `session:${U('A')}`;
const NODE = `node:${U('B')}`;
const OTHER_NODE = `node:${U('E')}`;
const DEVICE = `device:${U('C')}`;
const REQ = `apr_${U('D')}`;
const NODE_EID = (n) => `${NODE}/ev_${U(String(n))}`;
const CP_EID = (rest) => `cp/${U('A')}/${rest}`;
const TS = '2026-11-05T08:00:00.123Z';
const SHA = 'a'.repeat(40);
const SHA2 = 'b'.repeat(40);
const AGENT = { kind: 'agent', harness: 'claude-code' };
const REPO = { provider: 'node_local', node: NODE, name: 'scratch' };
const HARNESS = { id: 'claude-code', version: '2.1.318', adapter_version: '0.100.0', models: ['deepseek-flash'], efforts: ['low', 'medium', 'high', 'max'], state: 'ready', detail: null, approval_model: 'per_tool', auth: 'gateway_api_key' };
const GATEWAY = { models: [
  { id: 'deepseek-flash', provider: 'deepseek', available: true, price: { input_cache_miss_nanousd_per_mtok: 150000000, output_nanousd_per_mtok: 600000000, tiered: true } },
  { id: 'openrouter/deepseek-v4.1-flash', provider: 'openrouter', available: false, price: null },
] };
const CAPS = { os: 'linux-x86_64', harnesses: [HARNESS], gateway: GATEWAY };
const SKILL = { kind: 'skill', name: 'stamp', description: 'Stamp a nonce.', body: 'Call the ticket tool.', files: [{ path: 'ref/notes.md', content: 'x' }] };
const INSTRUCTION = { kind: 'instruction', name: 'house-rules', body: 'Keep answers short.', harnesses: null };
const MCP_SERVER = { kind: 'mcp_server', name: 'tickets', command: '/usr/bin/node', args: ['/x/mcp-ticket.mjs'], env: [['TICKET_LOG', '/tmp/log.jsonl']], secret_env: ['TICKET_SECRET'] };
const POLICY = { kind: 'tool_policy', name: 'default', rules: [{ id: 'allow-ticket', server: 'tickets', tool: 'ticket', harnesses: null, verdict: 'allow' }], default_verdict: 'deny' };
const SNAPSHOT = { version: 4, sha256: 'c'.repeat(64), items: [INSTRUCTION, MCP_SERVER, SKILL, POLICY] };

const RAW = Symbol('raw');
const raw = (text) => ({ [RAW]: text });
const clone = (x) => structuredClone(x);
const without = (o, ...keys) => {
  const c = clone(o);
  for (const k of keys) delete c[k];
  return c;
};
const set = (o, patch) => ({ ...clone(o), ...patch });

const nodeEnv = (n, type, payload, extra = {}) => ({
  v: 1, eid: NODE_EID(n), ts: TS, actor: AGENT, causation_id: null, node_seq: n, type, payload, ...extra,
});
const placed = (seq, e) => ({ seq, epoch: 16, session: SESSION, ...e });
const cpEnv = (seq, rest, type, payload, actor = { kind: 'control_plane' }) => ({
  v: 1, seq, eid: CP_EID(rest), ts: TS, epoch: 16, session: SESSION, actor, causation_id: null, node_seq: null, type, payload,
});

const P = {
  epoch: { epoch: 16, primary: NODE },
  prompt: { text: 'create hello.txt containing hi' },
  message_chunk: { channel: 'answer', text: 'Creating the file.', parts: 2, meta: [null, { claudeCode: { x: 1 } }] },
  tool_call: { tool_call_id: 'toolu_01', op: 'create', title: 'Write hello.txt', kind: 'edit', status: 'pending', raw_input: { file_path: 'hello.txt', content: 'hi' }, raw: { sessionUpdate: 'tool_call', _meta: { claudeCode: {} } } },
  tool_call_patch: { tool_call_id: 'toolu_01', op: 'patch', status: 'in_progress', raw: { sessionUpdate: 'tool_call_update' } },
  tool_result: { tool_call_id: 'toolu_01', op: 'patch', status: 'completed', content: [{ type: 'diff', path: 'hello.txt', newText: 'hi' }], raw: { _meta: { claudeCode: { toolResponse: { type: 'create' } } } } },
  usage: { used: 34153, size: 200000, served_model: 'deepseek-flash', harness_cost: { amount: 0.0123, currency: 'USD' }, raw: { sessionUpdate: 'usage_update' } },
  approval_request: { request_id: REQ, tool_call_id: 'toolu_01', options: [{ option_id: 'allow', kind: 'allow_once', name: 'Allow' }, { option_id: 'reject', kind: 'reject_once', name: 'Reject' }], raw: {} },
  approval: { request_id: REQ, outcome: 'selected', option_id: 'allow' },
  workspace: { op: 'checkpoint', node: NODE, repo: REPO, branch: `alethio/${U('A')}`, commit: SHA, parent: SHA2, files_changed: 1, agent_commits: 0, trailers: { agent_session: SESSION, causation_id: NODE_EID(9), harness: 'claude-code', model: 'deepseek-flash' } },
  status: { state: 'done', stop_reason: 'end_turn' },
  harness_update: { acp_kind: 'available_commands_update', raw: { availableCommands: [] } },
  error: { where: 'workspace', message: 'git config audit failed', raw: null },
  model_call: {
    call_id: `mc_${U('G')}`, wire: 'anthropic_messages', provider: 'deepseek', requested_model: 'deepseek-flash', upstream_model: 'deepseek-flash',
    served_model: 'deepseek-flash', stream: true, request_effort: 'low', request_tools: ['Bash', 'mcp__alethio__tickets__ticket'], status: 200, outcome: 'ok',
    partial: false, tokens: { input_total: 37, input_cache_hit: 0, input_cache_miss: 37, input_cache_write: 0, output: 12, reasoning: null },
    cost: { nanousd: 12750, price_id: 'deepseek-flash', tier: 'off_peak' },
    usage_raw: { source: 'sse', objects: [{ at: 'message_start.message.usage', usage: { input_tokens: 37 } }, { at: 'message_delta.usage', usage: { output_tokens: 12 } }] },
    started_at: TS, ttfb_ms: 210, duration_ms: 900, request_bytes: 1200, response_bytes: 3400, error: null,
  },
  mcp_call: {
    call_id: `hc_${U('H')}`, server: 'tickets', tool: 'ticket', exposed_as: 'tickets__ticket', arguments: { nonce: 'n1' }, verdict: 'allow',
    policy: { registry_version: 4, rule_id: 'allow-ticket' }, outcome: 'ok', result: { content: [{ type: 'text', text: 'T-0011aabb' }] },
    server_pid: 4242, duration_ms: 12, error: null,
  },
  compiled: {
    harness: 'claude-code', registry_version: 4, registry_sha256: 'c'.repeat(64),
    files: [{ path: '.claude/skills/stamp/SKILL.md', sha256: 'd'.repeat(64), item: 'skill:stamp' }],
    home_files: [{ path: '.codex/config.toml', sha256: 'e'.repeat(64) }],
    skipped: [{ path: 'CLAUDE.md', reason: 'exists_not_generated' }],
    mcp: { name: 'alethio', transport: 'http', tools: ['tickets__ticket'], untrusted: [], dropped: [{ server: 'tickets', tool: 'x'.repeat(60), reason: 'name_too_long' }] },
  },
};

const nodeEvent = (n, type, payload = P[type], extra) => nodeEnv(n, type, payload, extra);
const ev = (type, payload = P[type]) => placed(5, nodeEvent(3, type, payload));

const fixtures = {};
function add(variant, valid, invalid = {}) {
  fixtures[variant] = { valid, invalid };
}

// Events. Valid: a canonical instance. Invalid: payload shape errors.
add('event.epoch', { canonical: cpEnv(1, 'epoch/16', 'epoch', P.epoch) }, {
  'epoch-string': cpEnv(1, 'epoch/16', 'epoch', set(P.epoch, { epoch: '16' })),
  'missing-primary': cpEnv(1, 'epoch/16', 'epoch', without(P.epoch, 'primary')),
});
add('event.prompt', {
  canonical: cpEnv(2, 'prompt', 'prompt', P.prompt, { kind: 'user', device: DEVICE }),
  'unknown-keys-dropped': set(cpEnv(2, 'prompt', 'prompt', set(P.prompt, { extra: 1 })), { future_field: true }),
  'integral-float-seq': raw(JSON.stringify(cpEnv(2, 'prompt', 'prompt', P.prompt)).replace('"seq":2,', '"seq":2.0,')),
  'exponent-epoch': raw(JSON.stringify(cpEnv(2, 'prompt', 'prompt', P.prompt)).replace('"epoch":16,', '"epoch":1.6e1,')),
}, {
  'missing-text': cpEnv(2, 'prompt', 'prompt', {}),
  'unknown-actor-kind': cpEnv(2, 'prompt', 'prompt', P.prompt, { kind: 'robot' }),
  'bad-session-id': set(cpEnv(2, 'prompt', 'prompt', P.prompt), { session: 'session:not-a-ulid' }),
  'bad-eid-origin': set(cpEnv(2, 'prompt', 'prompt', P.prompt), { eid: 'evil/prompt' }),
  'v-zero': set(cpEnv(2, 'prompt', 'prompt', P.prompt), { v: 0 }),
  'missing-seq': without(cpEnv(2, 'prompt', 'prompt', P.prompt), 'seq'),
  'negative-seq': set(cpEnv(2, 'prompt', 'prompt', P.prompt), { seq: -1 }),
  'fractional-seq': set(cpEnv(2, 'prompt', 'prompt', P.prompt), { seq: 2.5 }),
  'unsafe-integer-seq': set(cpEnv(2, 'prompt', 'prompt', P.prompt), { seq: 2 ** 53 }),
  'bad-timestamp': set(cpEnv(2, 'prompt', 'prompt', P.prompt), { ts: '2026-11-05 08:00:00' }),
  'not-an-object': [1, 2, 3],
  'truncated-json': raw('{"v":1,"seq":'),
});
add('event.cancel_request', { canonical: cpEnv(9, `cancel/${U('F')}`, 'cancel_request', {}, { kind: 'user', device: DEVICE }) }, {
  'payload-null': cpEnv(9, `cancel/${U('F')}`, 'cancel_request', null),
  'payload-array': cpEnv(9, `cancel/${U('F')}`, 'cancel_request', []),
});
add('event.message_chunk', {
  canonical: ev('message_chunk'),
  thought: ev('message_chunk', { channel: 'thought', text: 'hmm', parts: 1, meta: [null] }),
}, {
  'parts-meta-mismatch': ev('message_chunk', set(P.message_chunk, { parts: 3 })),
  'zero-parts': ev('message_chunk', { channel: 'answer', text: '', parts: 0, meta: [] }),
  'bad-channel': ev('message_chunk', set(P.message_chunk, { channel: 'shout' })),
});
add('event.tool_call', {
  create: ev('tool_call'),
  patch: ev('tool_call', P.tool_call_patch),
  'null-optionals-dropped': ev('tool_call', set(P.tool_call_patch, { title: null, raw_input: null })),
}, {
  'missing-raw': ev('tool_call', without(P.tool_call_patch, 'raw')),
  'array-for-payload': ev('tool_call', ['toolu_01', 'create']),
  'bad-op': ev('tool_call', set(P.tool_call, { op: 'delete' })),
  'empty-tool-call-id': ev('tool_call', set(P.tool_call, { tool_call_id: '' })),
  'title-number': ev('tool_call', set(P.tool_call, { title: 7 })),
});
add('event.tool_result', { canonical: ev('tool_result') }, {
  'non-terminal-status': ev('tool_result', set(P.tool_result, { status: 'in_progress' })),
  'missing-status': ev('tool_result', without(P.tool_result, 'status')),
});
add('event.usage', {
  canonical: ev('usage'),
  'nothing-reported': ev('usage', { used: 10, size: 100, served_model: null, harness_cost: null, raw: {} }),
}, {
  'used-string': ev('usage', set(P.usage, { used: '10' })),
  'cost-missing-currency': ev('usage', set(P.usage, { harness_cost: { amount: 1 } })),
});
add('event.approval_request', { canonical: ev('approval_request') }, {
  'bad-request-id': ev('approval_request', set(P.approval_request, { request_id: 'req-1' })),
  'bad-option-kind': ev('approval_request', set(P.approval_request, { options: [{ option_id: 'a', kind: 'maybe', name: 'Maybe' }] })),
});
add('event.approval', { canonical: cpEnv(7, `approval/${REQ}`, 'approval', P.approval, { kind: 'user', device: DEVICE }) }, {
  'outcome-cancelled': cpEnv(7, `approval/${REQ}`, 'approval', set(P.approval, { outcome: 'cancelled' })),
  'missing-option-id': cpEnv(7, `approval/${REQ}`, 'approval', without(P.approval, 'option_id')),
});
add('event.workspace', { canonical: ev('workspace') }, {
  'short-sha': ev('workspace', set(P.workspace, { commit: 'abc123' })),
  'uppercase-sha': ev('workspace', set(P.workspace, { commit: 'A'.repeat(40) })),
  'missing-trailers': ev('workspace', without(P.workspace, 'trailers')),
  'repo-github': ev('workspace', set(P.workspace, { repo: { provider: 'github', owner: 'x', name: 'y' } })),
});
add('event.status', {
  done: ev('status'),
  queued: cpEnv(3, 'queued', 'status', { state: 'queued' }),
  'failed-with-detail': ev('status', { state: 'failed', detail: 'node restarted before checkpoint' }),
}, {
  'awaiting-approval-is-not-a-status': ev('status', { state: 'awaiting_approval' }),
  'stop-reason-number': ev('status', { state: 'done', stop_reason: 1 }),
});
add('event.harness_update', { canonical: ev('harness_update') }, {
  'missing-acp-kind': ev('harness_update', { raw: {} }),
});
add('event.error', { canonical: ev('error'), 'raw-missing-reads-null': ev('error', { where: 'x', message: 'y' }) }, {
  'missing-where': ev('error', { message: 'y', raw: null }),
  'envelope-as-array': [1, 5, NODE_EID(1), TS, 16, SESSION, AGENT, null, 3, 'error', {}],
});
add('event.model_call', {
  canonical: ev('model_call', P.model_call),
  'rejected-unpriced': ev('model_call', set(P.model_call, { outcome: 'rejected_revoked', status: 401, served_model: null, tokens: null, cost: null, usage_raw: null, ttfb_ms: null })),
}, {
  'float-nanousd': ev('model_call', set(P.model_call, { cost: { nanousd: 12.5, price_id: 'deepseek-flash', tier: 'off_peak' } })),
  'openai-chat-wire': ev('model_call', set(P.model_call, { wire: 'openai_chat' })),
  'bad-call-id': ev('model_call', set(P.model_call, { call_id: 'mc_1' })),
});
add('event.mcp_call', {
  canonical: ev('mcp_call', P.mcp_call),
  'unresolved-revoked': ev('mcp_call', set(P.mcp_call, { server: null, verdict: null, policy: null, outcome: 'server_error', result: null, server_pid: null, error: 'revoked' })),
}, {
  'unknown-outcome': ev('mcp_call', set(P.mcp_call, { outcome: 'exploded' })),
  'server-with-double-underscore': ev('mcp_call', set(P.mcp_call, { server: 'tic__kets' })),
  'missing-result': ev('mcp_call', without(P.mcp_call, 'result')),
});
add('event.compiled', { canonical: ev('compiled', P.compiled) }, {
  'absolute-path': ev('compiled', set(P.compiled, { files: [{ path: '/etc/passwd', sha256: 'd', item: 'skill:x' }] })),
  'dotdot-path': ev('compiled', set(P.compiled, { skipped: [{ path: '../x', reason: 'symlink_in_path' }] })),
  'bad-transport': ev('compiled', set(P.compiled, { mcp: set(P.compiled.mcp, { transport: 'carrier_pigeon' }) })),
});
add('event.unknown', {
  'future-type': ev('spawn', { child: SESSION }),
  'envelope-v2': set(ev('status'), { v: 2, new_envelope_field: 'x' }),
  'v2-payload-not-checked': set(ev('status', { state: 'hibernating' }), { v: 2 }),
  'prototype-key-type': ev('constructor', {}),
  'literal-unknown-type': ev('unknown', { anything: true }),
}, {
  'payload-missing': without(ev('ping', {}), 'payload'),
  'future-type-bad-envelope': without(ev('spawn', {}), 'eid'),
  'type-not-a-string': ev(7, {}),
});

// Node to control plane.
const batch = (events) => ({ t: 'events', session: SESSION, events });
add('node_to_cp.hello', {
  canonical: { t: 'hello', protocol: 1, node: NODE, name: 'laptop', version: '0.1.0', capabilities: CAPS, pending_events: 0 },
  'protocol-2-parses': { t: 'hello', protocol: 2, node: NODE, name: 'laptop', version: '0.2.0', capabilities: CAPS, pending_events: 0 },
}, {
  'missing-node': { t: 'hello', protocol: 1, name: 'laptop', version: '0.1.0', capabilities: CAPS, pending_events: 0 },
  'pending-events-string': { t: 'hello', protocol: 1, node: NODE, name: 'laptop', version: '0.1.0', capabilities: CAPS, pending_events: '3' },
  'bad-harness-id': { t: 'hello', protocol: 1, node: NODE, name: 'l', version: '0', capabilities: { os: 'x', harnesses: [{ id: 'Claude Code', version: '1', adapter_version: '1', models: [] }] }, pending_events: 0 },
  'unknown-frame-type': { t: 'goodbye' },
  'capabilities-as-array': { t: 'hello', protocol: 1, node: NODE, name: 'l', version: '0', capabilities: ['linux', []], pending_events: 0 },
  'frame-as-array': ['hello', 1, NODE, 'l', '0', CAPS, 0],
});
add('node_to_cp.events', {
  turn: batch([
    nodeEvent(1, 'status', { state: 'starting' }, { actor: { kind: 'node', node: NODE } }),
    nodeEvent(2, 'message_chunk'),
    nodeEvent(3, 'tool_call'),
    nodeEvent(4, 'approval_request'),
    nodeEvent(5, 'tool_result'),
    nodeEvent(6, 'usage'),
    nodeEvent(7, 'harness_update'),
    nodeEvent(8, 'workspace', P.workspace, { actor: { kind: 'node', node: NODE }, causation_id: NODE_EID(9) }),
    nodeEvent(9, 'status', P.status, { actor: { kind: 'node', node: NODE } }),
  ]),
  empty: batch([]),
}, {
  'node-sends-approval@forbidden': batch([nodeEvent(1, 'approval', P.approval)]),
  'node-sends-prompt@forbidden': batch([nodeEvent(1, 'prompt', P.prompt)]),
  'node-sends-epoch@forbidden': batch([nodeEvent(1, 'epoch', P.epoch)]),
  'node-sends-cancel-request@forbidden': batch([nodeEvent(1, 'cancel_request', {})]),
  'node-sends-status-queued@forbidden': batch([nodeEvent(1, 'status', { state: 'queued' })]),
  'node-sends-unknown-type@forbidden': batch([nodeEvent(1, 'spawn', {})]),
  'node-sends-v2@forbidden': batch([nodeEvent(1, 'status', P.status, { v: 2 })]),
  'actor-user@forbidden': batch([nodeEvent(1, 'message_chunk', P.message_chunk, { actor: { kind: 'user', device: DEVICE } })]),
  'actor-control-plane@forbidden': batch([nodeEvent(1, 'message_chunk', P.message_chunk, { actor: { kind: 'control_plane' } })]),
  'cp-eid-prefix@forbidden': batch([nodeEvent(1, 'message_chunk', P.message_chunk, { eid: CP_EID('prompt') })]),
  'actor-node-not-eid-origin@forbidden': batch([nodeEvent(1, 'status', P.status, { actor: { kind: 'node', node: OTHER_NODE } })]),
  'missing-node-seq@forbidden': batch([nodeEvent(1, 'message_chunk', P.message_chunk, { node_seq: null })]),
  'oversize-event@too_large': batch([nodeEvent(1, 'tool_call', set(P.tool_call, { raw: { blob: 'x'.repeat(300 * 1024) } }))]),
  'too-many-events@too_large': batch(Array.from({ length: 257 }, (_, i) => nodeEvent(i + 1, 'harness_update'))),
  'one-bad-event-fails-batch': batch([nodeEvent(1, 'message_chunk'), nodeEvent(2, 'message_chunk', set(P.message_chunk, { parts: 'two' }))]),
  'events-not-array': { t: 'events', session: SESSION, events: {} },
});
add('node_to_cp.job_ack', {
  ok: { t: 'job_ack', session: SESSION, seq: 2, result: { ok: true } },
  failed: { t: 'job_ack', session: SESSION, seq: 7, result: { ok: false, reason: 'no such pending request' } },
}, {
  'failed-without-reason': { t: 'job_ack', session: SESSION, seq: 7, result: { ok: false } },
  'ok-not-boolean': { t: 'job_ack', session: SESSION, seq: 7, result: { ok: 'yes' } },
  'ok-with-bad-reason-type': { t: 'job_ack', session: SESSION, seq: 7, result: { ok: true, reason: 5 } },
  'result-as-array': { t: 'job_ack', session: SESSION, seq: 7, result: [true] },
});

// Control plane to node.
add('cp_to_node.welcome', { canonical: { t: 'welcome', protocol: 1, node: NODE, server_time: '2026-11-05T08:00:00+01:00' } }, {
  'bad-server-time': { t: 'welcome', protocol: 1, node: NODE, server_time: 'yesterday' },
});
add('cp_to_node.ack', { canonical: { t: 'ack', session: SESSION, acks: [{ eid: NODE_EID(1), seq: 4 }, { eid: NODE_EID(2), seq: 5 }] } }, {
  'ack-missing-seq': { t: 'ack', session: SESSION, acks: [{ eid: NODE_EID(1) }] },
});
add('cp_to_node.reject', {
  gap: { t: 'reject', session: SESSION, reason: 'gap', expected_node_seq: 4 },
  forbidden: { t: 'reject', session: SESSION, reason: 'forbidden', eid: NODE_EID(1) },
  'malformed-no-eid': { t: 'reject', session: SESSION, reason: 'malformed', eid: null },
}, {
  'unknown-reason': { t: 'reject', session: SESSION, reason: 'nope', eid: null },
  'gap-missing-expected': { t: 'reject', session: SESSION, reason: 'gap' },
});
const jobFrame = (body) => ({ t: 'job', session: SESSION, seq: 2, eid: CP_EID('prompt'), body });
add('cp_to_node.job.start_session', {
  canonical: jobFrame({ kind: 'start_session', prompt: P.prompt.text, harness: 'claude-code', model: 'deepseek-flash', effort: 'low', repo: REPO, registry: SNAPSHOT }),
  'effort-absent-reads-null': jobFrame({ kind: 'start_session', prompt: 'x', harness: 'codex', model: 'm', repo: REPO, registry: { version: 0, sha256: '', items: [] } }),
}, {
  'effort-ultra': jobFrame({ kind: 'start_session', prompt: 'x', harness: 'claude-code', model: 'm', effort: 'ultra', repo: REPO, registry: SNAPSHOT }),
  'missing-registry': jobFrame({ kind: 'start_session', prompt: 'x', harness: 'claude-code', model: 'm', effort: null, repo: REPO }),
  'repo-github': jobFrame({ kind: 'start_session', prompt: 'x', harness: 'claude-code', model: 'm', repo: { provider: 'github' } }),
  'unknown-job-kind': jobFrame({ kind: 'reboot' }),
});
add('cp_to_node.job.approval_decision', {
  canonical: jobFrame({ kind: 'approval_decision', decision: P.approval }),
}, {
  'outcome-cancelled': jobFrame({ kind: 'approval_decision', decision: set(P.approval, { outcome: 'cancelled' }) }),
});
add('cp_to_node.job.cancel', { canonical: jobFrame({ kind: 'cancel' }) }, {
  'missing-session': without(jobFrame({ kind: 'cancel' }), 'session'),
  'eid-not-event-id': set(jobFrame({ kind: 'cancel' }), { eid: 'prompt' }),
});

// API bodies.
const summary = { session: SESSION, title: 'create hello.txt containing hi', state: 'awaiting_approval', node: NODE, harness: 'claude-code', model: 'deepseek-flash', created_at: TS, updated_at: TS, last_seq: 6, pending_approvals: 1, effort: 'low', registry_version: 4, spend_nanousd: 32466222 };
const nodeSummary = { node: NODE, name: 'laptop', online: true, last_seen: TS, capabilities: CAPS };
const events = [cpEnv(1, 'epoch/16', 'epoch', P.epoch), cpEnv(2, 'prompt', 'prompt', P.prompt, { kind: 'user', device: DEVICE }), ev('spawn', {})];
add('api.pair_claim_request', { device: { code: 'ABCD-1234', kind: 'device', name: 'phone' } }, {
  'bad-kind': { code: 'ABCD-1234', kind: 'admin', name: 'phone' },
  'missing-code': { kind: 'node', name: 'laptop' },
});
add('api.pair_claim_response', {
  device: { device: DEVICE },
  node: { node: NODE, token: 'tok_secret' },
  'node-without-token-falls-back-to-device': { node: NODE, device: DEVICE },
}, {
  'node-without-token': { node: NODE },
  'device-bad-id': { device: 'device:1' },
});
add('api.pair_codes_request', { node: { kind: 'node' } }, { 'missing-kind': {} });
add('api.pair_codes_response', { canonical: { code: 'WXYZ-9876', expires_at: TS } }, { 'expires-at-number': { code: 'WXYZ-9876', expires_at: 1762329600 } });
add('api.me_response', { canonical: { device: DEVICE, name: 'phone' } }, { 'node-id-as-device': { device: NODE, name: 'phone' } });
add('api.node_list', { one: [nodeSummary], empty: [] }, {
  'online-string': [set(nodeSummary, { online: 'yes' })],
  'effort-ultra': [set(nodeSummary, { capabilities: set(CAPS, { harnesses: [set(HARNESS, { efforts: ['ultra'] })] }) })],
  'missing-gateway': [set(nodeSummary, { capabilities: without(CAPS, 'gateway') })],
  'float-price': [set(nodeSummary, { capabilities: set(CAPS, { gateway: { models: [set(GATEWAY.models[0], { price: { input_cache_miss_nanousd_per_mtok: 0.15, output_nanousd_per_mtok: 1, tiered: false } })] } }) })],
  'not-an-array': nodeSummary,
});
add('api.session_list', { one: [summary] }, {
  'state-unknown': [set(summary, { state: 'paused' })],
  'missing-last-seq': [without(summary, 'last_seq')],
});
add('api.create_session_request', {
  canonical: { client_request_id: 'cr_1', prompt: P.prompt.text, node: NODE, harness: 'claude-code', model: 'deepseek-flash', repo: REPO, effort: 'high' },
  'm1-body-effort-null': { client_request_id: 'cr_1', prompt: P.prompt.text, node: NODE, harness: 'claude-code', model: 'deepseek-flash', repo: REPO },
}, {
  'effort-ultra': { client_request_id: 'cr_1', prompt: 'x', node: NODE, harness: 'claude-code', model: 'm', repo: REPO, effort: 'ultra' },
  'missing-repo': { client_request_id: 'cr_1', prompt: 'x', node: NODE, harness: 'claude-code', model: 'm' },
  'harness-uppercase': { client_request_id: 'cr_1', prompt: 'x', node: NODE, harness: 'Claude', model: 'm', repo: REPO },
});
add('api.create_session_response', { canonical: { session: SESSION } }, { 'bad-session': { session: U('A') } });
add('api.events_page', { canonical: { events, last_seq: 5 }, empty: { events: [], last_seq: 0 } }, {
  'bad-event-inside': { events: [without(events[0], 'eid')], last_seq: 1 },
});
add('api.seq_response', { canonical: { seq: 9 } }, { 'seq-null': { seq: null } });
add('api.stream_frame', { canonical: { t: 'events', events } }, {
  'other-frame': { t: 'ping' },
  'events-missing': { t: 'events' },
});
add('api.decide_request', { canonical: { request_id: REQ, option_id: 'allow' } }, { 'missing-option': { request_id: REQ } });
add('api.cancel_session_request', { canonical: { client_request_id: 'cr_2' } }, { 'id-number': { client_request_id: 2 } });
add('api.api_error', {
  'already-decided': { error: 'already_decided', decision: P.approval },
  'session-ended': { error: 'session_ended' },
  'rate-limited': { error: 'rate_limited' },
  'bad-item': { error: 'bad_item', message: '$.secret_env[0]: invalid EnvName' },
  'unsupported-verdict': { error: 'unsupported_verdict' },
  'too-large': { error: 'too_large' },
}, {
  'bad-item-without-message': { error: 'bad_item' },
  'already-decided-without-decision': { error: 'already_decided' },
  'unknown-error': { error: 'teapot' },
});

add('api.registry_item', {
  skill: SKILL,
  'skill-files-absent-reads-empty': without(SKILL, 'files'),
  instruction: set(INSTRUCTION, { harnesses: ['codex', 'dsh'] }),
  'mcp-server': MCP_SERVER,
  'tool-policy-ask-parses': set(POLICY, { rules: [{ id: 'ask-all', server: '*', tool: '*', harnesses: ['codex'], verdict: 'ask' }] }),
}, {
  'skill-name-dotdot': set(SKILL, { name: '../x' }),
  'server-name-double-underscore': set(MCP_SERVER, { name: 'tic__kets' }),
  'server-name-17-chars': set(MCP_SERVER, { name: 'a'.repeat(17) }),
  'secret-env-deepseek': set(MCP_SERVER, { secret_env: ['deepseek'] }),
  'secret-env-provider-path': set(MCP_SERVER, { secret_env: ['provider/deepseek'] }),
  'relative-command': set(MCP_SERVER, { command: 'node' }),
  'skill-path-backslash': set(SKILL, { files: [{ path: 'a\\b.md', content: '' }] }),
  'skill-path-dotdot': set(SKILL, { files: [{ path: 'a/../b.md', content: '' }] }),
  'skill-path-alethio': set(SKILL, { files: [{ path: '.alethio/generated.json', content: '' }] }),
  'skill-path-nul': set(SKILL, { files: [{ path: 'a\u0000b', content: '' }] }),
  'skill-path-case-collision': set(SKILL, { files: [{ path: 'Notes.md', content: '' }, { path: 'NOTES.md', content: '' }] }),
  'skill-path-shadows-skill-md': set(SKILL, { files: [{ path: 'Skill.MD', content: '' }] }),
  'duplicate-env': set(MCP_SERVER, { env: [['A', '1']], secret_env: ['A'] }),
  'duplicate-rule-id': set(POLICY, { rules: [POLICY.rules[0], POLICY.rules[0]] }),
  'policy-not-default': set(POLICY, { name: 'mine' }),
  'unknown-kind': { kind: 'agent', name: 'x' },
});
add('api.registry_snapshot', { canonical: SNAPSHOT, empty: { version: 0, sha256: '', items: [] } }, {
  'bad-item-inside': set(SNAPSHOT, { items: [set(SKILL, { name: 'Bad' })] }),
  'version-negative': set(SNAPSHOT, { version: -1 }),
});
add('api.registry_write_response', { canonical: { version: 5 } }, { 'version-string': { version: '5' } });

rmSync(join(root, 'valid'), { recursive: true, force: true });
rmSync(join(root, 'invalid'), { recursive: true, force: true });
let nValid = 0;
let nInvalid = 0;
for (const [variant, { valid, invalid }] of Object.entries(fixtures)) {
  for (const [kind, set_] of [['valid', valid], ['invalid', invalid]]) {
    const dir = join(root, kind, variant);
    mkdirSync(dir, { recursive: true });
    for (const [name, value] of Object.entries(set_)) {
      const file = join(dir, `${name.includes('@') ? name : kind === 'invalid' ? `${name}@malformed` : name}.json`);
      const big = JSON.stringify(value).length > 64 * 1024;
      const text = value?.[RAW] ?? (big ? JSON.stringify(value) : JSON.stringify(value, null, 2));
      writeFileSync(file, `${text}\n`);
      if (kind === 'valid') nValid++;
      else nInvalid++;
    }
  }
}
console.log(`wrote ${nValid} valid and ${nInvalid} invalid fixtures for ${Object.keys(fixtures).length} variants`);
