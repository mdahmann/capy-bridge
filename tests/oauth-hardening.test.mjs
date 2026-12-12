import test from 'node:test';
import assert from 'node:assert/strict';
import { environment } from './d1.mjs';
import { call, REDIRECT, registerClient, rpc, tokens } from './helpers.mjs';
import { sha256hex } from '../src/crypto.mjs';

const refresh = (env, clientId, value) => call(env, '/token', { method: 'POST',
  body: new URLSearchParams({ grant_type: 'refresh_token', client_id: clientId, refresh_token: value }) });
const count = (env, table) => env.DB.raw.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
const startAuthorization = (env, clientId) => call(env, '/authorize?' + new URLSearchParams({
  response_type: 'code', client_id: clientId, redirect_uri: REDIRECT,
  code_challenge_method: 'S256', code_challenge: 'a'.repeat(43),
}));

function clientFixture(env, id, created = Date.now()) {
  env.DB.raw.prepare('INSERT INTO oauth_clients (id, redirect_uris, created_at) VALUES (?, ?, ?)')
    .run(id, JSON.stringify([REDIRECT]), created);
}

function requestFixture(env, id, clientId, { approved = 0, created = Date.now(), expires = Date.now() + 60_000 } = {}) {
  env.DB.raw.prepare(`INSERT INTO oauth_requests
    (id,browser_hash,pairing_code,client_id,redirect_uri,code_challenge,approved,created_at,expires_at)
    VALUES (?, 'fixture-browser-hash', ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, 'pair-' + id, clientId, REDIRECT, 'a'.repeat(43), approved, created, expires);
}

test('concurrent public registrations never exceed the ten-client cap', async () => {
  const env = environment();
  const replies = await Promise.all(Array.from({ length: 30 }, () => registerClient(env)));
  assert.ok(replies.every(reply => reply.status === 201));
  assert.equal(count(env, 'oauth_clients'), 10);
});

test('registration does not evict clients holding tokens or pending authorization requests', async () => {
  const env = environment(), now = Date.now();
  for (let i = 0; i < 10; i++) {
    const id = 'held-' + i;
    clientFixture(env, id, 1);
    if (i < 5) {
      env.DB.raw.prepare(`INSERT INTO oauth_tokens
        (hash,kind,client_id,grant_id,created_at,expires_at) VALUES (?, 'refresh', ?, ?, ?, ?)`)
        .run('hash-' + i, id, 'grant-' + i, now, now + 60_000);
      env.DB.raw.prepare("INSERT INTO oauth_grant_identities (grant_id,identity_id,approved_at) VALUES (?,'legacy',?)").run('grant-' + i, now);
    }
    else requestFixture(env, 'request-' + i, id);
  }
  const before = env.DB.raw.prepare('SELECT * FROM oauth_clients ORDER BY id').all();
  const replies = await Promise.all(Array.from({ length: 12 }, () => registerClient(env)));
  assert.ok(replies.every(reply => reply.status === 429));
  assert.deepEqual(env.DB.raw.prepare('SELECT * FROM oauth_clients ORDER BY id').all(), before);
});

test('registration recovers after ten approved connections expire without cron', async t => {
  const env = environment();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (let i = 0; i < 10; i++) await tokens(env);
  now += 31 * 24 * 60 * 60_000;
  assert.equal(count(env, 'oauth_clients'), 10);
  assert.equal(env.DB.raw.prepare('SELECT count(*) n FROM oauth_tokens WHERE expires_at > ?').get(now).n, 0);
  assert.equal((await registerClient(env)).status, 201);
});

test('concurrent registrations reclaim expired request and token slots but preserve live holders', async t => {
  const env = environment(), now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (let i = 0; i < 10; i++) {
    const id = 'held-' + i, expires = i < 2 ? now : now + 60_000;
    clientFixture(env, id, now - 60_000);
    if (i % 2 === 0) requestFixture(env, 'request-' + i, id, { approved: 1, expires });
    else {
      env.DB.raw.prepare(`INSERT INTO oauth_tokens
        (hash,kind,client_id,grant_id,created_at,expires_at) VALUES (?, 'refresh', ?, ?, ?, ?)`)
        .run('hash-' + i, id, 'grant-' + i, now - 60_000, expires);
      env.DB.raw.prepare("INSERT INTO oauth_grant_identities (grant_id,identity_id,approved_at) VALUES (?,'legacy',?)").run('grant-' + i, now);
    }
  }
  const replies = await Promise.all(Array.from({ length: 12 }, () => registerClient(env)));
  assert.deepEqual(replies.map(reply => reply.status), Array(12).fill(201));
  assert.equal(count(env, 'oauth_clients'), 10);
  assert.deepEqual(env.DB.raw.prepare("SELECT id FROM oauth_clients WHERE id LIKE 'held-%' ORDER BY id").all().map(row => row.id),
    Array.from({ length: 8 }, (_, i) => 'held-' + (i + 2)));
});

test('registration eviction and admission roll back together if the insert fails', async () => {
  const env = environment(), now = Date.now();
  for (let i = 0; i < 10; i++) clientFixture(env, 'unused-' + i, now - i);
  const before = env.DB.raw.prepare('SELECT * FROM oauth_clients ORDER BY id').all();
  env.DB.raw.exec("CREATE TRIGGER reject_new_client BEFORE INSERT ON oauth_clients BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END");
  assert.equal((await registerClient(env)).status, 503);
  assert.deepEqual(env.DB.raw.prepare('SELECT * FROM oauth_clients ORDER BY id').all(), before);
});

test('equal timestamps evict the first inserted unused client or unapproved request', async () => {
  const env = environment(), now = Date.now();
  clientFixture(env, 'z-first', now);
  for (let i = 0; i < 9; i++) clientFixture(env, 'a-later-' + i, now);
  assert.equal((await registerClient(env)).status, 201);
  assert.equal(env.DB.raw.prepare('SELECT 1 FROM oauth_clients WHERE id = ?').get('z-first'), undefined);

  requestFixture(env, 'z-first-request', 'a-later-0', { created: now });
  for (let i = 0; i < 4; i++) requestFixture(env, 'a-later-request-' + i, 'a-later-0', { created: now });
  assert.equal((await startAuthorization(env, 'a-later-0')).status, 200);
  assert.equal(env.DB.raw.prepare('SELECT 1 FROM oauth_requests WHERE id = ?').get('z-first-request'), undefined);
});

test('concurrent authorization requests never exceed five pending approvals', async () => {
  const env = environment();
  const clientId = (await (await registerClient(env)).json()).client_id;
  const replies = await Promise.all(Array.from({ length: 24 }, () => startAuthorization(env, clientId)));
  assert.ok(replies.every(reply => reply.status === 200 && reply.headers.has('Set-Cookie')));
  assert.equal(count(env, 'oauth_requests'), 5);
});

test('authorization races keep approved requests and replace only unapproved requests', async () => {
  const env = environment(), now = Date.now();
  clientFixture(env, 'client');
  for (let i = 0; i < 4; i++) requestFixture(env, 'approved-' + i, 'client', { approved: 1, created: now - 10_000 });
  requestFixture(env, 'old-unapproved', 'client', { created: now - 20_000 });
  const protectedRows = env.DB.raw.prepare('SELECT * FROM oauth_requests WHERE approved = 1 ORDER BY id').all();
  const replies = await Promise.all(Array.from({ length: 16 }, () => startAuthorization(env, 'client')));
  assert.ok(replies.every(reply => reply.status === 200));
  assert.equal(count(env, 'oauth_requests'), 5);
  assert.deepEqual(env.DB.raw.prepare('SELECT * FROM oauth_requests WHERE approved = 1 ORDER BY id').all(), protectedRows);
  assert.equal(env.DB.raw.prepare('SELECT 1 FROM oauth_requests WHERE id = ?').get('old-unapproved'), undefined);
});

test('five approved requests refuse new admission without issuing a browser cookie', async () => {
  const env = environment();
  clientFixture(env, 'client');
  for (let i = 0; i < 5; i++) requestFixture(env, 'approved-' + i, 'client', { approved: 1 });
  const before = env.DB.raw.prepare('SELECT * FROM oauth_requests ORDER BY id').all();
  const replies = await Promise.all(Array.from({ length: 8 }, () => startAuthorization(env, 'client')));
  for (const reply of replies) {
    assert.equal(reply.status, 302);
    assert.equal(reply.headers.get('Set-Cookie'), null);
    assert.equal(new URL(reply.headers.get('Location')).searchParams.get('error'), 'temporarily_unavailable');
  }
  assert.deepEqual(env.DB.raw.prepare('SELECT * FROM oauth_requests ORDER BY id').all(), before);
});

test('authorization eviction and insertion roll back together on a storage failure', async () => {
  const env = environment();
  clientFixture(env, 'client');
  for (let i = 0; i < 5; i++) requestFixture(env, 'unapproved-' + i, 'client');
  const before = env.DB.raw.prepare('SELECT * FROM oauth_requests ORDER BY id').all();
  env.DB.raw.exec("CREATE TRIGGER reject_new_request BEFORE INSERT ON oauth_requests BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END");
  assert.equal((await startAuthorization(env, 'client')).status, 503);
  assert.deepEqual(env.DB.raw.prepare('SELECT * FROM oauth_requests ORDER BY id').all(), before);
});

test('an unused client removed after preflight cannot leave an orphan authorization request', async () => {
  const env = environment();
  clientFixture(env, 'client');
  const actualBatch = env.DB.batch;
  env.DB.batch = statements => {
    env.DB.raw.prepare('DELETE FROM oauth_clients WHERE id = ?').run('client');
    return actualBatch(statements);
  };
  const reply = await startAuthorization(env, 'client');
  assert.equal(new URL(reply.headers.get('Location')).searchParams.get('error'), 'temporarily_unavailable');
  assert.equal(count(env, 'oauth_requests'), 0);
});

test('a normal refresh rotates once and keeps only a hash until the original token expiry', async () => {
  const env = environment(), first = await tokens(env);
  const oldHash = await sha256hex(first.body.refresh_token);
  const old = env.DB.raw.prepare('SELECT * FROM oauth_tokens WHERE hash = ?').get(oldHash);
  const response = await refresh(env, first.clientId, first.body.refresh_token);
  assert.equal(response.status, 200);
  const next = await response.json();
  assert.notEqual(next.access_token, first.body.access_token);
  assert.equal((await rpc(env, first.body.access_token, 'tools/list')).status, 401);
  assert.equal((await rpc(env, next.access_token, 'tools/list')).status, 200);
  assert.equal(count(env, 'oauth_tokens'), 2);
  assert.deepEqual({ ...env.DB.raw.prepare('SELECT * FROM oauth_spent_refresh WHERE hash = ?').get(oldHash) },
    { hash: oldHash, client_id: first.clientId, grant_id: old.grant_id, expires_at: old.expires_at });
  const stored = JSON.stringify(env.DB.raw.prepare('SELECT * FROM oauth_spent_refresh').all());
  assert.ok(!stored.includes(first.body.refresh_token));
  assert.ok(!stored.includes(next.refresh_token));
  assert.equal((await refresh(env, first.clientId, first.body.refresh_token)).status, 400);
});

test('same-client replay revokes all descendants while another grant stays live', async () => {
  const env = environment(), first = await tokens(env), unrelated = await tokens(env, 'x'.repeat(50));
  const second = await (await refresh(env, first.clientId, first.body.refresh_token)).json();
  const third = await (await refresh(env, first.clientId, second.refresh_token)).json();
  assert.equal((await refresh(env, first.clientId, first.body.refresh_token)).status, 400);
  for (const access of [first.body.access_token, second.access_token, third.access_token]) {
    assert.equal((await rpc(env, access, 'tools/list')).status, 401);
  }
  assert.equal((await refresh(env, first.clientId, third.refresh_token)).status, 400);
  assert.equal((await rpc(env, unrelated.body.access_token, 'tools/list')).status, 200);
  assert.equal(count(env, 'oauth_tokens'), 2);
});

test('wrong-client and random refresh attempts cannot revoke an existing family', async () => {
  const env = environment(), first = await tokens(env), other = await tokens(env, 'y'.repeat(50));
  assert.equal((await refresh(env, other.clientId, first.body.refresh_token)).status, 400);
  assert.equal(count(env, 'oauth_spent_refresh'), 0);
  const next = await (await refresh(env, first.clientId, first.body.refresh_token)).json();
  assert.equal((await refresh(env, other.clientId, first.body.refresh_token)).status, 400);
  assert.equal((await refresh(env, first.clientId, 'A'.repeat(43))).status, 400);
  assert.equal((await rpc(env, next.access_token, 'tools/list')).status, 200);
  assert.equal((await rpc(env, other.body.access_token, 'tools/list')).status, 200);
});

test('expired spent markers cannot revoke a newer active family even before scheduled cleanup', async () => {
  const env = environment(), first = await tokens(env);
  const next = await (await refresh(env, first.clientId, first.body.refresh_token)).json();
  env.DB.raw.prepare('UPDATE oauth_spent_refresh SET expires_at = ?').run(Date.now() - 1);
  assert.equal((await refresh(env, first.clientId, first.body.refresh_token)).status, 400);
  assert.equal((await rpc(env, next.access_token, 'tools/list')).status, 200);
  assert.equal(count(env, 'oauth_spent_refresh'), 0);
  assert.equal((await refresh(env, first.clientId, next.refresh_token)).status, 200);
});

test('an expired live refresh credential is refused without revoking an unexpired access token', async () => {
  const env = environment(), first = await tokens(env);
  env.DB.raw.prepare("UPDATE oauth_tokens SET expires_at = ? WHERE kind = 'refresh'").run(Date.now() - 1);
  assert.equal((await refresh(env, first.clientId, first.body.refresh_token)).status, 400);
  assert.equal((await rpc(env, first.body.access_token, 'tools/list')).status, 200);
  assert.equal(count(env, 'oauth_spent_refresh'), 0);
});

test('registration purges an expired unspent refresh credential without changing its refusal', async () => {
  const env = environment(), first = await tokens(env);
  env.DB.raw.prepare("UPDATE oauth_tokens SET expires_at = ? WHERE kind = 'refresh'").run(Date.now() - 1);
  assert.equal((await registerClient(env)).status, 201);
  assert.equal(count(env, 'oauth_tokens'), 1, 'registration removed the expired row');
  const response = await refresh(env, first.clientId, first.body.refresh_token);
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'invalid_grant' });
  assert.equal((await rpc(env, first.body.access_token, 'tools/list')).status, 200);
  assert.equal(count(env, 'oauth_spent_refresh'), 0);
});

test('concurrent refresh losers revoke the winning family rather than leaving usable descendants', async () => {
  const env = environment(), first = await tokens(env);
  const replies = await Promise.all(Array.from({ length: 3 }, () => refresh(env, first.clientId, first.body.refresh_token)));
  assert.deepEqual(replies.map(reply => reply.status).sort(), [200, 400, 400]);
  const winner = await replies.find(reply => reply.status === 200).json();
  assert.equal(count(env, 'oauth_tokens'), 0);
  assert.equal(count(env, 'oauth_spent_refresh'), 1);
  assert.equal((await rpc(env, winner.access_token, 'tools/list')).status, 401);
  assert.equal((await refresh(env, first.clientId, winner.refresh_token)).status, 400);
});

test('a refresh paused before its transaction revokes descendants created while it was paused', { timeout: 5000 }, async () => {
  const env = environment(), first = await tokens(env), actualBatch = env.DB.batch;
  let entered, release;
  const waiting = new Promise(resolve => { entered = resolve; });
  const resume = new Promise(resolve => { release = resolve; });
  let intercepted = false;
  env.DB.batch = async statements => {
    if (!intercepted) { intercepted = true; entered(); await resume; }
    return actualBatch(statements);
  };
  const paused = refresh(env, first.clientId, first.body.refresh_token);
  await waiting;
  const second = await (await refresh(env, first.clientId, first.body.refresh_token)).json();
  const third = await (await refresh(env, first.clientId, second.refresh_token)).json();
  assert.equal((await rpc(env, third.access_token, 'tools/list')).status, 200);
  release();
  assert.equal((await paused).status, 400);
  assert.equal(count(env, 'oauth_tokens'), 0);
  assert.equal((await rpc(env, third.access_token, 'tools/list')).status, 401);
});

test('a failed spent-marker write rolls back rotation and leaves the original credentials usable', async () => {
  const env = environment(), first = await tokens(env);
  env.DB.raw.exec("CREATE TRIGGER reject_spent_marker BEFORE INSERT ON oauth_spent_refresh BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END");
  assert.equal((await refresh(env, first.clientId, first.body.refresh_token)).status, 503);
  assert.equal(count(env, 'oauth_tokens'), 2);
  assert.equal(count(env, 'oauth_spent_refresh'), 0);
  assert.equal((await rpc(env, first.body.access_token, 'tools/list')).status, 200);
  env.DB.raw.exec('DROP TRIGGER reject_spent_marker');
  assert.equal((await refresh(env, first.clientId, first.body.refresh_token)).status, 200);
});
