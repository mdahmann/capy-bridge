import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { environment } from './d1.mjs';
import { seal } from '../src/crypto.mjs';
import { deliver, post, queue } from '../src/deliveries.mjs';
import { unsubscribe } from '../src/events.mjs';

const SUB = 'sub_fixture', EVENT = 'evt_fixture', GRANT = 'grant_fixture';
const CALLBACK = 'https://connectors.api.openai.com/callbacks/fixture';
const SECRET = 'whsec_' + Buffer.alloc(32, 7).toString('base64');
const ROTATED = 'whsec_' + Buffer.alloc(32, 8).toString('base64');
const signingValue = (secret, request) => 'v1,' + createHmac('sha256', Buffer.from(secret.slice(6), 'base64'))
  .update(request.headers['webhook-id'] + '.' + request.headers['webhook-timestamp'] + '.' + request.body).digest('base64');

async function fixture(t, watched = false) {
  const env = environment(), start = Date.now();
  const w = { env, now: start, calls: [], reply: () => new Response(null, { status: 202 }) };
  w.clock = () => w.now;
  w.run = () => deliver(env, w.clock);
  w.row = () => ({ ...env.DB.raw.prepare('SELECT state,status,attempts,claim FROM deliveries WHERE event_id=?').get(EVENT) });
  env.DB.raw.prepare(`INSERT INTO oauth_clients (id,redirect_uris,created_at) VALUES('fixture-client','["https://chatgpt.com/connector_platform_oauth_redirect"]',?)`).run(start);
  env.DB.raw.prepare(`INSERT INTO oauth_tokens (hash,kind,client_id,grant_id,created_at,expires_at)
    VALUES('fixture-token','refresh','fixture-client',?,?,?)`).run(GRANT, start, start + 3_600_000);
  env.DB.raw.prepare("INSERT INTO oauth_grant_identities (grant_id,identity_id,approved_at) VALUES (?,'legacy',?)").run(GRANT, start);
  env.DB.raw.prepare(`INSERT INTO subscriptions (id,grant_id,name,args,callback,secret,created_at,expires_at)
    VALUES(?,?,'capy.issue.activity','{}',?,?,?,?)`).run(SUB, GRANT, CALLBACK, await seal(SECRET, env.SUBSCRIPTION_ENCRYPTION_KEY, SUB), start, start + 3_600_000);
  if (watched) env.DB.raw.prepare(`INSERT INTO watches(thread,enrollment,project,added_at)
    VALUES('jam_fixture','enrollment_fixture','project_fixture',?)`).run(start);
  env.DB.raw.prepare("INSERT INTO state(key,value) VALUES('scan_lease','fixture-lease')").run();
  await env.DB.batch(queue(env, { eventId: EVENT, name: 'capy.issue.activity', timestamp: new Date(start).toISOString(), data: { projectId: 'project_fixture' }, cursor: null },
    'fixture-source', [SUB], start, 'fixture-lease', watched ? 'enrollment_fixture' : null));
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    w.calls.push({ url, ...options });
    return w.reply(url, options);
  });
  t.mock.method(console, 'log', () => {});
  return w;
}

function whileSigning(t, action) {
  const original = crypto.subtle.sign.bind(crypto.subtle);
  let ran = false;
  t.mock.method(crypto.subtle, 'sign', async (...args) => {
    if (!ran) { ran = true; await action(); }
    return original(...args);
  });
}

test('stored-but-expired subscriptions are held without relying on scheduled cleanup', async t => {
  const w = await fixture(t);
  w.env.DB.raw.prepare('UPDATE subscriptions SET expires_at=?').run(w.now);
  await w.run();
  assert.equal(w.calls.length, 0);
  assert.deepEqual(w.row(), { state: 'pending', status: null, attempts: 0, claim: null });
  assert.equal(w.env.DB.raw.prepare('SELECT COUNT(*) AS n FROM subscriptions').get().n, 1);
  w.env.DB.raw.prepare('UPDATE subscriptions SET expires_at=?').run(w.now + 3_600_000);
  await w.run();
  assert.equal(w.calls.length, 1);
  assert.equal(w.row().attempts, 1);
});

test('an expired stored subscription cannot retain unsent rows beyond the hold period', async t => {
  const w = await fixture(t);
  w.now += 24 * 3_600_000 + 1;
  await w.run();
  assert.equal(w.calls.length, 0);
  assert.deepEqual(w.row(), { state: 'cancelled', status: null, attempts: 0, claim: null });
});

test('expiry during asynchronous signing stops the POST without consuming an attempt', async t => {
  const w = await fixture(t);
  w.env.DB.raw.prepare('UPDATE subscriptions SET expires_at=?').run(w.now + 500);
  whileSigning(t, () => { w.now += 500; });
  await w.run();
  assert.equal(w.calls.length, 0);
  assert.deepEqual(w.row(), { state: 'pending', status: null, attempts: 0, claim: null });
});

test('the clock is checked again after the final database response and an unused reservation is rolled back', async t => {
  const w = await fixture(t), prepare = w.env.DB.prepare.bind(w.env.DB);
  w.env.DB.raw.prepare('UPDATE subscriptions SET expires_at=?').run(w.now + 500);
  const wrapped = statement => ({ ...statement, bind: (...args) => wrapped(statement.bind(...args)), first: async () => {
    const row = await statement.first();
    w.now += 500;
    return row;
  } });
  t.mock.method(w.env.DB, 'prepare', sql => sql.startsWith('UPDATE deliveries SET attempts = attempts + 1') ? wrapped(prepare(sql)) : prepare(sql));
  await w.run();
  assert.equal(w.calls.length, 0);
  assert.deepEqual(w.row(), { state: 'pending', status: null, attempts: 0, claim: null });
});

test('a grant revoked during signing cannot receive a queued wake', async t => {
  const w = await fixture(t);
  whileSigning(t, () => w.env.DB.raw.prepare('DELETE FROM oauth_tokens WHERE grant_id=?').run(GRANT));
  await w.run();
  assert.equal(w.calls.length, 0);
  assert.deepEqual(w.row(), { state: 'pending', status: null, attempts: 0, claim: null });
});

test('a grant expiring during signing is checked even while its subscription remains live', async t => {
  const w = await fixture(t);
  w.env.DB.raw.prepare('UPDATE oauth_tokens SET expires_at=?').run(w.now + 500);
  whileSigning(t, () => { w.now += 500; });
  await w.run();
  assert.equal(w.calls.length, 0);
  assert.deepEqual(w.row(), { state: 'pending', status: null, attempts: 0, claim: null });
});

test('explicit unsubscribe during signing cancels the row and does not spend an attempt', async t => {
  const w = await fixture(t);
  whileSigning(t, () => unsubscribe(w.env, GRANT, { id: SUB }));
  await w.run();
  assert.equal(w.calls.length, 0);
  assert.deepEqual(w.row(), { state: 'cancelled', status: null, attempts: 0, claim: null });
});

for (const readded of [false, true]) {
  test('a watch removed' + (readded ? ' and replaced' : '') + ' during signing cannot authorize its old event', async t => {
    const w = await fixture(t, true);
    whileSigning(t, () => {
      w.env.DB.raw.prepare('DELETE FROM watches').run();
      if (readded) w.env.DB.raw.prepare(`INSERT INTO watches(thread,enrollment,project,added_at)
        VALUES('jam_fixture','enrollment_replacement','project_fixture',?)`).run(w.now);
    });
    await w.run();
    assert.equal(w.calls.length, 0);
    assert.deepEqual(w.row(), { state: 'cancelled', status: null, attempts: 0, claim: null });
  });
}

test('renewing expiry during signing uses current authorization and can deliver once', async t => {
  const w = await fixture(t);
  w.env.DB.raw.prepare('UPDATE subscriptions SET expires_at=?').run(w.now + 500);
  whileSigning(t, () => {
    w.now += 500;
    w.env.DB.raw.prepare('UPDATE subscriptions SET expires_at=?').run(w.now + 3_600_000);
  });
  await w.run();
  assert.equal(w.calls.length, 1);
  assert.deepEqual(w.row(), { state: 'delivered', status: 202, attempts: 1, claim: null });
});

test('key rotation during signing defers the old signature and the next attempt uses the replacement', async t => {
  const w = await fixture(t);
  whileSigning(t, async () => {
    const sealed = await seal(ROTATED, w.env.SUBSCRIPTION_ENCRYPTION_KEY, SUB);
    w.env.DB.raw.prepare('UPDATE subscriptions SET secret=?').run(sealed);
  });
  await w.run();
  assert.equal(w.calls.length, 0);
  assert.deepEqual(w.row(), { state: 'pending', status: null, attempts: 0, claim: null });
  await w.run();
  assert.equal(w.calls.length, 1);
  assert.equal(w.calls[0].headers['webhook-signature'], signingValue(ROTATED, w.calls[0]));
  assert.equal(w.row().attempts, 1);
});

test('decryption and signing failures do not count as callback attempts', async t => {
  for (const problem of ['invalid-ciphertext', 'invalid-webhook-key']) {
    const w = await fixture(t);
    const sealed = problem === 'invalid-ciphertext' ? problem : await seal(problem, w.env.SUBSCRIPTION_ENCRYPTION_KEY, SUB);
    w.env.DB.raw.prepare('UPDATE subscriptions SET secret=?').run(sealed);
    await w.run();
    assert.equal(w.calls.length, 0);
    assert.deepEqual(w.row(), { state: 'not_sent', status: null, attempts: 0, claim: null });
  }
});

test('concurrent delivery scans send a queued event once', async t => {
  const w = await fixture(t);
  await Promise.all([w.run(), w.run()]);
  assert.equal(w.calls.length, 1);
  assert.deepEqual(w.row(), { state: 'delivered', status: 202, attempts: 1, claim: null });
});

test('an abandoned signer cannot send or overwrite the replacement claim', async t => {
  const w = await fixture(t), original = crypto.subtle.sign.bind(crypto.subtle);
  let enter, release, first = true;
  const entered = new Promise(resolve => { enter = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  t.mock.method(crypto.subtle, 'sign', async (...args) => {
    if (first) { first = false; enter(); await gate; }
    return original(...args);
  });
  const slow = w.run();
  await entered;
  w.now += 120_001;
  await w.run();
  assert.equal(w.calls.length, 1);
  release();
  await slow;
  assert.equal(w.calls.length, 1);
  assert.deepEqual(w.row(), { state: 'delivered', status: 202, attempts: 1, claim: null });
});

test('a signer that exceeds its own claim lifetime sends nothing even without a competing scan', async t => {
  const w = await fixture(t);
  whileSigning(t, () => { w.now += 120_001; });
  await w.run();
  assert.equal(w.calls.length, 0);
  assert.deepEqual(w.row(), { state: 'pending', status: null, attempts: 0, claim: null });
  await w.run();
  assert.equal(w.calls.length, 1);
  assert.equal(w.row().attempts, 1);
});

test('unsubscribe after fetch starts cannot recall the request but prevents a retry and preserves cancellation', async t => {
  const w = await fixture(t);
  w.reply = async () => {
    await unsubscribe(w.env, GRANT, { id: SUB });
    return new Response(null, { status: 503 });
  };
  await w.run();
  assert.equal(w.calls.length, 1);
  assert.deepEqual(w.row(), { state: 'cancelled', status: 503, attempts: 1, claim: null });
  w.now += 60_000;
  await w.run();
  assert.equal(w.calls.length, 1);
});

test('verification post still signs correctly before any subscription or grant exists', async t => {
  const w = await fixture(t);
  w.env.DB.raw.prepare('DELETE FROM subscriptions').run();
  w.env.DB.raw.prepare('DELETE FROM oauth_tokens').run();
  const body = JSON.stringify({ type: 'verification', challenge: 'fixture-challenge' });
  await post(CALLBACK, SECRET, SUB, 'verification_fixture', body, w.now);
  assert.equal(w.calls.length, 1);
  assert.equal(w.calls[0].headers['webhook-signature'], signingValue(SECRET, w.calls[0]));
  assert.equal(w.calls[0].redirect, 'manual');
  assert.equal(w.row().attempts, 0);
});
