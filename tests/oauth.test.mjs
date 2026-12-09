import test from 'node:test';
import assert from 'node:assert/strict';
import { environment } from './d1.mjs';
import { approve, call, ORIGIN, REDIRECT, registerClient, rpc, signIn, tokens } from './helpers.mjs';

test('publishes the discovery documents ChatGPT reads', async () => {
  const env = environment();
  const resource = await (await call(env, '/.well-known/oauth-protected-resource')).json();
  assert.deepEqual([resource.resource, resource.authorization_servers], [ORIGIN + '/mcp', [ORIGIN]]);
  const server = await (await call(env, '/.well-known/oauth-authorization-server')).json();
  assert.equal(server.issuer, ORIGIN);
  assert.deepEqual(server.code_challenge_methods_supported, ['S256']);
  assert.equal(server.authorization_response_iss_parameter_supported, true);
});

test('registers only clients that redirect to ChatGPT', async () => {
  const env = environment();
  for (const bad of ['https://evil.example/cb', 'https://chatgpt.com.evil.example/connector_platform_oauth_redirect', 'http://chatgpt.com/connector_platform_oauth_redirect', 'https://chatgpt.com/connector_platform_oauth_redirect?x=1', 'https://chatgpt.com/other']) {
    assert.equal((await registerClient(env, bad)).status, 400, bad);
  }
  assert.equal((await registerClient(env)).status, 201);
  assert.equal((await registerClient(env, 'https://chatgpt.com/connector/oauth/cb_123')).status, 201);
});

test('unused clients make room for new ones; clients in use are kept', async () => {
  const env = environment();
  const first = (await (await registerClient(env)).json()).client_id;
  for (let i = 0; i < 12; i++) assert.equal((await registerClient(env)).status, 201);
  const ids = env.DB.raw.prepare('SELECT id FROM oauth_clients').all().map(r => r.id);
  assert.equal(ids.length, 10);
  assert.equal(ids.includes(first), false, 'the oldest unused client was dropped');
  await env.DB.prepare('UPDATE oauth_clients SET created_at = 1').run();
  await registerClient(env);
  assert.equal(env.DB.raw.prepare('SELECT count(*) AS n FROM oauth_clients').get().n, 1, 'unused clients expire after ten minutes');
});

test('refuses registration only when every client slot is in use', async () => {
  const env = environment();
  for (let i = 0; i < 10; i++) {
    const id = (await (await registerClient(env)).json()).client_id;
    await env.DB.prepare("INSERT INTO oauth_tokens (hash, kind, client_id, grant_id, created_at, expires_at) VALUES (?, 'refresh', ?, 'g', 1, ?)").bind('h' + i, id, Date.now() + 60_000).run();
    await env.DB.prepare("INSERT OR IGNORE INTO oauth_grant_identities (grant_id,identity_id,approved_at) VALUES ('g','legacy',1)").run();
  }
  assert.equal((await registerClient(env)).status, 429);
});

test('an unknown client or redirect address is shown a page, never redirected', async () => {
  const env = environment();
  const { clientId } = await signIn(env);
  for (const query of ['client_id=nope&redirect_uri=' + encodeURIComponent(REDIRECT), 'client_id=' + clientId + '&redirect_uri=' + encodeURIComponent('https://evil.example/cb')]) {
    const response = await call(env, '/authorize?response_type=code&' + query);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Location'), null);
  }
});

test('nothing is issued until the owner approves the pairing code', async () => {
  const env = environment();
  const s = await signIn(env);
  const waiting = await call(env, '/authorize/continue?request=' + s.request, { headers: { Cookie: s.cookie } });
  assert.equal(waiting.status, 200);
  assert.match(await waiting.text(), /Pairing code/);
  await approve(env, s.pairing);
  const done = await call(env, '/authorize/continue?request=' + s.request, { headers: { Cookie: s.cookie } });
  assert.equal(done.status, 302);
  const location = new URL(done.headers.get('Location'));
  assert.equal(location.origin + location.pathname, REDIRECT);
  assert.deepEqual([location.searchParams.get('state'), location.searchParams.get('iss')], ['st-1', ORIGIN]);
  assert.ok(location.searchParams.get('code'));
});

test('an approval cannot be collected from another browser, or twice', async () => {
  const env = environment();
  const s = await signIn(env);
  await approve(env, s.pairing);
  const stranger = await call(env, '/authorize/continue?request=' + s.request, { headers: { Cookie: 'bridge_signin=' + 'x'.repeat(43) } });
  assert.equal(stranger.status, 200);
  assert.equal((await call(env, '/authorize/continue?request=' + s.request)).status, 200);
  assert.equal((await call(env, '/authorize/continue?request=' + s.request, { headers: { Cookie: s.cookie } })).status, 302);
  assert.equal((await call(env, '/authorize/continue?request=' + s.request, { headers: { Cookie: s.cookie } })).status, 200);
});

test('a sign-in request expires after ten minutes', async () => {
  const env = environment();
  const s = await signIn(env);
  await approve(env, s.pairing);
  await env.DB.prepare('UPDATE oauth_requests SET expires_at = 1').run();
  const late = await call(env, '/authorize/continue?request=' + s.request, { headers: { Cookie: s.cookie } });
  assert.equal(late.status, 200);
  assert.match(await late.text(), /expired/);
});

test('holds five pending sign-ins: the oldest unapproved one makes room, approved ones are kept', async () => {
  const env = environment();
  const started = [];
  for (let i = 0; i < 5; i++) started.push(await signIn(env));
  await signIn(env);
  const codes = env.DB.raw.prepare('SELECT pairing_code FROM oauth_requests').all().map(r => r.pairing_code);
  assert.equal(codes.length, 5);
  assert.equal(codes.includes(started[0].pairing), false);
  await env.DB.prepare('UPDATE oauth_requests SET approved = 1').run();
  const clientId = (await (await registerClient(env)).json()).client_id;
  const response = await call(env, '/authorize?' + new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: 'a'.repeat(43), code_challenge_method: 'S256' }));
  assert.equal(new URL(response.headers.get('Location')).searchParams.get('error'), 'temporarily_unavailable');
});

test('exchanges the code once, with the right verifier only', async () => {
  const env = environment();
  const good = await tokens(env);
  assert.equal(good.body.token_type, 'Bearer');
  assert.ok(good.body.access_token && good.body.refresh_token);
  const replay = await call(env, '/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code: good.code, code_verifier: good.verifier, client_id: good.clientId, redirect_uri: REDIRECT }) });
  assert.equal(replay.status, 400);

  const s = await signIn(env, 'w'.repeat(50));
  await approve(env, s.pairing);
  const code = new URL((await call(env, '/authorize/continue?request=' + s.request, { headers: { Cookie: s.cookie } })).headers.get('Location')).searchParams.get('code');
  const wrong = await call(env, '/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: 'z'.repeat(50), client_id: s.clientId, redirect_uri: REDIRECT }) });
  assert.equal((await wrong.json()).error, 'invalid_grant');
});

test('the MCP endpoint refuses callers without a live token and tells them where to sign in', async () => {
  const env = environment();
  const anonymous = await rpc(env, null, 'tools/list');
  assert.equal(anonymous.status, 401);
  assert.match(anonymous.headers.get('WWW-Authenticate'), /resource_metadata="https:\/\/bridge\.example\/\.well-known\/oauth-protected-resource"/);
  assert.equal((await rpc(env, 'A'.repeat(43), 'tools/list')).status, 401);
  const { body } = await tokens(env);
  assert.equal((await rpc(env, body.access_token, 'tools/list')).status, 200);
  await env.DB.prepare("UPDATE oauth_tokens SET expires_at = 1 WHERE kind = 'access'").run();
  assert.equal((await rpc(env, body.access_token, 'tools/list')).status, 401);
});

test('a refresh token works once and replaces the access token', async () => {
  const env = environment();
  const first = await tokens(env);
  const refresh = () => call(env, '/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: first.body.refresh_token, client_id: first.clientId }) });
  const renewed = await (await refresh()).json();
  assert.notEqual(renewed.access_token, first.body.access_token);
  assert.equal((await rpc(env, first.body.access_token, 'tools/list')).status, 401);
  assert.equal((await rpc(env, renewed.access_token, 'tools/list')).status, 200);
  assert.equal((await refresh()).status, 400);
});

test('does not store tokens, codes or the browser secret in readable form', async () => {
  const env = environment();
  const t = await tokens(env);
  const dump = JSON.stringify(['oauth_tokens', 'oauth_requests', 'oauth_clients'].map(name => env.DB.raw.prepare('SELECT * FROM ' + name).all()));
  for (const secret of [t.body.access_token, t.body.refresh_token, t.code, t.cookie.split('=')[1]]) assert.equal(dump.includes(secret), false);
});

test('code exchange races have one winner; concurrent refresh reuse revokes the winning family', async () => {
  const env = environment();
  const s = await signIn(env);
  await approve(env, s.pairing);
  const code = new URL((await call(env, '/authorize/continue?request=' + s.request, { headers: { Cookie: s.cookie } })).headers.get('Location')).searchParams.get('code');
  const exchange = () => call(env, '/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: s.verifier, client_id: s.clientId, redirect_uri: REDIRECT }) });
  const first = await Promise.all([exchange(), exchange(), exchange()]);
  assert.deepEqual(first.map(r => r.status).sort(), [200, 400, 400]);
  assert.equal(env.DB.raw.prepare('SELECT count(*) AS n FROM oauth_tokens').get().n, 2);
  const winner = await first.find(r => r.status === 200).json();
  const refresh = () => call(env, '/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: winner.refresh_token, client_id: s.clientId }) });
  const second = await Promise.all([refresh(), refresh(), refresh()]);
  assert.deepEqual(second.map(r => r.status).sort(), [200, 400, 400]);
  assert.equal(env.DB.raw.prepare('SELECT count(*) AS n FROM oauth_tokens').get().n, 0);
  const renewed = await second.find(r => r.status === 200).json();
  assert.equal((await rpc(env, renewed.access_token, 'tools/list')).status, 401, 'a losing refresh is a replay and revokes the family');
  assert.equal((await rpc(env, winner.access_token, 'tools/list')).status, 401);
});

test('a failed write during an exchange leaves the code and the refresh token usable', async t => {
  const env = environment();
  const s = await signIn(env);
  await approve(env, s.pairing);
  const code = new URL((await call(env, '/authorize/continue?request=' + s.request, { headers: { Cookie: s.cookie } })).headers.get('Location')).searchParams.get('code');
  const exchange = body => call(env, '/token', { method: 'POST', body: new URLSearchParams(body) });
  const byCode = { grant_type: 'authorization_code', code, code_verifier: s.verifier, client_id: s.clientId, redirect_uri: REDIRECT };
  const batch = env.DB.batch;
  env.DB.batch = async () => { throw new Error('storage unavailable'); };
  assert.equal((await exchange(byCode)).status, 503);
  env.DB.batch = batch;
  const issued = await (await exchange(byCode)).json();
  assert.ok(issued.refresh_token);
  const byRefresh = { grant_type: 'refresh_token', refresh_token: issued.refresh_token, client_id: s.clientId };
  env.DB.batch = async () => { throw new Error('storage unavailable'); };
  assert.equal((await exchange(byRefresh)).status, 503);
  env.DB.batch = batch;
  assert.equal((await rpc(env, issued.access_token, 'tools/list')).status, 200, 'the old access token still works');
  assert.equal((await exchange(byRefresh)).status, 200);
});

test('an exchange that committed still answers when the database fails straight afterwards', async () => {
  const env = environment();
  const s = await signIn(env);
  await approve(env, s.pairing);
  const code = new URL((await call(env, '/authorize/continue?request=' + s.request, { headers: { Cookie: s.cookie } })).headers.get('Location')).searchParams.get('code');
  const exchange = body => call(env, '/token', { method: 'POST', body: new URLSearchParams(body) });
  const { batch, prepare } = env.DB;
  const failAfterCommit = () => {
    env.DB.batch = async statements => {
      const results = await batch(statements);
      env.DB.prepare = () => { throw new Error('storage unavailable'); };
      return results;
    };
  };
  const restore = () => Object.assign(env.DB, { batch, prepare });

  failAfterCommit();
  const first = await exchange({ grant_type: 'authorization_code', code, code_verifier: s.verifier, client_id: s.clientId, redirect_uri: REDIRECT });
  restore();
  assert.equal(first.status, 200);
  const issued = await first.json();
  assert.equal((await rpc(env, issued.access_token, 'tools/list')).status, 200);

  const byRefresh = token => ({ grant_type: 'refresh_token', refresh_token: token, client_id: s.clientId });
  failAfterCommit();
  const second = await exchange(byRefresh(issued.refresh_token));
  restore();
  assert.equal(second.status, 200);
  const renewed = await second.json();
  assert.equal((await rpc(env, renewed.access_token, 'tools/list')).status, 200);
  assert.equal((await rpc(env, issued.access_token, 'tools/list')).status, 401);
  assert.equal((await exchange(byRefresh(issued.refresh_token))).status, 400);
  assert.equal((await exchange(byRefresh(renewed.refresh_token))).status, 400, 'replaying the old refresh revoked its descendants');
  assert.equal((await rpc(env, renewed.access_token, 'tools/list')).status, 401);
});

test('an exchange whose code or refresh token is spent before it commits is refused and writes nothing', async () => {
  const env = environment();
  const s = await signIn(env);
  await approve(env, s.pairing);
  const code = new URL((await call(env, '/authorize/continue?request=' + s.request, { headers: { Cookie: s.cookie } })).headers.get('Location')).searchParams.get('code');
  const exchange = body => call(env, '/token', { method: 'POST', body: new URLSearchParams(body) });
  const count = () => env.DB.raw.prepare('SELECT count(*) AS n FROM oauth_tokens').get().n;
  const { batch } = env.DB;
  const spendFirst = sql => { env.DB.batch = statements => { env.DB.raw.exec(sql); return batch(statements); }; };

  const byCode = { grant_type: 'authorization_code', code, code_verifier: s.verifier, client_id: s.clientId, redirect_uri: REDIRECT };
  const saved = env.DB.raw.prepare('SELECT * FROM oauth_requests WHERE code_hash IS NOT NULL').get();
  spendFirst('DELETE FROM oauth_requests WHERE code_hash IS NOT NULL');
  const late = await exchange(byCode);
  env.DB.batch = batch;
  assert.equal(late.status, 400);
  assert.equal((await late.json()).error, 'invalid_grant');
  assert.equal(count(), 0);

  const columns = Object.keys(saved);
  env.DB.raw.prepare('INSERT INTO oauth_requests (' + columns.join(', ') + ') VALUES (' + columns.map(() => '?').join(', ') + ')').run(...Object.values(saved));
  const issued = await (await exchange(byCode)).json();
  spendFirst("DELETE FROM oauth_tokens WHERE kind = 'refresh'");
  const lateRefresh = await exchange({ grant_type: 'refresh_token', refresh_token: issued.refresh_token, client_id: s.clientId });
  env.DB.batch = batch;
  assert.equal(lateRefresh.status, 400);
  assert.equal((await lateRefresh.json()).error, 'invalid_grant');
  assert.equal(count(), 1);
  assert.equal((await rpc(env, issued.access_token, 'tools/list')).status, 200, 'the loser does not retire the access token');
});

test('refuses oversized bodies before parsing them', async () => {
  const env = environment();
  const { body } = await tokens(env);
  const big = 'x'.repeat(70_000);
  assert.equal((await call(env, '/register', { method: 'POST', body: JSON.stringify({ redirect_uris: [REDIRECT], pad: big }) })).status, 400);
  assert.equal((await call(env, '/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: big }) })).status, 413);
  const mcp = await call(env, '/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + body.access_token, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { pad: 'x'.repeat(1_600_000) } }) });
  assert.equal(mcp.status, 413);
});
