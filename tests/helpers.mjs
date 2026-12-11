import { createHash, createHmac } from 'node:crypto';
import assert from 'node:assert/strict';
import worker from '../src/worker.mjs';
import { approveIdentity } from '../src/identities.mjs';

export const ORIGIN = 'https://bridge.example';
export const REDIRECT = 'https://chatgpt.com/connector_platform_oauth_redirect';
export const call = (env, path, init = {}) => worker.fetch(new Request(ORIGIN + path, init), env);
export const challengeFor = verifier => createHash('sha256').update(verifier).digest('base64url');

export async function registerClient(env, redirect = REDIRECT, ...otherRedirects) {
  return call(env, '/register', { method: 'POST', body: JSON.stringify({ redirect_uris: [redirect, ...otherRedirects] }) });
}

// Starts sign-in as the client browser would; tests approve the pairing directly in the database.
export async function signIn(env, verifier = 'v'.repeat(50), redirect = REDIRECT, state = 'st-1') {
  const registered = await registerClient(env, redirect);
  assert.equal(registered.status, 201, redirect);
  const clientId = (await registered.json()).client_id;
  const query = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: redirect, state,
    code_challenge: challengeFor(verifier), code_challenge_method: 'S256', resource: ORIGIN + '/mcp' });
  const started = await call(env, '/authorize?' + query);
  assert.equal(started.status, 200);
  const cookie = started.headers.get('Set-Cookie').split(';')[0];
  const html = await started.text();
  const pairing = /<strong>([A-Z2-9]{4})-([A-Z2-9]{4})<\/strong>/.exec(html).slice(1).join('');
  const request = /request=([A-Za-z0-9_-]+)/.exec(html)[1];
  return { clientId, cookie, pairing, request, verifier, html, redirect, headers: started.headers };
}

export const approve = (env, pairing, identity = 'legacy') => approveIdentity(env, pairing, identity);

export const continueSignIn = (env, s) => call(env, '/authorize/continue?request=' + s.request, { headers: { Cookie: s.cookie } });
export const exchangeCode = (env, s, code) => call(env, '/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code',
  code, code_verifier: s.verifier, client_id: s.clientId, redirect_uri: s.redirect }) });

export async function approvedCode(env, identity = 'legacy') {
  const request = await signIn(env);
  assert.equal(await approve(env, request.pairing, identity), true);
  const response = await continueSignIn(env, request);
  assert.equal(response.status, 302);
  return { ...request, code: new URL(response.headers.get('Location')).searchParams.get('code') };
}

export async function tokens(env, verifier = 'v'.repeat(50), redirect = REDIRECT, state = 'st-1') {
  const s = await signIn(env, verifier, redirect, state);
  await approve(env, s.pairing);
  const redirected = await continueSignIn(env, s);
  const destination = new URL(redirected.headers.get('Location'));
  assert.equal(destination.origin + destination.pathname, redirect);
  assert.equal(destination.searchParams.get('state'), state);
  const code = destination.searchParams.get('code');
  const response = await exchangeCode(env, s, code);
  assert.equal(response.status, 200);
  return { ...s, code, redirected, body: await response.json() };
}

export async function legacyRpc(env, access, method, params = {}, origin) {
  const response = await call(env, '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream', Authorization: 'Bearer ' + access, ...(origin === undefined ? {} : { Origin: origin }) },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const text = await response.text();
  const payload = response.headers.get('Content-Type')?.startsWith('text/event-stream')
    ? text.split('\n').find(line => line.startsWith('data: '))?.slice(6) : text;
  return { status: response.status, body: JSON.parse(payload) };
}

const META = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {}, 'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' } };
export async function rpc(env, access, method, params = {}) {
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2026-07-28', 'mcp-method': method };
  if (access) headers.Authorization = 'Bearer ' + access;
  if (params.name && method === 'tools/call') headers['mcp-name'] = params.name;
  const response = await call(env, '/mcp', { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: META } }) });
  return { status: response.status, headers: response.headers, body: await response.json() };
}

export const SECRET = 'whsec_' + Buffer.alloc(32, 7).toString('base64');
export const CALLBACK = 'https://connectors.api.openai.com/callbacks/abc';
export const expectedSignature = (secret, id, seconds, body) =>
  'v1,' + createHmac('sha256', Buffer.from(secret.slice(6), 'base64')).update(id + '.' + seconds + '.' + body).digest('base64');

function callback(seen, respond) {
  return async (url, init) => {
    const record = { url, headers: init.headers, body: init.body, json: JSON.parse(init.body) };
    seen.push(record);
    if (respond) return respond(record, seen.length);
    return record.json.type === 'verification' ? Response.json({ challenge: record.json.challenge }) : new Response(null, { status: 202 });
  };
}

// Replaces fetch with a stand-in for ChatGPT's callback endpoint and records what it received.
export function fakeChatGPT(t, respond) {
  const seen = [];
  t.mock.method(globalThis, 'fetch', callback(seen, respond));
  return seen;
}

// Replaces fetch with stand-ins for both ChatGPT's callback endpoint and Capy's REST API. `capy` holds what the
// agent's key can see (issues carry a test-only `mentions` list of user ids); tests change it between runs.
export function fakeCapy(t, respond) {
  const seen = [], capy = { issues: [], comments: {}, timeline: {}, threads: {}, paging: 'latest', calls: [], fail: null };
  const toChatGPT = callback(seen, respond);
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    url = new URL(url);
    // A test of file upload answers the storage PUT itself.
    if (init.method === 'PUT' && url.hostname !== 'api.capy.ai') return capy.storage({ url: url.href, headers: init.headers, body: init.body });
    if (url.hostname !== 'api.capy.ai') return toChatGPT(url.href, init);
    capy.calls.push(url.pathname.replace('/api/v1', '') + url.search);
    if (init.headers.Authorization !== 'Bearer capy_test') return Response.json({}, { status: 401 });
    const failed = await capy.fail?.(url);
    if (failed) return failed;
    // A test of the ordinary tools answers any request itself and sees exactly what was sent.
    if (capy.reply) return capy.reply({ method: init.method ?? 'GET', path: url.pathname, search: url.search, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined });
    const q = url.searchParams, [, threadId, messages] = /^\/api\/v1\/threads\/([^/]+)(\/messages)?$/.exec(url.pathname) ?? [];
    if (threadId) {
      const thread = capy.threads[threadId];
      if (!thread) return Response.json({}, { status: 404 });
      if (!messages) return Response.json({ id: threadId, projectId: thread.projectId });
      // Real Capy's paging without a cursor is not verified, so the stand-in can do either: 'latest' returns the
      // newest page, 'forward' starts from the oldest. With a cursor both return what follows it.
      const all = thread.messages, limit = Number(q.get('limit')), after = q.get('after');
      // A cursor need not be a message's own id: Capy returns what sorts after it.
      const at = after ? all.findIndex(m => m.id === after) : -1, later = after && at < 0 ? all.findIndex(m => m.id > after) : -1;
      const from = after ? (at >= 0 ? at + 1 : later >= 0 ? later : all.length) : capy.paging === 'forward' ? 0 : Math.max(0, all.length - limit);
      const items = all.slice(from, from + limit);
      return Response.json({ items, cursor: from + limit < all.length ? items.at(-1).id : null, beforeCursor: null });
    }
    const [, code, kind] = /^\/api\/v1\/issues(?:\/([^/]+)\/(comments|timeline))?$/.exec(url.pathname);
    if (kind) return capy.issues.some(i => i.code === code) ? Response.json({ items: capy[kind][code] ?? [] }) : Response.json({}, { status: 404 });
    const who = q.get('assignee') ?? q.get('mentioned');
    const all = capy.issues.filter(i => q.has('assignee') ? i.assignees.some(a => a.id === who) : (i.mentions ?? []).includes(who));
    const from = Number(q.get('cursor')?.split(':')[1] ?? 0), limit = Number(q.get('limit'));
    return Response.json({ items: all.slice(from, from + limit).map(({ mentions, ...item }) => item), cursor: from + limit < all.length ? '0:' + (from + limit) : null });
  });
  return { seen, capy };
}
