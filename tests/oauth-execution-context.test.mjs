import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/worker.mjs';
import { environment } from './d1.mjs';
import { ORIGIN, REDIRECT, challengeFor, tokens } from './helpers.mjs';

function executionContext() {
  const pending = [];
  const ctx = Object.freeze({ waitUntil(promise) { pending.push(Promise.resolve(promise)); },
    passThroughOnException() {}, props: Object.freeze({}) });
  return { ctx, pending };
}

// Production always supplies ExecutionContext. The original test helper omitted it, hiding
// a dispatcher regression that accidentally passed this object as OAuth's numeric clock.
test('OAuth registration, approval, code exchange and refresh work through the real three-argument Worker entry point', async t => {
  const env = environment(), { ctx, pending } = executionContext();
  Object.assign(env, { ACCESS_TEAM_DOMAIN: 'https://execution-context.cloudflareaccess.com',
    ACCESS_AUD: 'context-fixture-audience', OWNER_EMAIL: 'owner@example.com' });
  const key = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  const published = { ...await crypto.subtle.exportKey('jwk', key.publicKey), kid: 'context-fixture-key' };
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(String(url), env.ACCESS_TEAM_DOMAIN + '/cdn-cgi/access/certs');
    return Response.json({ keys: [published] });
  });
  const encoded = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const seconds = Math.floor(Date.now() / 1000);
  const signed = encoded({ alg: 'RS256', kid: published.kid }) + '.' + encoded({
    iss: env.ACCESS_TEAM_DOMAIN, aud: [env.ACCESS_AUD], email: env.OWNER_EMAIL,
    iat: seconds, nbf: seconds, exp: seconds + 300 });
  const jwt = signed + '.' + Buffer.from(await crypto.subtle.sign('RSASSA-PKCS1-v1_5',
    key.privateKey, new TextEncoder().encode(signed))).toString('base64url');
  const request = (path, init = {}) => worker.fetch(new Request(ORIGIN + path, init), env, ctx);
  const post = (path, values) => request(path, { method: 'POST', body: new URLSearchParams(values) });
  const registered = await request('/register', { method: 'POST', body: JSON.stringify({ redirect_uris: [REDIRECT] }) });
  assert.equal(registered.status, 201);
  const clientId = (await registered.json()).client_id, verifier = 'v'.repeat(50);
  const query = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT,
    code_challenge: challengeFor(verifier), code_challenge_method: 'S256', resource: ORIGIN + '/mcp' });
  const started = await request('/authorize?' + query);
  assert.equal(started.status, 200);
  const cookie = started.headers.get('Set-Cookie').split(';')[0];
  const html = await started.text(), requestId = /request=([A-Za-z0-9_-]+)/.exec(html)[1];
  const row = env.DB.raw.prepare('SELECT created_at, expires_at FROM oauth_requests WHERE id=?').get(requestId);
  assert.equal(typeof row.created_at, 'number');
  assert.ok(row.expires_at > row.created_at);
  const ownerHeaders = { 'Cf-Access-Jwt-Assertion': jwt, Origin: ORIGIN };
  assert.equal((await request('/approve', { headers: ownerHeaders })).status, 200);
  const pairing = /<strong>([A-Z2-9]{4})-([A-Z2-9]{4})<\/strong>/.exec(html).slice(1).join('');
  const review = await request('/approve', { method: 'POST', headers: ownerHeaders,
    body: new URLSearchParams({ code: pairing }) });
  assert.equal(review.status, 200);
  assert.equal(env.DB.raw.prepare('SELECT approved FROM oauth_requests WHERE id=?').get(requestId).approved, 0);
  const confirm = /name="confirm" value="([^"]+)"/.exec(await review.text())[1];
  const approval = await request('/approve', { method: 'POST', headers: ownerHeaders,
    body: new URLSearchParams({ code: pairing, confirm }) });
  assert.equal(approval.status, 200);
  assert.equal(env.DB.raw.prepare('SELECT approved FROM oauth_requests WHERE id=?').get(requestId).approved, 1);
  const redirected = await request('/authorize/continue?request=' + requestId, { headers: { Cookie: cookie } });
  assert.equal(redirected.status, 302);
  const code = new URL(redirected.headers.get('Location')).searchParams.get('code');
  const exchanged = await post('/token', { grant_type: 'authorization_code', code, code_verifier: verifier,
    client_id: clientId, redirect_uri: REDIRECT });
  assert.equal(exchanged.status, 200);
  const first = await exchanged.json();
  const renewal = () => post('/token', { grant_type: 'refresh_token', client_id: clientId, refresh_token: first.refresh_token });
  const renewed = await renewal();
  assert.equal(renewed.status, 200);
  const second = await renewed.json();
  assert.notEqual(first.refresh_token, second.refresh_token);
  assert.equal(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM oauth_tokens').get().n, 2);
  assert.equal(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM oauth_spent_refresh').get().n, 1);
  assert.equal((await renewal()).status, 400, 'a spent refresh still fails');
  assert.equal(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM oauth_tokens').get().n, 0, 'same-client replay still revokes descendants');
  assert.equal(pending.length, 0, 'OAuth never treats ExecutionContext as a clock or background job');
});

test('the MCP route still receives ExecutionContext for bounded crew maintenance', async () => {
  const env = { ...environment(), DOT_ROUTING_ENABLED: 'true' }, first = await tokens(env);
  const { ctx, pending } = executionContext();
  const protocol = '2026-07-28';
  const response = await worker.fetch(new Request(ORIGIN + '/mcp', { method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
      Authorization: 'Bearer ' + first.body.access_token, 'mcp-protocol-version': protocol,
      'mcp-method': 'tools/call', 'mcp-name': 'bridge_worker_register' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      name: 'bridge_worker_register', arguments: { name: 'Execution context fixture' },
      _meta: { 'io.modelcontextprotocol/protocolVersion': protocol,
        'io.modelcontextprotocol/clientCapabilities': {},
        'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' } },
    } }),
  }), env, ctx);
  assert.equal(response.status, 200);
  assert.notEqual((await response.json()).result?.isError, true);
  assert.equal(pending.length, 1, 'MCP receives the context and schedules its maintenance');
  await Promise.all(pending);
  assert.equal(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM crew_workers').get().n, 1);
});
