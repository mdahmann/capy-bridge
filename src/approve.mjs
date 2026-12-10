// The owner's approval page. It is meant to sit behind Cloudflare Access, and it checks the Access token itself:
// a request is the owner's only if it carries a token signed by the account's Access keys, issued for this
// application, unexpired, and for the owner's email. Without the three Access bindings it refuses everyone.
import { boundedText, unb64 } from './crypto.mjs';
import { allowedRedirect, clientProfile, page, privacyNotice } from './oauth.mjs';
import { allIdentityEnvironments, approveIdentity, identityId, resolveProfile } from './identities.mjs';

const KEYS_MS = 10 * 60_000, REFETCH_MS = 60_000, SKEW_MS = 60_000;
let cached = { domain: null, at: 0, tried: 0, keys: new Map() };
const bytes = part => unb64(part.replace(/-/g, '+').replace(/_/g, '/'));
const object = part => JSON.parse(new TextDecoder().decode(bytes(part)));

// Access publishes its signing keys per account. They rotate, so an unknown key id fetches them again,
// at most once a minute. Only a 200 answer that carries at least one key replaces the keys held: a refused,
// redirected or empty answer leaves them as they were. Keys are used for ten minutes from the start of the
// fetch that delivered them and no longer, so a failing refresh never extends them.
async function fetchKeys(domain) {
  const keys = new Map();
  try {
    const response = await fetch(domain + '/cdn-cgi/access/certs', { redirect: 'manual', signal: AbortSignal.timeout(5000) });
    if (response.status !== 200) { await response.body?.cancel(); return keys; }
    for (const jwk of (await response.json()).keys ?? []) {
      if (jwk.kty === 'RSA') keys.set(jwk.kid, await crypto.subtle.importKey('jwk', { kty: 'RSA', n: jwk.n, e: jwk.e }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']));
    }
    return keys;
  } catch { return new Map(); }
}

// The keys held are shared between requests, and a request waits while they are fetched. So a request works
// only with a key set it took for its own team address: the one held when it arrived, or the one its fetch
// delivered. It never reads the shared copy again after waiting, except to take a newer set of the same team.
// Every request that needs a fetch makes its own, never waiting on one another request started, and a set is
// published only over an older one of the same team, so a slow answer cannot replace keys fetched after it.
async function accessKey(env, kid, now) {
  const domain = env.ACCESS_TEAM_DOMAIN;
  if (cached.domain !== domain) cached = { domain, at: 0, tried: 0, keys: new Map() };
  let held = cached;
  const fresh = set => set.domain === domain && set.keys.size > 0 && now - set.at <= KEYS_MS;
  if (!fresh(held) || (!held.keys.has(kid) && now - held.tried > REFETCH_MS)) {
    held.tried = now;
    const fetched = { domain, at: now, tried: now, keys: await fetchKeys(domain) };
    if (fetched.keys.size) {
      if (cached.domain === domain && cached.at < fetched.at) cached = fetched;
      held = cached.domain === domain && cached.at >= fetched.at ? cached : fetched;
    }
  }
  return fresh(held) ? held.keys.get(kid) : undefined;
}

export async function isOwner(request, env, now = Date.now()) {
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD || !env.OWNER_EMAIL) return false;
  const token = request.headers.get('Cf-Access-Jwt-Assertion') ?? '', parts = token.split('.');
  if (token.length > 8192 || parts.length !== 3) return false;
  try {
    const header = object(parts[0]), claims = object(parts[1]);
    const key = header.alg === 'RS256' && await accessKey(env, header.kid, now);
    if (!key || !await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, bytes(parts[2]), new TextEncoder().encode(parts[0] + '.' + parts[1]))) return false;
    // exp is required; nbf and iat are checked when present. All must be numbers, with a minute's allowance for clocks.
    const from = [claims.nbf, claims.iat].filter(value => value !== undefined);
    if (!Number.isFinite(claims.exp) || claims.exp * 1000 <= now || !from.every(value => Number.isFinite(value) && value * 1000 <= now + SKEW_MS)) return false;
    return claims.iss === env.ACCESS_TEAM_DOMAIN && [].concat(claims.aud).includes(env.ACCESS_AUD) &&
      typeof claims.email === 'string' && claims.email.toLowerCase() === env.OWNER_EMAIL.toLowerCase();
  } catch { return false; }
}

const escape = value => String(value).replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
function approvalForm(env) {
  const profiles = allIdentityEnvironments(env);
  if (!profiles.length) return '<p>No connection profiles are currently configured and enabled.</p>';
  const choices = profiles.map(profile => '<option value="' + escape(identityId(profile)) + '">' + escape(profile.BRIDGE_PROFILE_NAME) +
    ' — ' + (profile.CAPY_PROJECT_IDS === '*' ? 'all projects available to this account' : profile.CAPY_PROJECT_IDS.length + ' approved projects') + '</option>').join('');
  return '<form method="post" action="/approve"><label>Pairing code <input name="code" autocomplete="off" autofocus required></label> ' +
    '<label>Connection profile <select name="identity_id" required><option value="" selected disabled>Choose a profile</option>' + choices + '</select></label> <button>Review the sign-in</button></form>';
}
// A page with the form on it. Under the no-referrer policy the other pages carry, a browser posts a form with
// the word null as its Origin, and the check below would refuse the page's own form. same-origin makes the
// browser name this site when the form goes back to it, and still tells no other site anything.
function form(env, title, lines, status = 200) {
  const response = page(title, [...lines, privacyNotice(env), approvalForm(env)], null, status);
  response.headers.set('Referrer-Policy', 'same-origin');
  return response;
}
const refused = () => page('Not available', ['This page is only for the owner of this bridge, signed in through Cloudflare Access.'], null, 403);

const CLIENT_NAMES = { chatgpt: 'ChatGPT', claude: 'Claude', other: 'an app listed in OAUTH_REDIRECT_URIS' };
const pending = (env, code, now) => env.DB.prepare('SELECT r.id, r.client_id, r.redirect_uri, r.created_at, c.redirect_uris FROM oauth_requests r ' +
  'LEFT JOIN oauth_clients c ON c.id = r.client_id WHERE r.pairing_code = ? AND r.approved = 0 AND r.code_hash IS NULL AND r.expires_at > ?').bind(code, now).first();
// The same test the sign-in itself must pass: the app's registration and this request's address are both still allowed.
function admitted(env, row) {
  try { return Boolean(clientProfile(JSON.parse(row.redirect_uris), env)) && allowedRedirect(row.redirect_uri, env); } catch { return false; }
}

// The pairing code alone tells the owner nothing about who started the sign-in, and anyone can start one.
// So the first post only shows the stored request; nothing is approved until the owner confirms that request.
async function review(env, row, code, id, profile, now) {
  const others = (await env.DB.prepare('SELECT count(*) AS n FROM oauth_requests WHERE approved = 0 AND code_hash IS NULL AND expires_at > ? AND id != ?')
    .bind(now, row.id).first())?.n ?? 0;
  const app = CLIENT_NAMES[clientProfile([row.redirect_uri], env)];
  const connector = /^https:\/\/chatgpt\.com\/connector\/oauth\/([A-Za-z0-9_-]+)$/.exec(row.redirect_uri)?.[1];
  const minutes = Math.max(0, Math.floor((now - row.created_at) / 60_000));
  const hidden = (name, value) => '<input type="hidden" name="' + name + '" value="' + escape(value) + '">';
  const response = page('Check this sign-in before you approve it', [
    '<strong>Warning:</strong> if someone else sent you this code or asked you to approve it, do not approve it. That is how a stranger ' +
      'gets a connection that uses your Capy account. Approve only a sign-in you started yourself, from an app and address you recognise.',
    'Pairing code: <strong>' + escape(code.slice(0, 4) + '-' + code.slice(4)) + '</strong>',
    'Client app: <strong>' + escape(app) + '</strong>',
    'Callback address the approval is sent to: <strong>' + escape(row.redirect_uri) + '</strong>' +
      (connector ? '<br>ChatGPT connector id: <strong>' + escape(connector) + '</strong>. Check that it is the connector you created.' : ''),
    'Client id: <strong>' + escape(row.client_id) + '</strong>',
    'Sign-in started: <strong>' + escape(new Date(row.created_at).toISOString()) + '</strong> (' + (minutes ? minutes + ' min ago' : 'less than a minute ago') + ')',
    'Connection profile: <strong>' + escape(profile.name) + '</strong>',
    others ? '<strong>' + others + ' other sign-in' + (others === 1 ? ' is' : 's are') + ' also waiting.</strong> If you started only one, someone else started the others.'
      : 'No other sign-in is waiting.',
    privacyNotice(env),
    '<form method="post" action="/approve">' + hidden('code', code) + hidden('identity_id', id) + hidden('confirm', row.id) +
      '<button>Approve this sign-in</button></form> <a href="/approve">Cancel</a>',
  ]);
  response.headers.set('Referrer-Policy', 'same-origin');
  return response;
}

export async function approve(request, env, now = Date.now()) {
  if (!await isOwner(request, env, now)) return refused();
  if (request.method === 'GET') return form(env, 'Approve a connection', ['Enter the pairing code shown in the app you are connecting from, then choose the Capy account this connection may use. The next page shows the app and address behind the code before anything is approved. Approve only a connection you started yourself.']);
  // A form posted from another site would carry the owner's login with it, so only this page's own form counts.
  if (request.headers.get('Origin') !== new URL(request.url).origin) { console.log(JSON.stringify({ event: 'approval', refused: 'origin' })); return refused(); }
  const body = await boundedText(request, 2048);
  if (body === null) return form(env, 'Approval request too large', ['Enter the pairing code and choose a connection profile.'], 413);
  const fields = new URLSearchParams(body);
  const code = (fields.get('code') ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  // Only the protected owner form selects a profile. Existing single-profile operator workflows
  // can omit it; configured multi-profile deployments always require an explicit owner selection.
  const id = fields.get('identity_id') ?? (env.BRIDGE_IDENTITIES_JSON === undefined ? 'legacy' : '');
  const profile = fields.getAll('identity_id').length <= 1 && resolveProfile(env, id);
  if (!profile) return form(env, 'Connection profile unavailable', ['Choose a configured, enabled connection profile.'], 400);
  const missing = () => form(env, 'No connection is waiting with that code', ['Check the code in the app window. A code stops working after ten minutes.']);
  const row = code.length === 8 && await pending(env, code, now);
  if (!row) return missing();
  if (!admitted(env, row)) return form(env, 'This bridge no longer admits that app', ['The app or address behind this code is not in this bridge\'s settings any more, so the sign-in cannot be approved. Nothing was approved.'], 409);
  // A confirmation counts only for the very request the owner was shown.
  if (fields.getAll('confirm').length !== 1 || fields.get('confirm') !== row.id) return review(env, row, code, id, profile, now);
  const approved = await approveIdentity(env, code, id, now, row.id);
  console.log(JSON.stringify({ event: 'approval', approved }));
  return approved ? page('Approved', ['This connection uses ' + escape(profile.name) + '. The app window continues by itself within a few seconds.']) : missing();
}
