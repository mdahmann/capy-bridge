// Which client apps may sign in: ChatGPT and Claude by default, others only at addresses the operator lists.
import test from 'node:test';
import assert from 'node:assert/strict';
import { environment } from './d1.mjs';
import { approve, call, CALLBACK, challengeFor, ORIGIN, REDIRECT, rpc, SECRET } from './helpers.mjs';

const CLAUDE = 'https://claude.ai/api/mcp/auth_callback';
const HOSTED = 'https://client.example/oauth/callback';
const DESKTOP = 'http://127.0.0.1:53682/callback';
const register = (env, uris) => call(env, '/register', { method: 'POST', body: JSON.stringify({ redirect_uris: uris }) });

async function start(env, redirect) {
  const registered = await register(env, [redirect]);
  if (registered.status !== 201) return { status: registered.status };
  const client = (await registered.json()).client_id, verifier = 'multi-client-verifier-'.repeat(3);
  const started = await call(env, '/authorize?' + new URLSearchParams({ response_type: 'code', client_id: client,
    redirect_uri: redirect, state: 'test', code_challenge: challengeFor(verifier), code_challenge_method: 'S256', resource: ORIGIN + '/mcp' }));
  const html = await started.text();
  return { status: 201, client, verifier, cookie: started.headers.get('Set-Cookie')?.split(';')[0],
    pairing: /<strong>([A-Z2-9]{4})-([A-Z2-9]{4})<\/strong>/.exec(html)?.slice(1).join(''), request: /request=([A-Za-z0-9_-]+)/.exec(html)?.[1] };
}

async function signIn(env, redirect) {
  const s = await start(env, redirect);
  assert.equal(s.status, 201, redirect);
  await approve(env, s.pairing);
  const redirected = await call(env, '/authorize/continue?request=' + s.request, { headers: { Cookie: s.cookie } });
  const destination = new URL(redirected.headers.get('Location'));
  assert.equal(destination.origin + destination.pathname, redirect);
  const exchanged = await call(env, '/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code',
    code: destination.searchParams.get('code'), code_verifier: s.verifier, client_id: s.client, redirect_uri: redirect }) });
  assert.equal(exchanged.status, 200);
  return (await exchanged.json()).access_token;
}

async function post(env, access, method, params = {}, origin) {
  const response = await call(env, '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream', Authorization: 'Bearer ' + access, ...(origin === undefined ? {} : { Origin: origin }) },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const text = await response.text();
  const payload = response.headers.get('Content-Type')?.startsWith('text/event-stream')
    ? text.split('\n').find(line => line.startsWith('data: '))?.slice(6) : text;
  return { status: response.status, body: JSON.parse(payload) };
}

test('ChatGPT and Claude sign in with no setting, and each is still approved by the owner', async () => {
  const env = environment();
  assert.equal(env.OAUTH_CLIENTS, undefined);
  assert.equal(env.OAUTH_REDIRECT_URIS, undefined);
  for (const redirect of [REDIRECT, CLAUDE]) {
    const pending = await start(env, redirect);
    assert.equal(pending.status, 201, redirect);
    const waiting = await call(env, '/authorize/continue?request=' + pending.request, { headers: { Cookie: pending.cookie } });
    assert.equal(waiting.headers.get('Location'), null, 'no code is issued before the owner approves the pairing code');
    assert.equal(env.DB.raw.prepare('SELECT count(*) AS n FROM oauth_tokens').get().n, 0);
  }
  const chatgpt = await signIn(environment(), REDIRECT);
  assert.ok(chatgpt);
  const claudeEnv = environment(), claude = await signIn(claudeEnv, CLAUDE);
  assert.equal((await post(claudeEnv, claude, 'tools/list')).status, 200);
});

test('an address the operator did not list is refused at registration, with or without a setting', async () => {
  const env = environment();
  for (const uri of [HOSTED, DESKTOP, 'http://localhost:8080/callback', 'https://claude.ai.evil.example/api/mcp/auth_callback',
    'cursor://anysphere.cursor-mcp/oauth/callback', 'https://client.example/oauth/callback/extra']) {
    assert.equal((await register(env, [uri])).status, 400, uri);
  }
  env.OAUTH_REDIRECT_URIS = HOSTED;
  for (const uri of ['https://client.example/oauth/other', 'https://client.example:8443/oauth/callback', 'http://client.example/oauth/callback',
    'https://sub.client.example/oauth/callback', HOSTED + '?next=1', HOSTED + '#x', 'https://user@client.example/oauth/callback', DESKTOP]) {
    assert.equal((await register(env, [uri])).status, 400, uri);
  }
  assert.equal(env.DB.raw.prepare('SELECT count(*) AS n FROM oauth_clients').get().n, 0);
});

test('an opted-in hosted client signs in after owner approval and gets tools without events', async () => {
  const env = { ...environment(), OAUTH_REDIRECT_URIS: HOSTED };
  const access = await signIn(env, HOSTED);
  const initialized = await post(env, access, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'ChatGPT', version: 'spoofed-label' } });
  assert.ok(initialized.body.result.capabilities.tools);
  assert.equal(initialized.body.result.capabilities.events, undefined);
  const tools = await post(env, access, 'tools/list');
  assert.ok(tools.body.result.tools.some(tool => tool.name === 'capy_thread_get'));
  assert.deepEqual((await rpc(env, access, 'tools/list')).body.result.tools.map(tool => tool.name), tools.body.result.tools.map(tool => tool.name));
  assert.ok((await post(env, access, 'events/list')).body.error);
  assert.ok((await rpc(env, access, 'events/list')).body.error);
  const subscribed = await rpc(env, access, 'events/subscribe', { name: 'capy.issue.activity', arguments: { target: env.TARGET, scope: ['capy:accessible-projects'] },
    delivery: { mode: 'webhook', url: CALLBACK, secret: SECRET } });
  assert.ok(subscribed.body.error, 'an operator-listed client cannot subscribe to wakes');
  assert.equal(env.DB.raw.prepare('SELECT count(*) AS n FROM subscriptions').get().n, 0);
  for (const origin of ['https://client.example', 'https://chatgpt.com', 'https://claude.ai', 'null']) {
    assert.equal((await post(env, access, 'tools/list', {}, origin)).status, 403, origin);
  }
});

test('an opted-in loopback address admits a desktop client on any port, and only that path', async () => {
  const env = { ...environment(), OAUTH_REDIRECT_URIS: 'http://127.0.0.1/callback' };
  for (const uri of ['http://127.0.0.1:53682/other', 'http://localhost:53682/callback', 'https://127.0.0.1:53682/callback',
    'http://127.0.0.1.evil.example:53682/callback', 'http://10.0.0.5:53682/callback']) {
    assert.equal((await register(env, [uri])).status, 400, uri);
  }
  const access = await signIn(env, DESKTOP);
  assert.equal((await post(env, access, 'tools/list')).status, 200);
  assert.equal((await register(env, ['http://127.0.0.1:40001/callback'])).status, 201);
  assert.equal((await register(env, [DESKTOP, REDIRECT])).status, 400, 'a registration cannot mix a listed address with a built-in app');
});

test('a setting that cannot be trusted admits no client at all', async () => {
  for (const value of ['https://*.client.example/cb', 'http://client.example/cb', 'https://client.example:8443/cb', 'http://127.0.0.1:53682/callback',
    'https://client.example/cb?x=1', 'https://user@client.example/cb', 'not a url', 'https://chatgpt.com/anything', 'https://evil.claude.ai/api/mcp/auth_callback',
    'custom-scheme://callback', 'https://192.0.2.7/cb', 'https://intranet/cb', 'http://[::1]:8000/cb', Array.from({ length: 9 }, (_, i) => 'https://c' + i + '.example/cb').join(',')]) {
    const env = { ...environment(), OAUTH_REDIRECT_URIS: value };
    for (const uri of [REDIRECT, CLAUDE, HOSTED]) assert.equal((await register(env, [uri])).status, 400, value + ' -> ' + uri);
  }
});

test('removing a listed address stops its connection, and OAUTH_CLIENTS still narrows the built-in apps', async () => {
  const env = { ...environment(), OAUTH_REDIRECT_URIS: HOSTED };
  const access = await signIn(env, HOSTED);
  assert.equal((await post(env, access, 'tools/list')).status, 200);
  env.OAUTH_REDIRECT_URIS = 'https://elsewhere.example/cb';
  assert.equal((await post(env, access, 'tools/list')).status, 401);
  env.OAUTH_REDIRECT_URIS = HOSTED;
  assert.equal((await post(env, access, 'tools/list')).status, 200);
  env.OAUTH_CLIENTS = 'claude';
  assert.equal((await register(env, [REDIRECT])).status, 400);
  assert.equal((await register(env, [CLAUDE])).status, 201);
  assert.equal((await register(env, [HOSTED])).status, 201);
});
