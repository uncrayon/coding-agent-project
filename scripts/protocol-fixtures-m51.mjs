// Writes the M5.1 fixtures (docs/M5.1-PLAN.md §1, U1) into packages/protocol/fixtures, and
// nothing else: the M1 to M5 corpus stays as committed. Rerunning rewrites the same files.
// `scripts/protocol-fixtures.mjs` predates the hand-written M5 fixtures and would delete them, so
// M5.1 does not extend it.
//
//   node scripts/protocol-fixtures-m51.mjs
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..', 'packages', 'protocol', 'fixtures');
const U = (c) => `01JC2G7Q8M3X9K4T5V6W7Y8Z9${c}`;
const DEVICE = `device:${U('C')}`;
const DESKTOP = `device:${U('D')}`;
const NODE = `node:${U('B')}`;
const PHONE = ['act', 'approve', 'grant', 'read', 'settings'];

const summary = JSON.parse(readFileSync(join(root, 'valid/api.session_list/one.json'), 'utf8'))[0];
const conversation = { turn: 3, max_turns: 32, ends_at: '2026-11-08T09:00:00.123Z' };
const createBase = JSON.parse(readFileSync(join(root, 'valid/api.create_session_request/canonical.json'), 'utf8'));

/** variant → { valid: {name: value}, invalid: {name[@code]: value} } */
export const M51 = {
  'api.me_response': {
    valid: {
      canonical: { device: DEVICE, name: 'phone', scope: 'full', kind: 'device', permissions: PHONE },
      viewer: { device: DESKTOP, name: 'Desktop', scope: 'view', kind: 'viewer', permissions: ['read'] },
      'desktop-phone-only': { device: DESKTOP, name: 'Desktop', scope: 'full', kind: 'desktop', permissions: ['act', 'read'] },
      desktop: { device: DESKTOP, name: 'Desktop', scope: 'full', kind: 'desktop', permissions: ['act', 'approve', 'grant', 'read'] },
    },
    invalid: {
      'permission-admin': { device: DEVICE, name: 'phone', scope: 'full', kind: 'device', permissions: ['act', 'admin'] },
      'kind-node': { device: DEVICE, name: 'node', scope: 'full', kind: 'node', permissions: ['read'] },
      'duplicate-permissions': { device: DEVICE, name: 'phone', scope: 'full', kind: 'device', permissions: ['act', 'act', 'read'] },
      'unsorted-permissions': { device: DEVICE, name: 'phone', scope: 'full', kind: 'device', permissions: ['read', 'act'] },
      'missing-permissions': { device: DEVICE, name: 'phone', scope: 'full', kind: 'device' },
      'missing-kind': { device: DEVICE, name: 'phone', scope: 'full', permissions: PHONE },
    },
  },
  'api.user_settings': {
    valid: { canonical: { approvals_from_phone_only: true }, off: { approvals_from_phone_only: false } },
    invalid: { 'missing-field': {}, 'string-value': { approvals_from_phone_only: 'yes' } },
  },
  'api.send_message_request': {
    valid: {
      canonical: { client_request_id: 'msg_1', text: 'now add a test for it' },
      'at-the-limit-after-trimming': { client_request_id: 'msg_2', text: `  ${'é'.repeat(16_384)}\n` },
    },
    invalid: {
      'empty-text': { client_request_id: 'msg_1', text: '' },
      'whitespace-text': { client_request_id: 'msg_1', text: ' \n\t ' },
      'missing-client-request-id': { text: 'hi' },
      'one-byte-over@too_large': { client_request_id: 'msg_1', text: `${'é'.repeat(16_384)}a` },
    },
  },
  'api.api_error': {
    valid: {
      'permission-denied': { error: 'permission_denied', needs: 'approve' },
      'busy-turn': { error: 'busy', why: 'turn' },
      'busy-descendants': { error: 'busy', why: 'descendants' },
      'not-conversation': { error: 'not_conversation' },
      'turn-limit': { error: 'turn_limit', max_turns: 32 },
    },
    invalid: {
      'permission-denied-without-needs': { error: 'permission_denied' },
      'permission-denied-needs-admin': { error: 'permission_denied', needs: 'admin' },
      'busy-why-unknown': { error: 'busy', why: 'lunch' },
      'turn-limit-without-max-turns': { error: 'turn_limit' },
    },
  },
  'api.session_list': {
    valid: { conversation: [{ ...summary, state: 'idle', conversation }] },
    invalid: { 'conversation-without-ends-at': [{ ...summary, conversation: { turn: 1, max_turns: 32 } }] },
  },
  'api.create_session_request': {
    valid: { 'm51-conversation': { ...createBase, client_request_id: 'cr_m51', conversation: true }, 'm51-conversation-null': { ...createBase, conversation: null } },
    invalid: { 'm51-conversation-string': { ...createBase, conversation: 'yes' } },
  },
  'api.pair_claim_request': {
    valid: { desktop: { code: '0421-123456789012', kind: 'desktop', name: 'Desktop' } },
    invalid: { 'kind-desktops': { code: '0421-123456789012', kind: 'desktops', name: 'Desktop' } },
  },
  'api.pair_codes_request': { valid: { desktop: { kind: 'desktop' } }, invalid: {} },
  'api.credential_view': {
    valid: {
      checking: { t: 'checking' },
      'full-secret-service': { t: 'full', device: DESKTOP, store: 'secret_service', approvals: 'phone_only' },
      'full-keychain': { t: 'full', device: DESKTOP, store: 'keychain', approvals: 'here' },
      'view-no-store': { t: 'view', device: DESKTOP, reason: { t: 'no_secret_store', detail: 'no D-Bus session bus (DBUS_SESSION_BUS_ADDRESS is not set)' } },
      'view-store-refused': { t: 'view', device: DESKTOP, reason: { t: 'store_refused', store: 'keychain', detail: 'the secret store is unavailable: Write permissions error.' } },
      'view-chosen': { t: 'view', device: DESKTOP, reason: { t: 'chosen' } },
      'needs-code': { t: 'needs_code', reason: 'the desktop bootstrap code is used: enter a code from your phone' },
      failed: { t: 'failed', reason: 'port 8790 is in use' },
    },
    invalid: {
      'full-without-store': { t: 'full', device: DESKTOP, approvals: 'here' },
      'view-without-reason': { t: 'view', device: DESKTOP },
      'store-refused-without-store': { t: 'view', device: DESKTOP, reason: { t: 'store_refused', detail: 'the keyring is locked' } },
      'store-file': { t: 'full', device: DESKTOP, store: 'file', approvals: 'here' },
      'unknown-t': { t: 'admin' },
    },
  },
  'api.claim_code_request': {
    valid: { canonical: { code: '0421-123456789012' } },
    invalid: { 'not-a-code': { code: 'hello' }, 'short-secret': { code: '0421-1234' }, 'letters-in-code': { code: '0421-12345678901x' }, 'missing-code': {} },
  },
  'api.claim_code_reply': {
    valid: { claimed: { t: 'claimed', device: DESKTOP }, rejected: { t: 'rejected', reason: 'the code is used' } },
    invalid: { 'claimed-without-device': { t: 'claimed' }, 'claimed-node-id': { t: 'claimed', device: NODE } },
  },
};

const fileName = (kind, name) => (name.includes('@') || kind === 'valid' ? name : `${name}@malformed`);

/** The files this script writes, relative to the fixtures root. */
export function m51Files() {
  const out = [];
  for (const [variant, { valid, invalid }] of Object.entries(M51)) {
    for (const [kind, set] of [['valid', valid], ['invalid', invalid]]) {
      for (const name of Object.keys(set)) out.push(`${kind}/${variant}/${fileName(kind, name)}.json`);
    }
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  let n = 0;
  for (const [variant, { valid, invalid }] of Object.entries(M51)) {
    for (const [kind, set] of [['valid', valid], ['invalid', invalid]]) {
      const dir = join(root, kind, variant);
      mkdirSync(dir, { recursive: true });
      for (const [name, value] of Object.entries(set)) {
        const file = join(dir, `${fileName(kind, name)}.json`);
        const text = JSON.stringify(value).length > 16 * 1024 ? JSON.stringify(value) : JSON.stringify(value, null, 2);
        writeFileSync(file, `${text}\n`);
        n++;
      }
    }
  }
  console.log(`wrote ${n} M5.1 fixtures for ${Object.keys(M51).length} variants`);
}
