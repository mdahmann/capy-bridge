import test from 'node:test';
import assert from 'node:assert/strict';
import { environment } from './d1.mjs';
import { approve, call, challengeFor, ORIGIN, REDIRECT, rpc, tokens } from './helpers.mjs';

const CLAUDE = 'https://claude.ai/api/mcp/auth_callback';
const register = (env, uris) => call(env, '/register', { method: 'POST', body: JSON.stringify({ redirect_uris: uris }) });

async function claudeTokens(env) {
  const registered = await register(env, [CLAUDE]);
  assert.equal(registered.status, 201);
  const client = (await registered.json()).client_id, verifier = 'claude-test-verifier-'.repeat(3);
  const started = await call(env, '/authorize?' + new URLSearchParams({ response_type: 'code', client_id: client,
    redirect_uri: CLAUDE, state: 'test', code_challenge: challengeFor(verifier), code_challenge_method: 'S256', resource: ORIGIN + '/mcp' }));
  const cookie = started.headers.get('Set-Cookie').split(';')[0], html = await started.text();
  const pairing = /<strong>([A-Z2-9]{4})-([A-Z2-9]{4})<\/strong>/.exec(html).slice(1).join('');
  const request = /request=([A-Za-z0-9_-]+)/.exec(html)[1];
  await approve(env, pairing);
  const redirected = await call(env, '/authorize/continue?request=' + request, { headers: { Cookie: cookie } });
  const destination = new URL(redirected.headers.get('Location'));
  assert.equal(destination.origin + destination.pathname, CLAUDE);
  const exchanged = await call(env, '/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code',
    code: destination.searchParams.get('code'), code_verifier: verifier, client_id: client, redirect_uri: CLAUDE }) });
  assert.equal(exchanged.status, 200);
  return (await exchanged.json()).access_token;
}

async function legacy(env, access, method, params = {}, origin) {
  const response = await call(env, '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream', Authorization: 'Bearer ' + access, ...(origin === undefined ? {} : { Origin: origin }) },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const text = await response.text();
  const payload = response.headers.get('Content-Type')?.startsWith('text/event-stream')
    ? text.split('\n').find(line => line.startsWith('data: '))?.slice(6) : text;
  return { status: response.status, body: JSON.parse(payload) };
}

test('a client app can be switched off and registration never mixes their redirects', async () => {
  const env = environment();
  env.OAUTH_CLIENTS = 'chatgpt';
  assert.equal((await register(env, [CLAUDE])).status, 400);
  env.OAUTH_CLIENTS = 'chatgpt,claude';
  assert.equal((await register(env, [CLAUDE, REDIRECT])).status, 400);
  assert.equal(env.DB.raw.prepare('SELECT count(*) AS n FROM oauth_clients').get().n, 0);
  for (const uri of [CLAUDE + '?x=1', CLAUDE + '#x', 'https://user@claude.ai/api/mcp/auth_callback',
    'https://claude.ai:8443/api/mcp/auth_callback', 'https://claude.ai.evil.example/api/mcp/auth_callback',
    'http://localhost:3000/callback', 'http://claude.ai/api/mcp/auth_callback']) {
    assert.equal((await register(env, [uri])).status, 400, uri);
  }
  assert.equal((await register(env, [CLAUDE])).status, 201);
  env.OAUTH_CLIENTS = 'chatgpt,typo';
  assert.equal((await register(env, [REDIRECT])).status, 400);
});

test('Claude uses OAuth and ordinary tools in both protocol eras, with no OpenAI events', async () => {
  const env = { ...environment(), OAUTH_CLIENTS: 'chatgpt,claude', DOT_ROUTING_ENABLED: 'true' };
  const access = await claudeTokens(env);
  const initialized = await legacy(env, access, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'ChatGPT', version: 'spoofed-label' } });
  assert.equal(initialized.status, 200);
  assert.ok(initialized.body.result.capabilities.tools);
  assert.equal(initialized.body.result.capabilities.events, undefined);
  const oldTools = await legacy(env, access, 'tools/list');
  assert.ok(oldTools.body.result.tools.some(tool => tool.name === 'capy_thread_get'));
  const newTools = await rpc(env, access, 'tools/list');
  assert.deepEqual(newTools.body.result.tools.map(tool => tool.name), oldTools.body.result.tools.map(tool => tool.name));
  const result = await legacy(env, access, 'tools/call', { name: 'bridge_worker_list', arguments: {} });
  assert.deepEqual(result.body.result.structuredContent, { workers: [] });
  assert.ok((await legacy(env, access, 'events/list')).body.error);
  assert.ok((await rpc(env, access, 'events/list')).body.error);
});

test('disabling a client also stops its existing MCP connection', async () => {
  const env = { ...environment(), OAUTH_CLIENTS: 'chatgpt,claude' };
  const access = await claudeTokens(env);
  assert.equal((await legacy(env, access, 'tools/list')).status, 200);
  env.OAUTH_CLIENTS = 'chatgpt';
  assert.equal((await legacy(env, access, 'tools/list')).status, 401);
  assert.ok(env.DB.raw.prepare('SELECT count(*) AS n FROM oauth_tokens').get().n > 0, 'test checks policy, not token deletion');
});

test('MCP rejects untrusted browser Origins and keeps ChatGPT protocol policy', async () => {
  const env = environment(), access = (await tokens(env)).body.access_token;
  for (const origin of ['null', 'http://chatgpt.com', 'https://chatgpt.com:444', 'https://claude.ai', 'https://evil.example']) {
    assert.equal((await legacy(env, access, 'tools/list', {}, origin)).status, 403, origin);
  }
  const incompatible = await legacy(env, access, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'Claude', version: 'spoofed-label' } });
  assert.ok(incompatible.body.error, 'caller-controlled name must not enable another client protocol profile');
  assert.equal((await rpc(env, access, 'tools/list')).status, 200);
});
