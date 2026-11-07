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
const SET = `set_${U('F')}`;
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

const CHILD = `session:${U('J')}`;
const HC = `hc_${U('H')}`;
const BUDGET = { tokens: null, nanousd: 3000000, wall_ms: null };
const LIMITS = { budget: { tokens: 4000000, nanousd: 100000000, wall_ms: 3600000 }, max_depth: 3, max_fanout: 8, max_agents: 16, max_pair_rounds: 20, max_turns: 8, send_back_rounds: 2, stuck_after_ms: 300000, coordination_budget_pct: 10 };
const PARTY = { kind: 'agent', name: 'alpha', session: CHILD, harness: 'codex' };
const MSG = { message_id: `msg_${U('K')}`, role: 'agent', parts: [{ kind: 'text', text: 'alpha-done 41' }], context_id: SESSION, task_id: CHILD, metadata: { kind: 'inform', causation: null, ttl_s: 3600 } };
const DENY = { id: 'no-topic', server: 'topic', tool: '*', harnesses: null, verdict: 'deny' };
const SETUP = {
  root: SESSION, parent: SESSION, name: 'alpha', depth: 1, profile: 'coder-codex', role: 'You implement one board task.', skills: null,
  brief_md: '# Brief for alpha', checks: [{ criterion: 'a1', kind: 'file_contains', path: 'a.txt', text: 'NA' }],
  limits: { tokens: null, nanousd: 3000000 }, floor: 'escalation', deny: [DENY],
  tools: [{ server: 'agents', tool: 'spawn', description: 'Start a child agent.', input_schema: { type: 'object', properties: {} } }],
};
const M3 = {
  spawn: { call_id: HC, child: CHILD, name: 'alpha', profile: 'coder-codex', harness: 'codex', model: 'deepseek-flash', effort: 'low', workspace: 'fork', budget: BUDGET, depth: 1, floor: 'escalation', brief_sha256: 'f'.repeat(64) },
  result: { turn: 1, text: 'ROUND-1 41', stop_reason: 'end_turn', checks: [{ criterion: 'a1', ok: true, detail: null }] },
  agent_message: { direction: 'out', from: PARTY, to: 'agent:beta', message: MSG, call_id: HC, delivered_to: [SESSION], label: null },
  ping: { from: { kind: 'swarm' }, note: 'you look stuck', reason: 'stuck' },
  validation: { validator: 'response', subject: { turn: 1 }, verdict: 'send_back', round: 1, checks: [{ name: 'criterion:a2', ok: false, detail: 'ROUND-2 not in the result' }] },
  board: { call_id: HC, op: 'claim', key: 't-a', ok: false, refusal: 'already_claimed', version: 4 },
  swarm: { kind: 'limit', limit: 'nanousd', scope: CHILD, spent: 3100000, cap: 3000000, action: 'killed' },
  close_request: { reason: 'accepted', by: { kind: 'validator', validator: 'response' } },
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
  'future-type': ev('teleport', { child: SESSION }),
  'envelope-v2': set(ev('status'), { v: 2, new_envelope_field: 'x' }),
  'v2-payload-not-checked': set(ev('status', { state: 'hibernating' }), { v: 2 }),
  'prototype-key-type': ev('constructor', {}),
  'literal-unknown-type': ev('unknown', { anything: true }),
}, {
  'payload-missing': without(ev('teleport', {}), 'payload'),
  'future-type-bad-envelope': without(ev('teleport', {}), 'eid'),
  'type-not-a-string': ev(7, {}),
});

// M3 events.
const cpEv = (type, payload = M3[type]) => cpEnv(7, `swarm/1/${type}`, type, payload);
add('event.spawn', { canonical: cpEv('spawn'), 'no-call-share': cpEv('spawn', set(M3.spawn, { call_id: null, profile: null, effort: null, workspace: 'share' })) }, {
  'name-uppercase': cpEv('spawn', set(M3.spawn, { name: 'Alpha' })),
  'workspace-clone': cpEv('spawn', set(M3.spawn, { workspace: 'clone' })),
  'budget-float': cpEv('spawn', set(M3.spawn, { budget: set(BUDGET, { nanousd: 1.5 }) })),
});
add('event.result', { canonical: ev('result', M3.result), 'no-checks': ev('result', set(M3.result, { checks: [] })) }, {
  'missing-text': ev('result', without(M3.result, 'text')),
  'check-ok-string': ev('result', set(M3.result, { checks: [{ criterion: 'a1', ok: 'yes', detail: null }] })),
});
add('event.agent_message', { canonical: cpEv('agent_message'), 'in-flagged': cpEv('agent_message', set(M3.agent_message, { direction: 'in', call_id: null, delivered_to: [], label: 'flagged' })) }, {
  'direction-sideways': cpEv('agent_message', set(M3.agent_message, { direction: 'sideways' })),
  'from-string': cpEv('agent_message', set(M3.agent_message, { from: 'alpha' })),
});
add('event.ping', { canonical: cpEv('ping'), 'from-agent': cpEv('ping', set(M3.ping, { from: PARTY, reason: 'agent' })) }, {
  'reason-boredom': cpEv('ping', set(M3.ping, { reason: 'boredom' })),
});
add('event.validation', { canonical: cpEv('validation'), 'accept-unchecked': cpEv('validation', set(M3.validation, { verdict: 'accept_unchecked', round: null, checks: [] })) }, {
  'verdict-maybe': cpEv('validation', set(M3.validation, { verdict: 'maybe' })),
  'validator-llm': cpEv('validation', set(M3.validation, { validator: 'llm' })),
});
add('event.board', { canonical: cpEv('board'), 'ok-add': cpEv('board', set(M3.board, { op: 'add', ok: true, refusal: null })) }, {
  'version-negative': cpEv('board', set(M3.board, { version: -1 })),
});
add('event.swarm', {
  limit: cpEv('swarm'),
  deadlock: cpEv('swarm', { kind: 'deadlock', cycle: ['g1', 'g2'] }),
  stuck: cpEv('swarm', { kind: 'stuck', agent: 'w', idle_ms: 31000, pinged: 'root' }),
  killed: cpEv('swarm', { kind: 'killed', by: { kind: 'user', device: DEVICE }, subtree: [CHILD, SESSION], reason: 'killed' }),
}, {
  'unknown-kind': cpEv('swarm', { kind: 'meteor' }),
  'deadlock-bad-name': cpEv('swarm', { kind: 'deadlock', cycle: ['G1'] }),
});
add('event.close_request', { canonical: cpEv('close_request'), killed: cpEv('close_request', { reason: 'killed', by: { kind: 'user', device: DEVICE } }) }, {
  'reason-bored': cpEv('close_request', set(M3.close_request, { reason: 'bored' })),
  'missing-by': cpEv('close_request', without(M3.close_request, 'by')),
});

// Node to control plane.
const batch = (events) => ({ t: 'events', session: SESSION, events });
add('node_to_cp.hello', {
  canonical: { t: 'hello', protocol: 1, node: NODE, name: 'laptop', version: '0.1.0', capabilities: CAPS, pending_events: 0 },
  'protocol-2-parses': { t: 'hello', protocol: 2, node: NODE, name: 'laptop', version: '0.2.0', capabilities: CAPS, pending_events: 0 },
  'm3-agents-feature': { t: 'hello', protocol: 1, node: NODE, name: 'laptop', version: '0.3.0', capabilities: set(CAPS, { features: ['agents'], max_live_sessions: 12 }), pending_events: 0 },
}, {
  'features-not-array': { t: 'hello', protocol: 1, node: NODE, name: 'laptop', version: '0.3.0', capabilities: set(CAPS, { features: 'agents' }), pending_events: 0 },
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
  'm3-turn': batch([
    nodeEvent(1, 'status', { state: 'running', turn: 1 }, { actor: { kind: 'node', node: NODE } }),
    nodeEvent(2, 'tool_call', set(P.tool_call, { native_subagent: true })),
    nodeEvent(3, 'result', M3.result, { actor: { kind: 'node', node: NODE } }),
    nodeEvent(4, 'status', { state: 'idle', turn: 1 }, { actor: { kind: 'node', node: NODE } }),
    nodeEvent(5, 'mcp_call', set(P.mcp_call, { server: 'agents', outcome: 'busy' }), { actor: { kind: 'node', node: NODE } }),
    nodeEvent(6, 'model_call', set(P.model_call, { outcome: 'rejected_scope', cost: null }), { actor: { kind: 'node', node: NODE } }),
  ]),
}, {
  'node-sends-approval@forbidden': batch([nodeEvent(1, 'approval', P.approval)]),
  'node-sends-prompt@forbidden': batch([nodeEvent(1, 'prompt', P.prompt)]),
  'node-sends-epoch@forbidden': batch([nodeEvent(1, 'epoch', P.epoch)]),
  'node-sends-cancel-request@forbidden': batch([nodeEvent(1, 'cancel_request', {})]),
  'node-sends-status-queued@forbidden': batch([nodeEvent(1, 'status', { state: 'queued' })]),
  'node-sends-unknown-type@forbidden': batch([nodeEvent(1, 'teleport', {})]),
  'node-sends-spawn@forbidden': batch([nodeEvent(1, 'spawn', M3.spawn)]),
  'node-sends-validation@forbidden': batch([nodeEvent(1, 'validation', M3.validation)]),
  'node-sends-close-request@forbidden': batch([nodeEvent(1, 'close_request', M3.close_request)]),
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
add('node_to_cp.coord', {
  canonical: { t: 'coord', call: HC, session: SESSION, tool: 'agents__spawn', args: { name: 'alpha' } },
}, {
  'bad-call-id': { t: 'coord', call: 'hc_1', session: SESSION, tool: 'agents__spawn', args: {} },
  'missing-args': { t: 'coord', call: HC, session: SESSION, tool: 'agents__spawn' },
});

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
  'm3-agent-fork': jobFrame({ kind: 'start_session', prompt: 'x', harness: 'codex', model: 'deepseek-flash', effort: null, repo: { provider: 'session_fork', node: NODE, parent: SESSION }, registry: SNAPSHOT, agent: SETUP }),
}, {
  'agent-floor-lax': jobFrame({ kind: 'start_session', prompt: 'x', harness: 'codex', model: 'm', effort: null, repo: REPO, registry: SNAPSHOT, agent: set(SETUP, { floor: 'lax' }) }),
  'check-path-dotdot': jobFrame({ kind: 'start_session', prompt: 'x', harness: 'codex', model: 'm', effort: null, repo: REPO, registry: SNAPSHOT, agent: set(SETUP, { checks: [{ criterion: 'a', kind: 'file_exists', path: '../x', text: null }] }) }),
  'fork-without-parent': jobFrame({ kind: 'start_session', prompt: 'x', harness: 'codex', model: 'm', effort: null, repo: { provider: 'session_fork', node: NODE }, registry: SNAPSHOT }),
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
add('cp_to_node.job.prompt', { canonical: jobFrame({ kind: 'prompt', text: 'Your result was sent back.', turn: 2 }) }, {
  'turn-string': jobFrame({ kind: 'prompt', text: 'x', turn: '2' }),
});
add('cp_to_node.job.close', { canonical: jobFrame({ kind: 'close', reason: 'accepted' }) }, {
  'reason-whim': jobFrame({ kind: 'close', reason: 'whim' }),
});
add('cp_to_node.coord_reply', {
  ok: { t: 'coord_reply', call: HC, reply: { ok: true, code: null, text: 'spawned alpha', data: { session: CHILD } } },
  refused: { t: 'coord_reply', call: HC, reply: { ok: false, code: 'limit', text: 'fanout cap 4 reached', data: null } },
}, {
  'ok-missing-text': { t: 'coord_reply', call: HC, reply: { ok: true, code: null, data: {} } },
});
add('cp_to_node.job.cancel', { canonical: jobFrame({ kind: 'cancel' }) }, {
  'missing-session': without(jobFrame({ kind: 'cancel' }), 'session'),
  'eid-not-event-id': set(jobFrame({ kind: 'cancel' }), { eid: 'prompt' }),
});

// API bodies.
const summary = { session: SESSION, title: 'create hello.txt containing hi', state: 'awaiting_approval', node: NODE, harness: 'claude-code', model: 'deepseek-flash', created_at: TS, updated_at: TS, last_seq: 6, pending_approvals: 1, effort: 'low', registry_version: 4, spend_nanousd: 32466222 };
const nodeSummary = { node: NODE, name: 'laptop', online: true, last_seen: TS, capabilities: CAPS };
const events = [cpEnv(1, 'epoch/16', 'epoch', P.epoch), cpEnv(2, 'prompt', 'prompt', P.prompt, { kind: 'user', device: DEVICE }), ev('teleport', {})];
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
add('api.session_list', { one: [summary], 'in-tree': [set(summary, { state: 'idle', tree: { root: SESSION, parent: null, name: 'root', depth: 0, origin: 'human' } })] }, {
  'tree-bad-name': [set(summary, { tree: { root: SESSION, parent: null, name: 'Root', depth: 0, origin: 'human' } })],
  'state-unknown': [set(summary, { state: 'paused' })],
  'missing-last-seq': [without(summary, 'last_seq')],
});
add('api.create_session_request', {
  canonical: { client_request_id: 'cr_1', prompt: P.prompt.text, node: NODE, harness: 'claude-code', model: 'deepseek-flash', repo: REPO, effort: 'high' },
  'm1-body-effort-null': { client_request_id: 'cr_1', prompt: P.prompt.text, node: NODE, harness: 'claude-code', model: 'deepseek-flash', repo: REPO },
  'm3-limits-floor': { client_request_id: 'cr_1', prompt: 'x', node: NODE, harness: 'claude-code', model: 'deepseek-flash', repo: REPO, effort: null, limits: LIMITS, approval_floor: 'none' },
}, {
  'floor-lax': { client_request_id: 'cr_1', prompt: 'x', node: NODE, harness: 'claude-code', model: 'm', repo: REPO, approval_floor: 'lax' },
  'limits-missing-budget': { client_request_id: 'cr_1', prompt: 'x', node: NODE, harness: 'claude-code', model: 'm', repo: REPO, limits: without(LIMITS, 'budget') },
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
  'bad-limits': { error: 'bad_limits', message: 'max_agents above 32' },
  'floor-unenforceable': { error: 'floor_unenforceable' },
  busy: { error: 'busy' },
}, {
  'bad-limits-without-message': { error: 'bad_limits' },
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
  profile: { kind: 'profile', name: 'coder-codex', role: 'You implement one board task.', harness: 'codex', model: 'deepseek-flash', effort: null, skills: null, tool_rules: [DENY], budget: null },
  'a2a-endpoint': { kind: 'a2a_endpoint', name: 'reverser', profile: 'reverser', node: NODE, description: 'Reverses words.', skills: [{ id: 'reverse', name: 'Reverse', description: 'Reverse a word.' }], limits: null, approval_floor: null, allow_tools: [], max_live_trees: null },
  'a2a-agent': { kind: 'a2a_agent', name: 'echo', card_url: 'http://127.0.0.1:8812/.well-known/agent-card.json', auth: 'bearer_secret' },
}, {
  'profile-allow-rule': { kind: 'profile', name: 'loose', role: 'x', harness: 'pi', model: null, effort: null, skills: null, tool_rules: [set(DENY, { verdict: 'allow' })], budget: null },
  'endpoint-nine-trees': { kind: 'a2a_endpoint', name: 'reverser', profile: 'reverser', node: NODE, description: 'x', limits: null, approval_floor: null, max_live_trees: 9 },
  'agent-ftp-card': { kind: 'a2a_agent', name: 'echo', card_url: 'ftp://x/card', auth: 'none' },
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

// ---------- M4 (docs/M4-PLAN.md §1) ----------

const HEX = (c) => c.repeat(64);
const TIP = { seq: 12, epoch: 34, sha: HEX('d') };
const ENDPOINT = { cp: 'cf', index: 2, url: 'https://alethio-dev.uliarp15.workers.dev' };
const LINK = { from: 'local', to: 'cf', url: ENDPOINT.url, checked_at: TS };
const MEMBER = { ...ENDPOINT, sync: true };
const CMD = { method: 'appendCp', args: { key: 'k1', events: [] }, key: 'k1' };
const SECRET_CMD = { method: 'mintA2aToken', key: 'k2', args_sha256: HEX('e'), resend: false };
const ROW = { id: 1, big: { $int: '9223372036854775807' }, r: { $real: '0.1' }, blob: { $hex: '' }, text: 'hé \u{1F600}' };
const ENTRY = { seq: 13, epoch: 34, ts: TS, kind: 'changes', cmds: [CMD, SECRET_CMD], changes: [{ op: 'put', t: 'events', row: ROW }, { op: 'del', t: 'agents', key: { session: SESSION } }], sha: HEX('f') };
const EPOCH_BODY = { epoch: 34, primary: 'cf', mode: 'handoff', previous: 17, forced_from: null };
const REMOTE = { provider: 'remote', repo: 'demo', base: 'refs/heads/main' };
const WS_INFO = [{ provider: 'git-worktree', ready: true, detail: null }, { provider: 'container', ready: false, detail: 'image node:22.23.3-bookworm not present' }];
const PLACEMENT = { node: NODE, previous: null, reason: 'capability', need: { harness: 'codex', model: 'deepseek-flash', provider: 'repo' }, candidates: [{ node: NODE, name: 'n1', eligible: true, why: null }, { node: OTHER_NODE, name: 'n2', eligible: false, why: 'harness_missing' }] };
const WORK_ITEM = { id: `wi_${U('W')}`, source: 'gh', event: 'issue_comment', repo: 'acme/widgets', number: 7, title: 'Widgets fail', url: 'https://github.com/acme/widgets/issues/7#issuecomment-1', author: 'octo-dev', body: 'please fix the flaky test', delivery: '72d3162e-cc78-11e3-81ab-4c9367dc0958', created_at: TS, state: 'open' };
const GH_SOURCE = { kind: 'github_source', name: 'gh', repo: 'acme/widgets', events: ['issue_comment', 'pull_request_review_comment'], trigger: '/alethio', allow_authors: ['octo-dev'] };
const STATUS = {
  self: { ...ENDPOINT, role: 'replica' }, primary: { cp: 'local', index: 1, url: 'http://127.0.0.1:8820' }, epoch: 17,
  deployments: [{ cp: MEMBER, role: 'replica', lag_entries: 0, lagging_objects: 0, last_contact_at: TS, last_error: null }],
  links: [LINK], objects: 9, handoff: null, force: { allowed: false, silent_ms: 1200, lag_entries: 0, not_resendable: 0 }, claims_paused: null,
};
const NODE_VIEW = { ...nodeSummary, capabilities: { ...CAPS, workspaces: WS_INFO }, cp: 'local', live_sessions: 1, max_live_sessions: 4, agents: [{ session: SESSION, name: 'root', root: SESSION, state: 'running' }] };
const CREATE = { client_request_id: 'cr_4', prompt: 'x', harness: 'codex', model: 'deepseek-flash', effort: 'low' };

add('event.placement', { capability: cpEnv(3, 'placement/1', 'placement', PLACEMENT), moved: cpEnv(9, 'placement/2', 'placement', set(PLACEMENT, { previous: OTHER_NODE, reason: 'moved_offline' })) }, {
  'reason-teleport': cpEnv(3, 'placement/1', 'placement', set(PLACEMENT, { reason: 'teleport' })),
  'why-unknown': cpEnv(3, 'placement/1', 'placement', set(PLACEMENT, { candidates: [{ node: NODE, name: 'n1', eligible: false, why: 'tired' }] })),
});
fixtures['event.epoch'].valid['m4-handoff'] = cpEnv(20, 'epoch/34', 'epoch', { epoch: 34, primary: 'cf', mode: 'handoff', previous: 17 });
fixtures['event.epoch'].invalid['mode-teleport'] = cpEnv(20, 'epoch/34', 'epoch', { epoch: 34, primary: 'cf', mode: 'teleport' });
fixtures['event.workspace'].valid['dolt'] = ev('workspace', set(P.workspace, { repo: { provider: 'dolt', node: NODE, db: 'notes' }, commit: 't5hojom25qsj5sraacjg1d91qct00dfd', parent: 'u5hojom25qsj5sraacjg1d91qct00dfd', vcs: 'dolt' }));
fixtures['event.workspace'].valid['pushed'] = ev('workspace', set(P.workspace, { repo: REMOTE, pushed: { repo: 'demo', ref: `refs/heads/alethio/${U('A')}`, commit: SHA } }));
fixtures['event.workspace'].invalid['dolt-with-git-sha'] = ev('workspace', set(P.workspace, { vcs: 'dolt' }));
fixtures['event.workspace'].invalid['pushed-ref-main'] = ev('workspace', set(P.workspace, { pushed: { repo: 'demo', ref: 'main', commit: SHA } }));
fixtures['node_to_cp.events'].invalid['node-sends-placement@forbidden'] = batch([nodeEvent(1, 'placement', PLACEMENT)]);
fixtures['node_to_cp.hello'].valid['m4-workspaces'] = set(fixtures['node_to_cp.hello'].valid.canonical, { capabilities: { ...CAPS, workspaces: WS_INFO, features: ['agents', 'endpoints', 'leases'] } });
fixtures['node_to_cp.hello'].invalid['workspace-provider-git'] = set(fixtures['node_to_cp.hello'].valid.canonical, { capabilities: { ...CAPS, workspaces: [{ provider: 'git', ready: true, detail: null }] } });
fixtures['node_to_cp.coord'].valid['m4-fork'] = { t: 'coord', call: HC, session: SESSION, tool: 'agents__spawn', args: { name: 'alpha', node: 'n2' }, fork: { repo: 'demo', base: SHA } };
fixtures['node_to_cp.coord'].invalid['fork-base-ref'] = { t: 'coord', call: HC, session: SESSION, tool: 'agents__spawn', args: {}, fork: { repo: 'demo', base: 'refs/heads/main' } };
add('node_to_cp.budget_lease', { canonical: { t: 'budget_lease', root: SESSION, want: { tokens: 1000000, nanousd: 25000000 }, held: { tokens: 0, nanousd: 0 }, spent: { tokens: 0, nanousd: 0 } } }, {
  'negative-want': { t: 'budget_lease', root: SESSION, want: { tokens: -1, nanousd: 0 }, held: { tokens: 0, nanousd: 0 }, spent: { tokens: 0, nanousd: 0 } },
});
fixtures['cp_to_node.welcome'].valid['m4-endpoints'] = { t: 'welcome', protocol: 1, node: NODE, server_time: TS, cp: 'local', endpoints: [{ cp: 'local', index: 1, url: 'http://127.0.0.1:8820' }, ENDPOINT] };
fixtures['cp_to_node.welcome'].invalid['endpoint-index-16'] = { t: 'welcome', protocol: 1, node: NODE, server_time: TS, cp: 'local', endpoints: [set(ENDPOINT, { index: 16 })] };
add('cp_to_node.moved', { handoff: { t: 'moved', to: 'cf', reason: 'handoff' }, replica: { t: 'moved', to: 'local', reason: 'replica' } }, {
  'without-to': { t: 'moved', reason: 'force' },
  'reason-other': { t: 'moved', to: 'cf', reason: 'bored' },
});
add('cp_to_node.budget_grant', { canonical: { t: 'budget_grant', root: SESSION, lease: { grant: { tokens: 500000, nanousd: 12500000 }, total_granted: { tokens: 500000, nanousd: 12500000 }, lease_id: 'ls_1' } } }, {
  'missing-lease-id': { t: 'budget_grant', root: SESSION, lease: { grant: { tokens: 1, nanousd: 1 }, total_granted: { tokens: 1, nanousd: 1 } } },
});
add('cp_to_node.job.mirror_push', { canonical: { t: 'job', session: SESSION, seq: 3, eid: CP_EID('mirror/1'), body: { kind: 'mirror_push', repo: 'demo', url: 'https://github.com/acme/widgets.git', ref: 'refs/heads/main', commit: SHA } } }, {
  'ref-not-branch': { t: 'job', session: SESSION, seq: 3, eid: CP_EID('mirror/1'), body: { kind: 'mirror_push', repo: 'demo', url: 'https://github.com/acme/widgets.git', ref: 'main', commit: SHA } },
});
Object.assign(fixtures['api.create_session_request'].valid, {
  'm4-placed-by-capability': { ...CREATE, node: null, repo: REMOTE, nodes: 'any', on_offline: 'move', move_after_ms: 15000 },
  'm4-allow-list': { ...CREATE, node: OTHER_NODE, repo: REMOTE, nodes: [NODE, OTHER_NODE], on_offline: 'wait', move_after_ms: null },
  'm4-container': { ...CREATE, node: NODE, repo: { provider: 'container', node: NODE, name: 'scratch' } },
  'm4-dolt': { ...CREATE, node: NODE, repo: { provider: 'dolt', node: NODE, db: 'notes' } },
  'm4-remote-at-commit': { ...CREATE, node: null, repo: { provider: 'remote', repo: 'demo', base: SHA } },
});
Object.assign(fixtures['api.create_session_request'].invalid, {
  'move-after-5000': { ...CREATE, node: null, repo: REMOTE, on_offline: 'move', move_after_ms: 5000 },
  'remote-with-node': { ...CREATE, node: null, repo: { ...REMOTE, node: NODE } },
  'dolt-db-bad': { ...CREATE, node: NODE, repo: { provider: 'dolt', node: NODE, db: 'Bad' } },
  'remote-base-main': { ...CREATE, node: null, repo: { ...REMOTE, base: 'main' } },
  'nodes-all': { ...CREATE, node: null, repo: REMOTE, nodes: 'all' },
});
Object.assign(fixtures['api.api_error'].valid, {
  'read-only': { error: 'read_only', primary: ENDPOINT },
  'read-only-unknown-primary': { error: 'read_only', primary: null },
  draining: { error: 'draining', retry_after_ms: 200 },
  'unknown-outcome': { error: 'unknown_outcome' },
  'index-taken': { error: 'index_taken' },
  'not-allowed': { error: 'not_allowed', message: 'this workspace is not on a shared remote' },
  'wrong-set': { error: 'wrong_set', set: SET },
  'wrong-set-unattached': { error: 'wrong_set', set: null },
  'in-another-set': { error: 'in_another_set', set: SET },
});
fixtures['api.api_error'].invalid['draining-without-retry'] = { error: 'draining' };
fixtures['api.api_error'].invalid['in-another-set-null'] = { error: 'in_another_set', set: null };
fixtures['api.registry_item'].valid['github-source'] = GH_SOURCE;
Object.assign(fixtures['api.registry_item'].invalid, {
  'github-trigger-empty': set(GH_SOURCE, { trigger: '' }),
  'github-repo-no-owner': set(GH_SOURCE, { repo: 'widgets' }),
  'github-events-repeated': set(GH_SOURCE, { events: ['issue_comment', 'issue_comment'] }),
});
add('api.node_view_list', { two: [NODE_VIEW, set(NODE_VIEW, { node: OTHER_NODE, name: 'n2', online: false, cp: null, agents: [], capabilities: CAPS })] }, {
  'agent-state-paused': [set(NODE_VIEW, { agents: [{ session: SESSION, name: 'root', root: SESSION, state: 'paused' }] })],
  'cp-uppercase': [set(NODE_VIEW, { cp: 'Local' })],
});
add('api.me_links_request', { canonical: { cp: 'cf' } }, { 'cp-uppercase': { cp: 'Cf' } });
add('api.me_links_response', { canonical: { link: `${ENDPOINT.url}/#login=eyJ2IjoxfQ.sig`, expires_at: TS } }, { 'missing-expiry': { link: 'x' } });
add('api.login_request', { canonical: { ticket: 'eyJ2IjoxfQ.sig' } }, { 'ticket-number': { ticket: 5 } });
add('api.repo_put_request', { trunk: { trunk: 'main' }, 'mirror-set': { mirror: { url: 'https://github.com/acme/widgets.git' } }, 'mirror-cleared': { mirror: null }, empty: {} }, {
  'mirror-without-url': { mirror: {} },
});
add('api.repo_put_response', { canonical: { repo: 'demo', trunk: 'main', refs: [{ name: 'refs/heads/main', tip: SHA }, { name: `refs/heads/alethio/${U('A')}/snap/hc_1`, tip: SHA2 }] } }, {
  'ref-dotdot': { repo: 'demo', trunk: 'main', refs: [{ name: 'refs/heads/a..b', tip: SHA }] },
  'ref-bare-main': { repo: 'demo', trunk: 'main', refs: [{ name: 'main', tip: SHA }] },
  'sha-uppercase': { repo: 'demo', trunk: 'main', refs: [{ name: 'refs/heads/main', tip: 'A'.repeat(40) }] },
  'ref-lock': { repo: 'demo', trunk: 'main', refs: [{ name: 'refs/heads/x.lock', tip: SHA }] },
});
add('api.work_item', { canonical: WORK_ITEM, dismissed: set(WORK_ITEM, { state: 'dismissed', event: 'pull_request_review_comment' }) }, {
  'state-closed': set(WORK_ITEM, { state: 'closed' }),
  'id-without-prefix': set(WORK_ITEM, { id: U('W') }),
});
add('api.webhook_outcome', { accepted: { accepted: true, work_item: WORK_ITEM.id }, duplicate: { accepted: false, ignored: 'duplicate' } }, {
  'ignored-other': { accepted: false, ignored: 'weather' },
  'accepted-without-item': { accepted: true },
});
add('api.repl_entry', {
  changes: ENTRY,
  epoch: { seq: 1, epoch: 34, ts: TS, kind: 'epoch', cmds: [], changes: [{ op: 'put', t: 'epochs', row: { epoch: 34, body: JSON.stringify(EPOCH_BODY) } }], sha: HEX('a') },
  'tbl-fallback': set(ENTRY, { changes: [{ op: 'tbl', t: 'settings', rows: [{ key: 'trunk', value: 'main' }] }] }),
}, {
  'kind-snapshot': set(ENTRY, { kind: 'snapshot' }),
  'put-without-row': set(ENTRY, { changes: [{ op: 'put', t: 'events' }] }),
  'hex-zz': set(ENTRY, { changes: [{ op: 'put', t: 'events', row: { b: { $hex: 'zz' } } }] }),
  'hex-uppercase': set(ENTRY, { changes: [{ op: 'put', t: 'events', row: { b: { $hex: 'FF' } } }] }),
  'bare-float': set(ENTRY, { changes: [{ op: 'put', t: 'events', row: { r: 0.5 } }] }),
  'bare-unsafe-integer': raw(JSON.stringify(set(ENTRY, { changes: [{ op: 'put', t: 'events', row: { n: 'UNSAFE' } }] })).replace('"UNSAFE"', '9007199254740992')),
  'int-exponent': set(ENTRY, { changes: [{ op: 'put', t: 'events', row: { n: { $int: '1e3' } } }] }),
  'int-safe-range': set(ENTRY, { changes: [{ op: 'put', t: 'events', row: { n: { $int: '42' } } }] }),
  'not-resendable-with-args': set(ENTRY, { cmds: [{ ...SECRET_CMD, args: { token: 'sentinel' } }] }),
  'resend-true': set(ENTRY, { cmds: [{ ...SECRET_CMD, resend: true }] }),
  'seq-zero': set(ENTRY, { seq: 0 }),
  'table-uppercase': set(ENTRY, { changes: [{ op: 'put', t: 'Events', row: {} }] }),
});
add('api.epoch_entry_body', {
  handoff: EPOCH_BODY,
  force: { epoch: 50, primary: 'cf', mode: 'force', previous: 34, forced_from: { cp: 'local', seq: 120, sha: HEX('c') } },
  initial: { epoch: 17, primary: 'local', mode: 'initial', previous: null, forced_from: null },
}, { 'mode-missing': without(EPOCH_BODY, 'mode') });
const shipBatch = (n) => ({ set: SET, from: 'local', schema: 4, epoch: 17, prev: TIP, entries: Array.from({ length: n }, (_, i) => set(ENTRY, { seq: 13 + i, changes: [] })) });
add('api.ship_batch', { one: shipBatch(1), 'at-cap-256': shipBatch(256) }, {
  'over-cap-257': shipBatch(257),
  'prev-sha-short': set(shipBatch(1), { prev: set(TIP, { sha: 'd' }) }),
  'set-missing': without(shipBatch(1), 'set'),
  'set-not-ulid': set(shipBatch(1), { set: 'set_local' }),
});
add('api.ship_reply', {
  ok: { ok: true, tip: TIP },
  'stale-epoch': { ok: false, reason: 'stale_epoch', epoch: 50, primary: 'cf' },
  mismatch: { ok: false, reason: 'mismatch', tip: TIP },
  'need-snapshot': { ok: false, reason: 'need_snapshot' },
  'schema-mismatch': { ok: false, reason: 'schema_mismatch', schema: 5 },
}, { 'ok-string': { ok: 'true', tip: TIP }, 'reason-unknown': { ok: false, reason: 'tired' } });
add('api.pull_request', { canonical: { set: SET, from: 'local', schema: 4, seen: 34, after: TIP, max_bytes: 4194304 } }, {
  'max-bytes-over': { set: SET, from: 'local', schema: 4, seen: 34, after: TIP, max_bytes: 4194305 },
  'set-missing': { from: 'local', schema: 4, seen: 34, after: TIP, max_bytes: 4194304 },
});
add('api.pull_reply', {
  ok: { ok: true, role: { role: 'primary', epoch: 34, primary: 'cf', tip: TIP }, entries: [ENTRY], tip: TIP, handoff_to: null },
  handoff: { ok: true, role: { role: 'draining', epoch: 34, primary: 'cf', tip: TIP }, entries: [], tip: TIP, handoff_to: 'local' },
  'need-snapshot': { ok: false, reason: 'need_snapshot', tip: null, schema: null },
}, { 'role-boss': { ok: true, role: { role: 'boss', epoch: 34, primary: 'cf', tip: TIP }, entries: [], tip: TIP, handoff_to: null } });
const CURSOR = { table: 'agents', after: [SESSION, 3] };
add('api.snapshot_request', { first: { set: SET, from: 'cf', schema: 4, cursor: null }, next: { set: SET, from: 'cf', schema: 4, cursor: CURSOR } }, {
  'cursor-after-rowid': { set: SET, from: 'cf', schema: 4, cursor: { table: 'agents', after_rowid: 5 } },
  'set-missing': { from: 'cf', schema: 4, cursor: null },
});
add('api.snapshot_page', { canonical: { as_of: TIP, schema: 4, table: 'events', rows: [ROW], next: CURSOR }, last: { as_of: TIP, schema: 4, table: 'events', rows: [], next: null } }, {
  'row-float': { as_of: TIP, schema: 4, table: 'events', rows: [{ r: 1.5 }], next: null },
});
add('api.digest_reply', { canonical: { tip: TIP, tables: [{ table: 'events', rows: 10, sha: HEX('9') }] } }, { 'sha-short': { tip: TIP, tables: [{ table: 'events', rows: 10, sha: 'abc' }] } });
add('api.hello_request', { canonical: { probe: [{ cp: 'local', url: 'http://127.0.0.1:8820' }] }, empty: { probe: [] } }, { 'probe-cp-uppercase': { probe: [{ cp: 'Cf', url: ENDPOINT.url }] } });
const HELLO = { cp: 'cf', index: 2, url: ENDPOINT.url, schema: { UserDO: 9, SessionDO: 7, RepoDO: 1 }, bundle_sha256: HEX('b'), reached: [], set: null };
add('api.hello_reply', { canonical: HELLO, 'in-a-set': set(HELLO, { set: SET }) }, {
  'cp-uppercase': set(HELLO, { cp: 'Cf' }),
  'index-0': set(HELLO, { index: 0 }),
  'index-16': set(HELLO, { index: 16 }),
  'schema-class-unknown': set(HELLO, { schema: { NodeDO: 1 } }),
});
add('api.assume_request', { canonical: { set: SET, from: 'local', tip: TIP, mode: 'handoff' } }, { 'mode-force': { set: SET, from: 'local', tip: TIP, mode: 'force' }, 'set-missing': { from: 'local', tip: TIP, mode: 'handoff' } });
add('api.release_request', { canonical: { set: SET, from: 'cf', tip: TIP } }, { 'missing-tip': { set: SET, from: 'cf' }, 'set-missing': { from: 'cf', tip: TIP } });
add('api.handoff_reply', { ok: { ok: true, epoch: 34 }, 'tip-moved': { ok: false, reason: 'tip_moved', tip: TIP } }, { 'fail-without-tip': { ok: false, reason: 'not_draining' } });
add('api.resend_request', { canonical: { set: SET, from: 'local', entry: { seq: 14, epoch: 33 }, cmd: CMD } }, {
  'cmd-without-key': { set: SET, from: 'local', entry: { seq: 14, epoch: 33 }, cmd: without(CMD, 'key') },
  'set-missing': { from: 'local', entry: { seq: 14, epoch: 33 }, cmd: CMD },
});
add('api.resend_reply', { applied: { ok: true, outcome: 'applied' }, 'not-resendable': { ok: false, reason: 'not_resendable', detail: 'mintA2aToken' } }, { 'outcome-maybe': { ok: true, outcome: 'maybe' } });
add('api.cp_link', { canonical: LINK }, { 'without-url': without(LINK, 'url'), 'checked-at-number': set(LINK, { checked_at: 5 }) });
add('api.replication_status', { canonical: STATUS, handoff: set(STATUS, { self: { cp: 'local', index: 1, url: 'http://127.0.0.1:8820', role: 'mixed' }, handoff: { to: 'cf', phase: 'drain', started_at: TS, remaining: 3 } }) }, {
  'self-role-boss': set(STATUS, { self: { ...ENDPOINT, role: 'boss' } }),
  'force-missing': without(STATUS, 'force'),
});
add('api.object_repl_states', { canonical: [{ name: SESSION, class: 'SessionDO', role: 'replica', epoch: 34, tip: TIP, peers: [{ cp: 'local', acked: TIP, last_ok_at: TS, last_error: null }] }, { name: 'repo:default:demo', class: 'RepoDO', role: 'primary', epoch: 34, tip: TIP, peers: [{ cp: 'cf', acked: null, last_ok_at: null, last_error: 'import: 200 not_replica' }] }] }, {
  'class-node': [{ name: SESSION, class: 'NodeDO', role: 'replica', epoch: 34, tip: TIP, peers: [] }],
  'name-without-kind': [{ name: U('A'), class: 'SessionDO', role: 'replica', epoch: 34, tip: TIP, peers: [] }],
});
add('api.replicate_request', { canonical: { url: ENDPOINT.url, sync: null, client_request_id: 'rp_1' } }, { 'sync-string': { url: ENDPOINT.url, sync: 'yes', client_request_id: 'rp_1' } });
add('api.replicate_response', { canonical: { deployment: MEMBER, links: [LINK], objects: 9 } }, { 'missing-objects': { deployment: MEMBER, links: [LINK] } });
add('api.handoff_request', { canonical: { to: 'cf', client_request_id: 'ho_1' } }, { 'to-uppercase': { to: 'CF', client_request_id: 'ho_1' } });
add('api.force_request', { canonical: { client_request_id: 'fo_1', acknowledge_lag: 3 } }, { 'without-acknowledge-lag': { client_request_id: 'fo_1' } });
add('api.sync_request', { canonical: { cp: 'cf' } }, { 'missing-cp': {} });

// The JCS fixture log (§1.3): a non-BMP key, $int 2^63 - 1, $real 0.1, an empty BLOB and a tbl change.
// Its shas are computed here with the TypeScript JCS; protocol-check.sh recomputes them in Rust.
const { entryHashInput, GENESIS_SHA } = await import('../packages/protocol/ts/src/jcs.ts');
const { createHash } = await import('node:crypto');
const LOG = [
  { seq: 1, epoch: 18, ts: TS, kind: 'epoch', cmds: [], changes: [{ op: 'put', t: 'epochs', row: { epoch: 18, body: JSON.stringify({ epoch: 18, primary: 'cf', mode: 'initial', previous: null, forced_from: null }) } }] },
  { seq: 2, epoch: 18, ts: TS, kind: 'changes', cmds: [CMD, SECRET_CMD], changes: [{ op: 'put', t: 'events', row: { ...ROW, '\u{1F600}': 'non-BMP key', '\u{FF61}': 'BMP key above the surrogates', esc: 'q"\\\n\u0001' } }, { op: 'del', t: 'agents', key: { session: SESSION } }] },
  { seq: 3, epoch: 18, ts: TS, kind: 'changes', cmds: [], changes: [{ op: 'tbl', t: 'settings', rows: [{ key: 'trunk', value: 'main' }, { key: 'mirror', value: null }] }] },
];
let prev = GENESIS_SHA;
for (const e of LOG) {
  e.sha = createHash('sha256').update(entryHashInput(prev, e)).digest('hex');
  prev = e.sha;
}
mkdirSync(join(root, 'replication'), { recursive: true });
writeFileSync(join(root, 'replication', 'log.json'), `${JSON.stringify(LOG, null, 2)}\n`);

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
