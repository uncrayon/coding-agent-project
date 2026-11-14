// Writes the M5.2 fixtures (docs/M5.2-PLAN.md §1, U1) into packages/protocol/fixtures, and
// nothing else: the M1 to M5.1 corpus stays as committed. Rerunning rewrites the same files.
//
//   node scripts/protocol-fixtures-m52.mjs
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..', 'packages', 'protocol', 'fixtures');
const read = (path) => JSON.parse(readFileSync(join(root, path), 'utf8'));
const CALL = '01JC2G7Q8M3X9K4T5V6W7Y8Z9K';
const UNTIL = '2026-11-10T09:30:00Z';
const OPENAI = { kind: 'login', provider: 'openai' };
const MODELS = ['gpt-5.5', 'gpt-5.5-mini'];
const offer = (state, models) => ({ provider: 'openai', state, models });

const withLogins = (harness, logins) => ({ ...harness, logins });
const helloBase = read('valid/node_to_cp.hello/canonical.json');
const baseHarness = helloBase.capabilities.harnesses[0];
const harnessOn = (id, logins) => withLogins({ ...baseHarness, id }, logins);
const hello = (harnesses) => ({ ...helloBase, capabilities: { ...helloBase.capabilities, harnesses } });
const capabilities = (harnesses) => ({ t: 'capabilities', capabilities: { ...helloBase.capabilities, harnesses } });

const createBase = read('valid/api.create_session_request/canonical.json');
const summary = read('valid/api.session_list/one.json')[0];
const startSession = read('valid/cp_to_node.job.start_session/canonical.json');
const placement = read('valid/event.placement/capability.json');
const status = read('valid/event.status/failed-with-detail.json');
const modelCall = read('valid/event.model_call/rejected-unpriced.json');
const nodeSummary = read('valid/api.node_list/one.json')[0];

const eventStatus = (login) => ({ ...status, payload: { state: 'failed', detail: 'login', login } });
const eventModelCall = (patch) => ({ ...modelCall, payload: { ...modelCall.payload, ...patch } });
const view = (patch) => ({ provider: 'openai', state: 'signed_out', sign_in: { t: 'idle' }, used_by: ['codex', 'pi', 'dsh'], unsandboxed_live: 0, sign_out_offered: false, ...patch });
const without = (v, key) => Object.fromEntries(Object.entries(v).filter(([k]) => k !== key));

/** variant → { valid: {name: value}, invalid: {name[@code]: value} } */
export const M52 = {
  'api.model_source': {
    valid: {
      gateway: { kind: 'gateway' },
      'login-openai': { kind: 'login', provider: 'openai' },
    },
    invalid: {
      'login-without-provider': { kind: 'login' },
      'login-provider-google': { kind: 'login', provider: 'google' },
      'bare-string': 'gateway',
      'kind-capitalized': { kind: 'Gateway' },
      'json-null': null,
    },
  },
  'api.create_session_request': {
    valid: {
      'm52-source-gateway': { ...createBase, client_request_id: 'cr_m52_gateway', source: { kind: 'gateway' } },
      'm52-source-login-openai': { ...createBase, client_request_id: 'cr_m52_login', harness: 'codex', model: 'gpt-5.5', source: OPENAI },
      'm52-source-null': { ...createBase, client_request_id: 'cr_m52_null', source: null },
    },
    invalid: {
      'm52-source-login-without-provider': { ...createBase, source: { kind: 'login' } },
      'm52-source-bare-string': { ...createBase, source: 'gateway' },
    },
  },
  'api.session_list': {
    valid: { 'm52-login-source': [{ ...summary, harness: 'codex', model: 'gpt-5.5', source: OPENAI }] },
    invalid: { 'm52-source-unknown-kind': [{ ...summary, source: { kind: 'plan' } }] },
  },
  'cp_to_node.job.start_session': {
    valid: { 'm52-login-source': { ...startSession, body: { ...startSession.body, harness: 'codex', model: 'gpt-5.5', source: OPENAI } } },
    invalid: { 'm52-source-login-without-provider': { ...startSession, body: { ...startSession.body, source: { kind: 'login' } } } },
  },
  'event.placement': {
    valid: { 'm52-login-source': { ...placement, payload: { ...placement.payload, need: { ...placement.payload.need, harness: 'codex', model: 'gpt-5.5', source: OPENAI } } } },
    invalid: {
      'm52-need-source-null': { ...placement, payload: { ...placement.payload, need: { ...placement.payload.need, source: null } } },
      'm52-need-source-unknown-provider': { ...placement, payload: { ...placement.payload, need: { ...placement.payload.need, source: { kind: 'login', provider: 'google' } } } },
    },
  },
  'event.status': {
    valid: {
      'm52-login-expired': eventStatus({ kind: 'expired' }),
      'm52-login-signed-out': eventStatus({ kind: 'signed_out' }),
      'm52-login-off': eventStatus({ kind: 'off' }),
      'm52-login-sandbox-failed': eventStatus({ kind: 'sandbox_failed' }),
      'm52-login-not-eligible': eventStatus({ kind: 'not_eligible' }),
      'm52-login-unavailable': eventStatus({ kind: 'unavailable' }),
      'm52-login-rate-limited': eventStatus({ kind: 'rate_limited' }),
      'm52-login-rate-limited-until': eventStatus({ kind: 'rate_limited', until: UNTIL }),
      'm52-login-call-cap-turn': eventStatus({ kind: 'call_cap', scope: 'turn' }),
      'm52-login-call-cap-hour-until': eventStatus({ kind: 'call_cap', scope: 'hour', until: UNTIL }),
      'm52-login-unsupported-request': eventStatus({ kind: 'unsupported_request', param: 'max_output_tokens' }),
    },
    invalid: {
      'm52-login-unsupported-request-without-param': eventStatus({ kind: 'unsupported_request' }),
      'm52-login-call-cap-without-scope': eventStatus({ kind: 'call_cap', until: UNTIL }),
      'm52-login-call-cap-scope-day': eventStatus({ kind: 'call_cap', scope: 'day' }),
      'm52-login-unknown-kind': eventStatus({ kind: 'banned' }),
      'm52-login-rate-limited-until-not-a-timestamp': eventStatus({ kind: 'rate_limited', until: 'soon' }),
    },
  },
  'event.model_call': {
    valid: {
      'm52-upstream-request-id': eventModelCall({ provider: 'openai', wire: 'openai_responses', status: 503, outcome: 'upstream_error', error: 'chatgpt_unavailable', upstream_request_id: 'req_5b1c0d9e' }),
      'm52-no-upstream-request-id': eventModelCall({ provider: 'openai', wire: 'openai_responses', status: 503, outcome: 'gateway_error', error: 'chatgpt_unavailable' }),
      'm52-upstream-request-id-null': eventModelCall({ upstream_request_id: null }),
    },
    invalid: { 'm52-upstream-request-id-number': eventModelCall({ upstream_request_id: 7 }) },
  },
  'node_to_cp.hello': {
    valid: {
      'm52-logins': hello([
        harnessOn('codex', [offer('signed_in', MODELS)]),
        harnessOn('pi', [offer('signed_in', MODELS)]),
        harnessOn('dsh', [offer('unavailable', [])]),
        baseHarness,
      ]),
      'm52-logins-every-state': hello([
        harnessOn('codex', [offer('signed_out', [])]),
        harnessOn('pi', [offer('expired', [])]),
        harnessOn('dsh', [offer('not_eligible', [])]),
        harnessOn('claude-code', []),
      ]),
      'm52-logins-no-sandbox': hello([harnessOn('codex', [offer('no_sandbox', [])]), harnessOn('pi', [offer('sandbox_failed', [])])]),
      'm52-harness-login-auth': hello([{ ...baseHarness, auth: 'harness_login' }]),
    },
    invalid: {
      'm52-login-offer-on-claude-code': hello([harnessOn('claude-code', [offer('signed_in', MODELS)])]),
      'm52-login-signed-in-without-models': hello([harnessOn('codex', [offer('signed_in', [])])]),
      'm52-login-signed-out-with-models': hello([harnessOn('codex', [offer('signed_out', MODELS)])]),
      'm52-login-unavailable-with-models': hello([harnessOn('codex', [offer('unavailable', MODELS)])]),
      'm52-login-provider-twice': hello([harnessOn('codex', [offer('signed_in', MODELS), offer('signed_in', MODELS)])]),
      'm52-login-provider-unknown': hello([harnessOn('codex', [{ provider: 'google', state: 'signed_in', models: MODELS }])]),
      'm52-login-state-unknown': hello([harnessOn('codex', [offer('banned', [])])]),
      'm52-logins-not-an-array': hello([{ ...baseHarness, id: 'codex', logins: offer('signed_in', MODELS) }]),
    },
  },
  'node_to_cp.capabilities': {
    valid: { 'm52-logins': capabilities([harnessOn('codex', [offer('signed_in', MODELS)]), harnessOn('dsh', [offer('unavailable', [])])]) },
    invalid: { 'm52-login-offer-on-claude-code': capabilities([harnessOn('claude-code', [offer('signed_out', [])])]) },
  },
  'api.node_list': {
    valid: { 'm52-logins': [{ ...nodeSummary, capabilities: { ...nodeSummary.capabilities, harnesses: [harnessOn('codex', [offer('signed_in', MODELS)])] } }] },
    invalid: { 'm52-login-offer-on-claude-code': [{ ...nodeSummary, capabilities: { ...nodeSummary.capabilities, harnesses: [harnessOn('claude-code', [offer('signed_in', MODELS)])] } }] },
  },
  'cp_to_node.set_login': {
    valid: {
      'sign-out': { t: 'set_login', call: CALL, provider: 'openai', action: { kind: 'sign_out' } },
      check: { t: 'set_login', call: CALL, provider: 'openai', action: { kind: 'check' } },
    },
    invalid: {
      'without-call': { t: 'set_login', provider: 'openai', action: { kind: 'check' } },
      'call-not-a-ulid': { t: 'set_login', call: 'hc_01JC2G7Q8M3X9K4T5V6W7Y8Z9K', provider: 'openai', action: { kind: 'check' } },
      'action-unknown': { t: 'set_login', call: CALL, provider: 'openai', action: { kind: 'sign_in' } },
      'action-bare-string': { t: 'set_login', call: CALL, provider: 'openai', action: 'sign_out' },
      'provider-unknown': { t: 'set_login', call: CALL, provider: 'google', action: { kind: 'check' } },
    },
  },
  'cp_to_node.logins_off': {
    valid: {
      openai: { t: 'logins_off', providers: ['openai'] },
      empty: { t: 'logins_off', providers: [] },
    },
    invalid: {
      'provider-unknown': { t: 'logins_off', providers: ['openai', 'google'] },
      'providers-not-an-array': { t: 'logins_off', providers: 'openai' },
    },
  },
  'node_to_cp.set_login_result': {
    valid: {
      ok: { t: 'set_login_result', call: CALL, outcome: { kind: 'ok' } },
      'ok-revoke-failed-false': { t: 'set_login_result', call: CALL, outcome: { kind: 'ok', revoke_failed: false } },
      'ok-revoke-failed': { t: 'set_login_result', call: CALL, outcome: { kind: 'ok', revoke_failed: true } },
      'refused-locked': { t: 'set_login_result', call: CALL, outcome: { kind: 'refused', why: 'locked' } },
      'refused-busy': { t: 'set_login_result', call: CALL, outcome: { kind: 'refused', why: 'busy' } },
    },
    invalid: {
      'without-call': { t: 'set_login_result', outcome: { kind: 'ok' } },
      'refused-without-why': { t: 'set_login_result', call: CALL, outcome: { kind: 'refused' } },
      'refused-why-unknown': { t: 'set_login_result', call: CALL, outcome: { kind: 'refused', why: 'tired' } },
      'ok-revoke-failed-string': { t: 'set_login_result', call: CALL, outcome: { kind: 'ok', revoke_failed: 'yes' } },
      'outcome-unknown-kind': { t: 'set_login_result', call: CALL, outcome: { kind: 'later' } },
    },
  },
  'api.set_login_request': {
    valid: {
      'sign-out': { provider: 'openai', action: { kind: 'sign_out' } },
      check: { provider: 'openai', action: { kind: 'check' } },
    },
    invalid: {
      'action-unknown': { provider: 'openai', action: { kind: 'sign_in' } },
      'action-bare-string': { provider: 'openai', action: 'check' },
      'without-action': { provider: 'openai' },
      'provider-unknown': { provider: 'google', action: { kind: 'check' } },
    },
  },
  'api.api_error': {
    valid: {
      'm52-login-unavailable-already-signed-in': { error: 'login_unavailable', provider: 'openai', why: 'already_signed_in' },
      'm52-login-unavailable-locked': { error: 'login_unavailable', provider: 'openai', why: 'locked' },
      'm52-login-unavailable-forbidden-by-policy': { error: 'login_unavailable', provider: 'openai', why: 'forbidden_by_policy' },
      'm52-node-offline': { error: 'node_offline' },
      'm52-node-timeout': { error: 'node_timeout' },
    },
    invalid: {
      'm52-login-unavailable-without-why': { error: 'login_unavailable', provider: 'openai' },
      'm52-login-unavailable-without-provider': { error: 'login_unavailable', why: 'busy' },
      'm52-login-unavailable-why-unknown': { error: 'login_unavailable', provider: 'openai', why: 'tired' },
    },
  },
  'api.login_view': {
    valid: {
      'signed-out': view({}),
      'signed-in': view({ state: 'signed_in', sign_out_offered: true }),
      'sign-in-waiting-in-the-browser': view({ sign_in: { t: 'browser', url: 'https://auth.openai.com/oauth/authorize?state=abc' } }),
      'sign-out-offered-absent': without(view({ state: 'expired', used_by: [], unsandboxed_live: 2 }), 'sign_out_offered'),
      'detail-backoff': view({ state: 'unavailable', detail: 'backoff' }),
      'detail-locked': view({ state: 'unavailable', detail: 'locked' }),
      'detail-key-gone': view({ state: 'unavailable', detail: 'key_gone' }),
      'detail-refresh-stopped': view({ state: 'unavailable', detail: 'refresh_stopped' }),
      'detail-revoke-failed': view({ detail: 'revoke_failed' }),
    },
    invalid: {
      'sign-in-browser-without-url': view({ sign_in: { t: 'browser' } }),
      'sign-in-unknown': view({ sign_in: { t: 'terminal', command: 'claude login' } }),
      'detail-unknown-kind': view({ state: 'unavailable', detail: 'sulking' }),
      'without-used-by': without(view({}), 'used_by'),
      'unsandboxed-live-negative': view({ unsandboxed_live: -1 }),
      'state-unknown': view({ state: 'sulking' }),
    },
  },
  'api.chatgpt_sign_in_request': {
    valid: { consent: { consent_background_use: true }, 'no-consent': { consent_background_use: false } },
    invalid: { 'without-consent': {}, 'consent-string': { consent_background_use: 'yes' } },
  },
  'api.chatgpt_sign_out_request': {
    valid: {
      plain: { forget_registration: false, without_revoking: false },
      'forget-registration': { forget_registration: true, without_revoking: false },
      'without-revoking': { forget_registration: false, without_revoking: true },
    },
    invalid: {
      'without-without-revoking': { forget_registration: true },
      'without-revoking-string': { forget_registration: false, without_revoking: 'yes' },
    },
  },
};

const fileName = (kind, name) => (name.includes('@') || kind === 'valid' ? name : `${name}@malformed`);

/** The files this script writes, relative to the fixtures root. */
export function m52Files() {
  const out = [];
  for (const [variant, { valid, invalid }] of Object.entries(M52)) {
    for (const [kind, set] of [['valid', valid], ['invalid', invalid]]) {
      for (const name of Object.keys(set)) out.push(`${kind}/${variant}/${fileName(kind, name)}.json`);
    }
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  let n = 0;
  for (const [variant, { valid, invalid }] of Object.entries(M52)) {
    for (const [kind, set] of [['valid', valid], ['invalid', invalid]]) {
      const dir = join(root, kind, variant);
      mkdirSync(dir, { recursive: true });
      for (const [name, value] of Object.entries(set)) {
        writeFileSync(join(dir, `${fileName(kind, name)}.json`), `${JSON.stringify(value, null, 2)}\n`);
        n++;
      }
    }
  }
  console.log(`wrote ${n} M5.2 fixtures for ${Object.keys(M52).length} variants`);
}
