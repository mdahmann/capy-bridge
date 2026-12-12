// A small OAuth 2.1 authorization server for one MCP resource.
// A sign-in is approved by pairing code, either on the owner's page behind Cloudflare Access (approve.mjs)
// or by a row update that only someone with access to the Cloudflare account can make.
import { b64url, boundedText, randomToken, sha256, sha256hex } from './crypto.mjs';
import { resolveProfile } from './identities.mjs';

const MAX_CLIENTS = 10, MAX_PENDING = 5, UNUSED_CLIENT_MS = 10 * 60_000, MAX_BODY = 16384;
const UNUSED = 'id NOT IN (SELECT client_id FROM oauth_tokens) AND id NOT IN (SELECT client_id FROM oauth_requests)';
const REQUEST_MS = 10 * 60_000, CODE_MS = 60_000, ACCESS_MS = 60 * 60_000, REFRESH_MS = 30 * 24 * 60 * 60_000;
const PAIRING = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const json = (body, status = 200, headers = {}) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
const oauthError = (error, status = 400) => json({ error }, status);

export const issuer = request => new URL(request.url).origin;
export const resource = request => issuer(request) + '/mcp';

export function metadata(request) {
  const origin = issuer(request), path = new URL(request.url).pathname;
  if (path.startsWith('/.well-known/oauth-protected-resource')) {
    return json({ resource: resource(request), authorization_servers: [origin], scopes_supported: ['wake'], bearer_methods_supported: ['header'] });
  }
  return json({
    issuer: origin, authorization_endpoint: origin + '/authorize', token_endpoint: origin + '/token',
    registration_endpoint: origin + '/register', response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'], scopes_supported: ['wake'],
    authorization_response_iss_parameter_supported: true,
  });
}

// Each named client app may receive an authorization code only at its own documented redirect addresses.
const CLIENT_REDIRECTS = {
  chatgpt: url => url.origin === 'https://chatgpt.com' &&
    (url.pathname === '/connector_platform_oauth_redirect' || /^\/connector\/oauth\/[A-Za-z0-9_-]{1,200}$/.test(url.pathname)),
  claude: url => url.origin === 'https://claude.ai' && url.pathname === '/api/mcp/auth_callback',
};

// OAUTH_CLIENTS names the built-in client apps this Worker lets sign in. Without the setting that is ChatGPT
// alone; Claude is admitted only when named. A name that is not a known client means the setting cannot be
// trusted, so nothing is accepted.
function enabledClients(env) {
  const named = String(env?.OAUTH_CLIENTS ?? '').split(',').map(part => part.trim()).filter(Boolean);
  if (!named.length) return ['chatgpt'];
  return named.every(name => Object.hasOwn(CLIENT_REDIRECTS, name)) ? named : [];
}

// OAUTH_REDIRECT_URIS lists further redirect addresses the operator admits, for a standard MCP client that is
// neither built-in app. Each entry is one exact address: https on a named host and the default port, or http on a loopback
// IP literal (not the name localhost) for a desktop client. A loopback entry is written without a port and matches any port, because such a
// client listens on a port it picks at run time (RFC 8252 section 7.3). No wildcard, query, fragment or
// credentials. An entry that does not fit, or that names a built-in app's host, voids the whole setting.
const LOOPBACK = new Set(['127.0.0.1', '[::1]']);
const MAX_EXTRA = 8;
const loopback = url => url.protocol === 'http:' && LOOPBACK.has(url.hostname);
const HOSTNAME = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const hosted = url => url.protocol === 'https:' && HOSTNAME.test(url.hostname);
const builtIn = url => ['chatgpt.com', 'claude.ai'].some(host => url.hostname === host || url.hostname.endsWith('.' + host));
const plain = (url, value) => url.href === value && !url.search && !url.hash && !url.username && !url.password;
function extraRedirects(env) {
  const listed = String(env?.OAUTH_REDIRECT_URIS ?? '').split(',').map(part => part.trim()).filter(Boolean);
  if (!listed.length) return [];
  if (listed.length > MAX_EXTRA) return null;
  const entries = [];
  for (const value of listed) {
    let url;
    try { url = new URL(value); } catch { return null; }
    if (value.length > 512 || !plain(url, value) || url.port || builtIn(url) || !(hosted(url) || loopback(url))) return null;
    entries.push(url);
  }
  return entries;
}
const matchesExtra = (url, entries) => entries.some(entry => entry.protocol === url.protocol && entry.hostname === url.hostname &&
  entry.pathname === url.pathname && (loopback(entry) ? url.port !== '0' : !url.port));

// The profile a redirect address belongs to: a built-in app's name, 'other' for an operator-listed address,
// or null when nothing admits it. A setting that cannot be trusted admits nothing at all.
function redirectProfile(value, env) {
  let url;
  try { url = new URL(value); } catch { return null; }
  if (typeof value !== 'string' || !plain(url, value)) return null;
  const clients = enabledClients(env), extra = extraRedirects(env);
  if (!clients.length || extra === null) return null;
  return clients.find(name => CLIENT_REDIRECTS[name](url)) ?? (matchesExtra(url, extra) ? 'other' : null);
}

export const allowedRedirect = (value, env) => redirectProfile(value, env) !== null;

// The client app is derived from registered redirect addresses, never MCP clientInfo or a tool argument.
// A registration cannot mix apps: otherwise a Claude sign-in could acquire ChatGPT event capabilities.
export function clientProfile(uris, env) {
  if (!Array.isArray(uris) || !uris.length) return null;
  const profiles = new Set(uris.map(uri => redirectProfile(uri, env)));
  return profiles.size === 1 ? [...profiles][0] : null;
}

export async function clientProfileOfGrant(env, grant, now) {
  const clock = () => now ?? Date.now();
  const row = await env.DB.prepare('SELECT c.redirect_uris, gi.identity_id, t.expires_at FROM oauth_clients c JOIN oauth_tokens t ON t.client_id = c.id ' +
    'JOIN oauth_grant_identities gi ON gi.grant_id = t.grant_id WHERE t.grant_id = ? AND t.expires_at > ? ORDER BY t.expires_at DESC LIMIT 1').bind(grant, clock()).first();
  if (!row || row.expires_at <= clock() || !resolveProfile(env, row.identity_id)) return null;
  try { return clientProfile(JSON.parse(row.redirect_uris), env); } catch { return null; }
}

export async function register(request, env, now = Date.now()) {
  let body;
  try { body = JSON.parse(await boundedText(request, MAX_BODY)); } catch { return oauthError('invalid_client_metadata'); }
  const uris = body?.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || uris.length > 5 || !clientProfile(uris, env)) return oauthError('invalid_redirect_uri');
  // Registration is open to anyone. Expiry, any necessary eviction, and admission happen in one
  // transaction so concurrent requests cannot overfill the cap or evict more clients than needed.
  // A client holding an unexpired sign-in or token is never an eviction candidate.
  const id = 'client_' + randomToken(18);
  const [, , , , admitted] = await env.DB.batch([
    env.DB.prepare('DELETE FROM oauth_requests WHERE expires_at <= ?').bind(now),
    env.DB.prepare('DELETE FROM oauth_tokens WHERE expires_at <= ?').bind(now),
    env.DB.prepare('DELETE FROM oauth_clients WHERE created_at <= ? AND ' + UNUSED).bind(now - UNUSED_CLIENT_MS),
    env.DB.prepare('DELETE FROM oauth_clients WHERE id = (SELECT id FROM oauth_clients WHERE ' + UNUSED +
      ' ORDER BY created_at, rowid LIMIT 1) AND (SELECT count(*) FROM oauth_clients) >= ?').bind(MAX_CLIENTS),
    env.DB.prepare('INSERT INTO oauth_clients (id, redirect_uris, created_at) SELECT ?, ?, ? WHERE (SELECT count(*) FROM oauth_clients) < ?')
      .bind(id, JSON.stringify(uris), now, MAX_CLIENTS),
  ]);
  if (!admitted.meta.changes) return oauthError('registration_limit_reached', 429);
  return json({ client_id: id, client_id_issued_at: Math.floor(now / 1000), redirect_uris: uris, token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }, 201);
}

export const page = (title, lines, refresh, status = 200) => new Response(
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
  (refresh ? '<meta http-equiv="refresh" content="4;url=' + refresh + '">' : '') + '<title>' + title + '</title></head><body><h1>' + title + '</h1>' +
  lines.map(line => '<p>' + line + '</p>').join('') + '</body></html>',
  { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; form-action 'self'",
    'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' } });

// Shown on the sign-in page and on the owner's approval form, before anything is approved. PRIVACY_NOTICE_URL is
// the operator's own notice: an https address with no login in it. OPERATOR_CONTACT is how to reach the operator.
// A value that does not fit is treated as absent, and the page says no notice was published rather than hide it.
const html = value => String(value).replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
export function privacyNotice(env) {
  let link = null;
  const address = env?.PRIVACY_NOTICE_URL, contact = env?.OPERATOR_CONTACT;
  if (typeof address === 'string' && address.length <= 500 && !/[\s\u0000-\u001f\u007f]/.test(address)) {
    try { const url = new URL(address); if (url.protocol === 'https:' && !url.username && !url.password) link = url.href; } catch { /* absent */ }
  }
  const named = typeof contact === 'string' && contact.length > 0 && contact.length <= 200 && !/[\u0000-\u001f\u007f]/.test(contact) ? contact.trim() : '';
  return 'Before you approve: this connector is run by its operator' + (named ? ' (' + html(named) + ')' : '') + ', not by Capy or by the app you are connecting. ' +
    'Starting this sign-in has already stored a pending request here (a pairing code and the app\'s sign-in details). It expires after ten minutes and is deleted at a later clean-up. ' +
    'Approving lets that app read and change Capy data with the operator\'s Capy API key, in every project that key can reach. ' +
    (link ? '<a href="' + html(link) + '" rel="noopener noreferrer">Read the operator\'s privacy notice</a> first.'
      : 'The operator has not published a privacy notice for this connector.');
}

const waiting = (request, env, id, code) => page('Waiting for the bridge owner',
  [privacyNotice(env), 'Pairing code: <strong>' + code.slice(0, 4) + '-' + code.slice(4) + '</strong>',
   (env.ACCESS_AUD ? 'The owner of this bridge approves this code at ' + issuer(request) + '/approve. ' : 'Give this code to the owner of this bridge. ') +
     'This page continues by itself once the owner approves it, and stops working after ten minutes.'],
  '/authorize/continue?request=' + id);

export async function authorize(request, env, now = Date.now()) {
  const q = new URL(request.url).searchParams;
  const client = await env.DB.prepare('SELECT redirect_uris FROM oauth_clients WHERE id = ?').bind(q.get('client_id') ?? '').first();
  const redirect = q.get('redirect_uri') ?? '';
  // A request with an unknown client or redirect address is never redirected anywhere. The address is checked
  // against the setting again, so a client registered before its app was switched off cannot start a sign-in.
  if (!client || !JSON.parse(client.redirect_uris).includes(redirect) || !allowedRedirect(redirect, env)) return page('Sign-in request not recognised', ['This sign-in request did not come from a registered app.']);
  const fail = error => Response.redirect(redirect + '?' + new URLSearchParams({ error, iss: issuer(request), ...(q.get('state') ? { state: q.get('state') } : {}) }), 302);
  if (q.get('response_type') !== 'code') return fail('unsupported_response_type');
  if (q.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(q.get('code_challenge') ?? '')) return fail('invalid_request');
  if (q.get('resource') && ![resource(request), issuer(request), issuer(request) + '/'].includes(q.get('resource'))) return fail('invalid_target');
  if ((q.get('state') ?? '').length > 2048) return fail('invalid_request');
  const id = randomToken(18), browser = randomToken(32);
  const code = [...crypto.getRandomValues(new Uint8Array(8))].map(b => PAIRING[b % 32]).join('');
  const browserHash = await sha256hex(browser);
  // An approved, unexpired request never makes room for another request. The insert checks the cap
  // within the same transaction and rechecks the client, which may have been unused at the first read.
  const [, , admitted] = await env.DB.batch([
    env.DB.prepare('DELETE FROM oauth_requests WHERE expires_at <= ?').bind(now),
    env.DB.prepare('DELETE FROM oauth_requests WHERE id = (SELECT id FROM oauth_requests WHERE approved = 0 ORDER BY created_at, rowid LIMIT 1) ' +
      'AND (SELECT count(*) FROM oauth_requests) >= ? AND EXISTS (SELECT 1 FROM oauth_clients WHERE id = ?)').bind(MAX_PENDING, q.get('client_id')),
    env.DB.prepare('INSERT INTO oauth_requests (id, browser_hash, pairing_code, client_id, redirect_uri, state, code_challenge, created_at, expires_at) ' +
      'SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE (SELECT count(*) FROM oauth_requests) < ? AND EXISTS (SELECT 1 FROM oauth_clients WHERE id = ?)')
      .bind(id, browserHash, code, q.get('client_id'), redirect, q.get('state'), q.get('code_challenge'), now, now + REQUEST_MS, MAX_PENDING, q.get('client_id')),
  ]);
  if (!admitted.meta.changes) return fail('temporarily_unavailable');
  const response = waiting(request, env, id, code);
  // The cookie ties the approval to the browser that started it; the pairing code alone redeems nothing.
  response.headers.append('Set-Cookie', 'bridge_signin=' + browser + '; Path=/authorize; Max-Age=600; HttpOnly; Secure; SameSite=Lax');
  return response;
}

export async function continueAuthorization(request, env, now) {
  const clock = () => now ?? Date.now();
  const id = new URL(request.url).searchParams.get('request') ?? '';
  const browser = /(?:^|;\s*)bridge_signin=([A-Za-z0-9_-]{20,100})/.exec(request.headers.get('Cookie') ?? '')?.[1] ?? '';
  const browserHash = await sha256hex(browser);
  const row = await env.DB.prepare('SELECT r.*, gi.identity_id FROM oauth_requests r LEFT JOIN oauth_grant_identities gi ON gi.grant_id = r.id ' +
    'WHERE r.id = ? AND r.browser_hash = ? AND r.expires_at > ?').bind(id, browserHash, clock()).first();
  if (!row || row.expires_at <= clock()) return page('Sign-in expired', ['Start the connection again from ChatGPT.']);
  // The setting is checked again here and at the token endpoint: a client app or address removed after a
  // sign-in started gets no code and no token, whatever was approved in the meantime.
  if (!allowedRedirect(row.redirect_uri, env)) return page('Sign-in request not recognised', ['This sign-in request did not come from a registered app.']);
  if (row.code_hash) return page('Sign-in already completed', ['You can close this page.']);
  if (!row.approved) return waiting(request, env, id, row.pairing_code);
  const code = randomToken(32);
  const codeHash = await sha256hex(code);
  if (!resolveProfile(env, row.identity_id)) return page('Connection profile unavailable', ['The bridge owner must enable this approved connection profile before sign-in can continue.']);
  const at = clock();
  // Only one caller can turn an approval into a code.
  const claimed = await env.DB.prepare('UPDATE oauth_requests SET code_hash = ?, expires_at = ? WHERE id = ? AND approved = 1 AND code_hash IS NULL AND expires_at > ? ' +
    'AND EXISTS (SELECT 1 FROM oauth_grant_identities gi WHERE gi.grant_id = oauth_requests.id AND gi.identity_id = ?)')
    .bind(codeHash, at + CODE_MS, id, at, row.identity_id).run();
  if (!claimed.meta.changes) return page('Sign-in already completed', ['You can close this page.']);
  return Response.redirect(row.redirect_uri + '?' + new URLSearchParams({ code, iss: issuer(request), ...(row.state ? { state: row.state } : {}) }), 302);
}

const TOKEN_COLUMNS = 'INSERT INTO oauth_tokens (hash, kind, client_id, grant_id, created_at, expires_at) ';

// Each exchange is one D1 transaction. A failed transaction leaves the previous credential usable.
// The batch's row count says whether it won, so no post-commit read is required to answer. Refreshes also
// retain the spent token's hash until its original expiry. A same-client replay revokes that grant's
// descendants, including when a concurrent exchange loses after another exchange has already committed.
export async function token(request, env, now) {
  const clock = () => now ?? Date.now();
  const text = await boundedText(request, MAX_BODY);
  if (text === null) return oauthError('invalid_request', 413);
  const form = new URLSearchParams(text), clientId = form.get('client_id') ?? '';
  const access = randomToken(32), refresh = randomToken(32), accessHash = await sha256hex(access), refreshHash = await sha256hex(refresh);
  const tokens = json({ access_token: access, token_type: 'Bearer', expires_in: ACCESS_MS / 1000, refresh_token: refresh, scope: 'wake' }, 200, { Pragma: 'no-cache' });
  await env.DB.prepare('DELETE FROM oauth_tokens WHERE expires_at <= ?').bind(clock()).run();

  if (form.get('grant_type') === 'authorization_code') {
    const codeHash = await sha256hex(form.get('code') ?? '');
    const row = await env.DB.prepare('SELECT r.*, gi.identity_id FROM oauth_requests r LEFT JOIN oauth_grant_identities gi ON gi.grant_id = r.id WHERE r.code_hash = ?').bind(codeHash).first();
    const valid = row && row.approved === 1 && row.expires_at > clock() && row.client_id === clientId && row.redirect_uri === form.get('redirect_uri') &&
      b64url(await sha256(form.get('code_verifier') ?? '')) === row.code_challenge && resolveProfile(env, row.identity_id) &&
      allowedRedirect(row.redirect_uri, env);
    const spend = env.DB.prepare('DELETE FROM oauth_requests WHERE code_hash = ?').bind(codeHash);
    // A code presented with the wrong details is spent as well, so it cannot be tried again.
    if (!valid) { await spend.run(); return oauthError('invalid_grant'); }
    const fromCode = TOKEN_COLUMNS + 'SELECT ?, ?, client_id, id, ?, ? FROM oauth_requests WHERE code_hash = ? AND approved = 1 AND expires_at > ? ' +
      'AND EXISTS (SELECT 1 FROM oauth_grant_identities gi WHERE gi.grant_id = oauth_requests.id AND gi.identity_id = ?)';
    const at = clock();
    const [written] = await env.DB.batch([
      env.DB.prepare(fromCode).bind(accessHash, 'access', at, at + ACCESS_MS, codeHash, at, row.identity_id),
      env.DB.prepare(fromCode).bind(refreshHash, 'refresh', at, at + REFRESH_MS, codeHash, at, row.identity_id),
      spend,
    ]);
    return written.meta.changes === 1 ? tokens : oauthError('invalid_grant');
  }

  if (form.get('grant_type') === 'refresh_token') {
    const oldHash = await sha256hex(form.get('refresh_token') ?? '');
    // A client whose app or address is not admitted right now gets no new tokens. Its refresh token is left
    // as it is, neither spent nor revoked: switching a client off is a pause, and revoking a grant is separate.
    const registered = await env.DB.prepare('SELECT redirect_uris FROM oauth_clients WHERE id = ?').bind(clientId).first();
    let admitted = null;
    try { admitted = registered && clientProfile(JSON.parse(registered.redirect_uris), env); } catch { admitted = null; }
    if (!admitted) return oauthError('invalid_grant');
    const approved = await env.DB.prepare("SELECT gi.identity_id FROM oauth_tokens t JOIN oauth_grant_identities gi ON gi.grant_id = t.grant_id " +
      "WHERE t.hash = ? AND t.kind = 'refresh' AND t.client_id = ? AND t.expires_at > ?").bind(oldHash, clientId, clock()).first();
    const identity = approved && resolveProfile(env, approved.identity_id) ? approved.identity_id : '';
    const liveRefresh = "hash = ? AND kind = 'refresh' AND client_id = ? AND expires_at > ? " +
      'AND EXISTS (SELECT 1 FROM oauth_grant_identities gi WHERE gi.grant_id = oauth_tokens.grant_id AND gi.identity_id = ?)';
    const fromRefresh = TOKEN_COLUMNS + 'SELECT ?, ?, client_id, grant_id, ?, ? FROM oauth_tokens WHERE ' + liveRefresh;
    const won = 'EXISTS (SELECT 1 FROM oauth_tokens WHERE hash = ?)';
    const at = clock();
    const [, , written] = await env.DB.batch([
      env.DB.prepare('DELETE FROM oauth_spent_refresh WHERE expires_at <= ?').bind(at),
      // This check belongs inside the transaction: a separate preflight misses a replay that lost a race.
      // Wrong-client, random, and expired credentials match no marker and cannot revoke another family.
      env.DB.prepare('DELETE FROM oauth_tokens WHERE grant_id IN (SELECT grant_id FROM oauth_spent_refresh WHERE hash = ? AND client_id = ? AND expires_at > ?)')
        .bind(oldHash, clientId, at),
      env.DB.prepare(fromRefresh).bind(accessHash, 'access', at, at + ACCESS_MS, oldHash, clientId, at, identity),
      env.DB.prepare(fromRefresh).bind(refreshHash, 'refresh', at, at + REFRESH_MS, oldHash, clientId, at, identity),
      env.DB.prepare('INSERT INTO oauth_spent_refresh (hash, client_id, grant_id, expires_at) ' +
        'SELECT hash, client_id, grant_id, expires_at FROM oauth_tokens WHERE ' + liveRefresh + ' AND ' + won)
        .bind(oldHash, clientId, at, identity, accessHash),
      // Only the winner retires previous access tokens; an actual replay revoked the entire family above.
      env.DB.prepare("DELETE FROM oauth_tokens WHERE grant_id = (SELECT grant_id FROM oauth_tokens WHERE hash = ?) AND kind = 'access' AND hash != ?")
        .bind(accessHash, accessHash),
      env.DB.prepare('DELETE FROM oauth_tokens WHERE hash = ? AND ' + won).bind(oldHash, accessHash),
    ]);
    return written.meta.changes === 1 ? tokens : oauthError('invalid_grant');
  }
  return oauthError('unsupported_grant_type');
}

// Returns the id of the approved sign-in the token belongs to, or null. Subscriptions are kept per sign-in.
export async function grantOf(request, env, now) {
  const clock = () => now ?? Date.now();
  const bearer = /^Bearer ([A-Za-z0-9_-]{20,200})$/.exec(request.headers.get('Authorization') ?? '')?.[1];
  if (!bearer) return null;
  const hash = await sha256hex(bearer);
  const row = await env.DB.prepare("SELECT t.grant_id, gi.identity_id, t.expires_at FROM oauth_tokens t JOIN oauth_grant_identities gi ON gi.grant_id = t.grant_id " +
    "WHERE t.hash = ? AND t.kind = 'access' AND t.expires_at > ?").bind(hash, clock()).first();
  return row && row.expires_at > clock() && resolveProfile(env, row.identity_id) ? row.grant_id : null;
}

export const unauthorized = request => json({ error: 'unauthorized' }, 401,
  { 'WWW-Authenticate': 'Bearer resource_metadata="' + issuer(request) + '/.well-known/oauth-protected-resource", scope="wake"' });
