// Cloudflare Pages advanced-mode worker for alethio.pages.dev.
// scripts/deploy-site.sh prepends `const HTML = "<site/index.html>";` and deploys the result as _worker.js.
//
// Routes
//   GET  /             the landing page
//   POST /api/signup   alpha waitlist: { email, role?, harnesses?, source?, company? } as JSON or form data
//
// Bindings (Pages project settings)
//   DB                     D1 database "alethio-signups" (tables: signups, rate)
//   SHEETS_WEBHOOK_URL     optional: a Google Apps Script web app; every sign-up is also posted there
//   SHEETS_WEBHOOK_SECRET  optional: shared secret sent with each post, checked by the script
//   IP_SALT                optional: salt for the hashed IP used only for rate limiting

const ROLES = new Set(['vibe-coder', 'software-engineer']);
const HARNESSES = new Set(['claude-code', 'codex', 'pi', 'deepseek-harness']);
const SOURCES = new Set(['hero', 'alpha']);
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const LIMIT_PER_HOUR = 10;

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'x-frame-options': 'DENY',
  'content-security-policy': [
    "default-src 'self'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src https://fonts.gstatic.com",
    "script-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ].join('; '),
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/api/signup') return signup(request, env, ctx);
    if (url.pathname === '/' || url.pathname === '/index.html') {
      if (request.method !== 'GET' && request.method !== 'HEAD') return text('Method not allowed', 405);
      return new Response(request.method === 'HEAD' ? null : HTML, {
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=300', ...SECURITY_HEADERS },
      });
    }
    return text('Not found', 404);
  },
};

async function signup(request, env, ctx) {
  if (request.method !== 'POST') return json({ ok: false, error: 'method' }, 405);
  if (Number(request.headers.get('content-length') || 0) > 4096) return json({ ok: false, error: 'too_large' }, 413);
  const origin = request.headers.get('origin');
  if (origin && new URL(origin).host !== new URL(request.url).host) return json({ ok: false, error: 'origin' }, 403);

  const isJson = (request.headers.get('content-type') || '').includes('application/json');
  let input;
  try {
    input = isJson ? await request.json() : formToObject(await request.formData());
  } catch {
    return reply(isJson, { ok: false, error: 'bad_request' }, 400);
  }

  // Honeypot: real people never see or fill "company". Pretend it worked.
  if (typeof input.company === 'string' && input.company.trim() !== '') return reply(isJson, { ok: true });

  const email = String(input.email || '').trim().toLowerCase();
  if (email.length > 254 || !EMAIL.test(email)) return reply(isJson, { ok: false, error: 'email' }, 400);
  const role = ROLES.has(input.role) ? input.role : null;
  const list = Array.isArray(input.harnesses) ? input.harnesses : input.harnesses ? [input.harnesses] : [];
  const harnesses = [...new Set(list.filter(h => HARNESSES.has(h)))].join(',') || null;
  const source = SOURCES.has(input.source) ? input.source : 'page';

  // Rate limit by a salted hash of the IP; the IP itself is never stored.
  const now = Math.floor(Date.now() / 1000);
  const ipHash = await sha256((env.IP_SALT || 'alethio-signups') + (request.headers.get('cf-connecting-ip') || 'unknown'));
  const { n } = await env.DB.prepare('SELECT COUNT(*) AS n FROM rate WHERE ip_hash = ? AND at > ?').bind(ipHash, now - 3600).first();
  if (n >= LIMIT_PER_HOUR) return reply(isJson, { ok: false, error: 'rate' }, 429);

  const at = new Date().toISOString();
  const country = (request.cf && request.cf.country) || null;
  await env.DB.batch([
    env.DB.prepare('INSERT INTO rate (ip_hash, at) VALUES (?, ?)').bind(ipHash, now),
    env.DB.prepare('DELETE FROM rate WHERE at < ?').bind(now - 86400),
    env.DB.prepare(
      `INSERT INTO signups (email, role, harnesses, country, source, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(email) DO UPDATE SET
         role = COALESCE(excluded.role, signups.role),
         harnesses = COALESCE(excluded.harnesses, signups.harnesses),
         updated_at = excluded.updated_at`
    ).bind(email, role, harnesses, country, source, at, at),
  ]);

  if (env.SHEETS_WEBHOOK_URL) {
    ctx.waitUntil(
      fetch(env.SHEETS_WEBHOOK_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ secret: env.SHEETS_WEBHOOK_SECRET || '', email, role, harnesses, country, source, at }),
      }).catch(() => {})
    );
  }
  return reply(isJson, { ok: true });
}

function formToObject(form) {
  const o = {};
  for (const [k, v] of form.entries()) {
    if (k === 'harnesses') (o.harnesses ||= []).push(String(v));
    else o[k] = String(v);
  }
  return o;
}

// JSON callers get JSON; a plain form post (no JavaScript) is sent back to the page.
function reply(isJson, body, status = 200) {
  if (isJson) return json(body, status);
  const to = body.ok ? '/?joined=1#alpha' : `/?error=${encodeURIComponent(body.error || 'unknown')}#alpha`;
  return new Response(null, { status: 303, headers: { location: to } });
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
}

function text(body, status) {
  return new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });
}

async function sha256(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}
