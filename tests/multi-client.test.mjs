// Which client apps may sign in: ChatGPT by default, Claude when named, others only at addresses the operator lists.
import test from 'node:test';
import assert from 'node:assert/strict';
import { environment } from './d1.mjs';
import { approve, call, CALLBACK, continueSignIn, exchangeCode, legacyRpc, REDIRECT, registerClient, rpc, SECRET, signIn, tokens } from './helpers.mjs';

const CLAUDE = 'https://claude.ai/api/mcp/auth_callback';
const HOSTED = 'https://client.example/oauth/callback';
const DESKTOP = 'http://127.0.0.1:53682/callback';
const VERIFIER = 'multi-client-verifier-'.repeat(3);
const refreshWith = (env, client, refresh) => call(env, '/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token',
  refresh_token: refresh, client_id: client }) });

const accessFor = async (env, redirect) => (await tokens(env, VERIFIER, redirect, 'test')).body.access_token;

test('with no setting only ChatGPT signs in; Claude signs in once named; each is approved by the owner first', async () => {
  const env = environment();
  assert.equal(env.OAUTH_CLIENTS, undefined);
  assert.equal(env.OAUTH_REDIRECT_URIS, undefined);
  assert.equal((await registerClient(env, CLAUDE)).status, 400, 'Claude is not admitted unless named');
  for (const blank of ['', ' ', ',']) assert.equal((await registerClient({ ...environment(), OAUTH_CLIENTS: blank }, CLAUDE)).status, 400, 'blank setting');
  env.OAUTH_CLIENTS = 'chatgpt,claude';
  for (const redirect of [REDIRECT, CLAUDE]) {
    const pending = await signIn(env, VERIFIER, redirect, 'test');
    assert.equal((await continueSignIn(env, pending)).headers.get('Location'), null, 'no code is issued before the owner approves the pairing code');
    assert.equal(env.DB.raw.prepare('SELECT count(*) AS n FROM oauth_tokens').get().n, 0);
  }
  assert.ok(await accessFor(environment(), REDIRECT));
  const claudeEnv = { ...environment(), OAUTH_CLIENTS: 'chatgpt,claude' }, claude = await accessFor(claudeEnv, CLAUDE);
  assert.equal((await legacyRpc(claudeEnv, claude, 'tools/list')).status, 200);
});

test('an address the operator did not list is refused at registration, with or without a setting', async () => {
  const env = environment();
  for (const uri of [HOSTED, DESKTOP, 'http://localhost:8080/callback', 'https://claude.ai.evil.example/api/mcp/auth_callback',
    'cursor://anysphere.cursor-mcp/oauth/callback', 'https://client.example/oauth/callback/extra']) {
    assert.equal((await registerClient(env, uri)).status, 400, uri);
  }
  env.OAUTH_REDIRECT_URIS = HOSTED;
  for (const uri of ['https://client.example/oauth/other', 'https://client.example:8443/oauth/callback', 'http://client.example/oauth/callback',
    'https://sub.client.example/oauth/callback', HOSTED + '?next=1', HOSTED + '#x', 'https://user@client.example/oauth/callback', DESKTOP]) {
    assert.equal((await registerClient(env, uri)).status, 400, uri);
  }
  assert.equal(env.DB.raw.prepare('SELECT count(*) AS n FROM oauth_clients').get().n, 0);
});

test('an opted-in hosted client signs in after owner approval and gets tools without events', async () => {
  const env = { ...environment(), OAUTH_REDIRECT_URIS: HOSTED };
  const access = await accessFor(env, HOSTED);
  const initialized = await legacyRpc(env, access, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'ChatGPT', version: 'spoofed-label' } });
  assert.ok(initialized.body.result.capabilities.tools);
  assert.equal(initialized.body.result.capabilities.events, undefined);
  const tools = await legacyRpc(env, access, 'tools/list');
  assert.ok(tools.body.result.tools.some(tool => tool.name === 'capy_thread_get'));
  assert.deepEqual((await rpc(env, access, 'tools/list')).body.result.tools.map(tool => tool.name), tools.body.result.tools.map(tool => tool.name));
  assert.ok((await legacyRpc(env, access, 'events/list')).body.error);
  assert.ok((await rpc(env, access, 'events/list')).body.error);
  const subscribed = await rpc(env, access, 'events/subscribe', { name: 'capy.issue.activity', arguments: { target: env.TARGET, scope: ['capy:accessible-projects'] },
    delivery: { mode: 'webhook', url: CALLBACK, secret: SECRET } });
  assert.ok(subscribed.body.error, 'an operator-listed client cannot subscribe to wakes');
  assert.equal(env.DB.raw.prepare('SELECT count(*) AS n FROM subscriptions').get().n, 0);
  for (const origin of ['https://client.example', 'https://chatgpt.com', 'https://claude.ai', 'null']) {
    assert.equal((await legacyRpc(env, access, 'tools/list', {}, origin)).status, 403, origin);
  }
});

test('an opted-in loopback address admits a desktop client on any port, and only that path', async () => {
  const env = { ...environment(), OAUTH_REDIRECT_URIS: 'http://127.0.0.1/callback' };
  for (const uri of ['http://127.0.0.1:53682/other', 'http://localhost:53682/callback', 'https://127.0.0.1:53682/callback', 'http://127.0.0.1:0/callback', 'http://[::1]:53682/callback',
    'http://127.0.0.1.evil.example:53682/callback', 'http://10.0.0.5:53682/callback']) {
    assert.equal((await registerClient(env, uri)).status, 400, uri);
  }
  const access = await accessFor(env, DESKTOP);
  assert.equal((await legacyRpc(env, access, 'tools/list')).status, 200);
  assert.equal((await registerClient(env, 'http://127.0.0.1:40001/callback')).status, 201);
  assert.equal((await registerClient(env, DESKTOP, REDIRECT)).status, 400, 'a registration cannot mix a listed address with a built-in app');
});

test('a setting that cannot be trusted admits no client at all', async () => {
  for (const value of ['https://*.client.example/cb', 'http://client.example/cb', 'https://client.example:8443/cb', 'http://127.0.0.1:53682/callback',
    'https://client.example/cb?x=1', 'https://user@client.example/cb', 'not a url', 'https://chatgpt.com/anything', 'https://evil.claude.ai/api/mcp/auth_callback',
    'custom-scheme://callback', 'http://localhost/callback', 'https://192.0.2.7/cb', 'https://intranet/cb', 'http://[::1]:8000/cb', Array.from({ length: 9 }, (_, i) => 'https://c' + i + '.example/cb').join(',')]) {
    const env = { ...environment(), OAUTH_REDIRECT_URIS: value };
    for (const uri of [REDIRECT, CLAUDE, HOSTED]) assert.equal((await registerClient(env, uri)).status, 400, value + ' -> ' + uri);
  }
});

test('removing a client app or address stops sign-in, codes, tokens and tool access, and restoring it resumes them', async () => {
  for (const [redirect, on, off] of [[HOSTED, { OAUTH_REDIRECT_URIS: HOSTED }, { OAUTH_REDIRECT_URIS: 'https://elsewhere.example/cb' }],
    [CLAUDE, { OAUTH_CLIENTS: 'chatgpt,claude' }, { OAUTH_CLIENTS: 'chatgpt' }]]) {
    const env = { ...environment(), ...on };
    // Removed while a sign-in is pending and already approved: no code.
    const pending = await signIn(env, VERIFIER, redirect, 'test');
    await approve(env, pending.pairing);
    Object.assign(env, off);
    const stopped = await continueSignIn(env, pending);
    assert.equal(stopped.headers.get('Location'), null, redirect + ': no code after removal');
    assert.equal(env.DB.raw.prepare('SELECT count(*) AS n FROM oauth_requests WHERE code_hash IS NOT NULL').get().n, 0);
    // Removed after the code was issued: the code buys no token.
    Object.assign(env, on);
    const code = new URL((await continueSignIn(env, pending)).headers.get('Location')).searchParams.get('code');
    Object.assign(env, off);
    assert.equal((await exchangeCode(env, pending, code)).status, 400, redirect + ': no token after removal');
    assert.equal(env.DB.raw.prepare('SELECT count(*) AS n FROM oauth_tokens').get().n, 0);
    // Removed after connecting: no tool access and no refresh. The refresh token is neither spent nor revoked.
    Object.assign(env, on);
    const { clientId, body: live } = await tokens(env, VERIFIER, redirect, 'test');
    assert.equal((await legacyRpc(env, live.access_token, 'tools/list')).status, 200);
    Object.assign(env, off);
    assert.equal((await legacyRpc(env, live.access_token, 'tools/list')).status, 401);
    assert.ok(env.DB.raw.prepare('SELECT count(*) AS n FROM oauth_tokens').get().n > 0, 'test checks policy, not token deletion');
    const refused = await refreshWith(env, clientId, live.refresh_token);
    assert.equal(refused.status, 400);
    assert.deepEqual(await refused.json(), { error: 'invalid_grant' });
    assert.equal((await registerClient(env, redirect)).status, 400);
    assert.equal(env.DB.raw.prepare('SELECT count(*) AS n FROM oauth_spent_refresh').get().n, 0);
    // Restored: the same connection works again without a new approval. Switching off is a pause, not revocation.
    Object.assign(env, on);
    assert.equal((await legacyRpc(env, live.access_token, 'tools/list')).status, 200);
    const renewed = await refreshWith(env, clientId, live.refresh_token);
    assert.equal(renewed.status, 200);
    assert.equal((await legacyRpc(env, (await renewed.json()).access_token, 'tools/list')).status, 200);
  }
});

test('OAUTH_CLIENTS still narrows the built-in apps alongside listed addresses', async () => {
  const env = { ...environment(), OAUTH_REDIRECT_URIS: HOSTED, OAUTH_CLIENTS: 'claude' };
  assert.equal((await registerClient(env, REDIRECT)).status, 400);
  assert.equal((await registerClient(env, CLAUDE)).status, 201);
  assert.equal((await registerClient(env, HOSTED)).status, 201);
});

test('only ChatGPT may change the thread watch list; other clients can read it', async () => {
  const names = async (env, access) => (await legacyRpc(env, access, 'tools/list')).body.result.tools.map(tool => tool.name);
  const call2 = (env, access, name) => legacyRpc(env, access, 'tools/call', { name, arguments: name === 'bridge_thread_watch_list' ? {} : { thread_id: 'thread_one' } });
  for (const [redirect, settings] of [[CLAUDE, { OAUTH_CLIENTS: 'chatgpt,claude' }], [HOSTED, { OAUTH_REDIRECT_URIS: HOSTED }]]) {
    const env = { ...environment(), ...settings }, access = await accessFor(env, redirect), listed = await names(env, access);
    assert.ok(listed.includes('bridge_thread_watch_list') && listed.includes('bridge_status'), redirect);
    for (const name of ['bridge_thread_watch_add', 'bridge_thread_watch_remove']) {
      assert.ok(!listed.includes(name), redirect + ' ' + name);
      const refused = await call2(env, access, name);
      assert.equal(refused.body.error?.data?.reason, 'unknown_tool', redirect + ' ' + name);
    }
    assert.equal(env.DB.raw.prepare('SELECT count(*) AS n FROM watches').get().n, 0);
  }
  const env = environment(), listed = (await rpc(env, await accessFor(env, REDIRECT), 'tools/list')).body.result.tools.map(tool => tool.name);
  for (const name of ['bridge_thread_watch_list', 'bridge_thread_watch_add', 'bridge_thread_watch_remove']) assert.ok(listed.includes(name), name);
});
