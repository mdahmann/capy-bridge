import test from 'node:test';
import assert from 'node:assert/strict';
import { environment } from './d1.mjs';
import { CALLBACK, SECRET, fakeChatGPT, rpc, tokens, expectedSignature } from './helpers.mjs';
import { canonical, open, seal, sha256hex } from '../src/crypto.mjs';
import { deliver, queue } from '../src/deliveries.mjs';
import { health, tick } from '../src/events.mjs';

const NAME = 'capy.issue.activity', ARGS = { target: 'kiwi', scope: ['capy:accessible-projects'] };
const ROTATED = 'whsec_' + Buffer.alloc(32, 9).toString('base64');
const params = (secret = SECRET) => ({
  name: NAME, arguments: ARGS, delivery: { mode: 'webhook', url: CALLBACK, secret },
});
const originalId = async () => 'sub_' + (await sha256hex(canonical({ url: CALLBACK, name: NAME, arguments: ARGS }))).slice(0, 40);
const row = (env, id) => env.DB.raw.prepare('SELECT * FROM subscriptions WHERE id=?').get(id);
const pending = env => ({ ...env.DB.raw.prepare("SELECT sub,state,attempts FROM deliveries WHERE event_id='evt_grant'").get() });
const posts = seen => seen.filter(record => record.json.type !== 'verification');

async function fixture(t) {
  const env = environment();
  t.after(() => env.DB.raw.close());
  const first = await tokens(env), second = await tokens(env, 'q'.repeat(50));
  const seen = fakeChatGPT(t);
  const a = { access: first.body.access_token, grant: first.request };
  const b = { access: second.body.access_token, grant: second.request };
  const subscribe = async (who, secret = SECRET) => {
    const response = await rpc(env, who.access, 'events/subscribe', params(secret));
    assert.ok(response.body.result, JSON.stringify(response.body));
    return response.body.result;
  };
  return { env, a, b, seen, subscribe };
}

async function enqueue(env, sub) {
  const now = Date.now();
  env.DB.raw.prepare("INSERT OR REPLACE INTO state(key,value) VALUES('scan_lease','grant-test')").run();
  await env.DB.batch(queue(env, {
    eventId: 'evt_grant', name: NAME, timestamp: new Date(now).toISOString(),
    data: { projectId: 'project_fixture' }, cursor: null,
  }, 'issue_fixture', [sub], now, 'grant-test'));
}

// Models the persisted, already-verified pre-upgrade row and its encrypted AAD-bound secret.
// The fixture is deliberately the old format even once new subscriptions use scoped IDs.
async function legacyRow(w, secret = SECRET) {
  const made = await w.subscribe(w.a, secret), id = await originalId();
  if (made.id !== id) {
    const encrypted = await seal(secret, w.env.SUBSCRIPTION_ENCRYPTION_KEY, id);
    w.env.DB.raw.prepare('UPDATE subscriptions SET id=?,secret=? WHERE id=?').run(id, encrypted, made.id);
  }
  w.env.DB.raw.prepare('DELETE FROM state WHERE key=?').run('renew_sub:' + w.a.grant + ':' + made.id);
  w.env.DB.raw.prepare('INSERT OR REPLACE INTO state(key,value) VALUES(?,?)').run('renew_by:' + NAME, String(row(w.env, id).expires_at));
  return id;
}

test('new subscriptions bind the same callback and arguments to distinct exact OAuth grants', async t => {
  const w = await fixture(t);
  const first = await w.subscribe(w.a);
  await enqueue(w.env, first.id);
  const before = row(w.env, first.id);
  const second = await w.subscribe(w.b, ROTATED);
  assert.notEqual(second.id, first.id);
  assert.equal(row(w.env, first.id).grant_id, w.a.grant);
  assert.equal(row(w.env, first.id).secret, before.secret);
  assert.equal(row(w.env, second.id).grant_id, w.b.grant);
  assert.deepEqual(pending(w.env), { sub: first.id, state: 'pending', attempts: 0 });
  assert.equal((await w.subscribe(w.a)).id, first.id);
  assert.equal((await w.subscribe(w.b, ROTATED)).id, second.id);
  assert.equal(w.env.DB.raw.prepare('SELECT COUNT(*) n FROM subscriptions').get().n, 2);
});

for (const expired of [false, true]) {
  test('the same grant renews a persisted pre-upgrade ' + (expired ? 'expired' : 'live') + ' subscription and preserves its pending receipts', async t => {
    const w = await fixture(t), id = await legacyRow(w);
    await enqueue(w.env, id);
    if (expired) w.env.DB.raw.prepare('UPDATE subscriptions SET expires_at=? WHERE id=?').run(Date.now() - 1, id);
    const renewed = await w.subscribe(w.a, ROTATED);
    assert.equal(renewed.id, id);
    assert.equal(row(w.env, id).grant_id, w.a.grant);
    assert.equal(await open(row(w.env, id).secret, w.env.SUBSCRIPTION_ENCRYPTION_KEY, id), ROTATED);
    await deliver(w.env, () => Date.now());
    assert.deepEqual(pending(w.env), { sub: id, state: 'delivered', attempts: 1 });
    const sent = posts(w.seen);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].headers['webhook-signature'],
      expectedSignature(ROTATED, sent[0].headers['webhook-id'], sent[0].headers['webhook-timestamp'], sent[0].body));
  });
}

for (const oldState of ['live', 'subscription_expired', 'deleted', 'grant_revoked', 'grant_expired']) {
  test('a reconnect cannot inherit a pre-upgrade subscription or pending receipts when the old connection is ' + oldState, async t => {
    const w = await fixture(t), id = await legacyRow(w);
    await enqueue(w.env, id);
    const before = row(w.env, id);
    if (oldState === 'subscription_expired') w.env.DB.raw.prepare('UPDATE subscriptions SET expires_at=? WHERE id=?').run(Date.now() - 1, id);
    if (oldState === 'deleted') w.env.DB.raw.prepare('DELETE FROM subscriptions WHERE id=?').run(id);
    if (oldState === 'grant_revoked') w.env.DB.raw.prepare('DELETE FROM oauth_tokens WHERE grant_id=?').run(w.a.grant);
    if (oldState === 'grant_expired') w.env.DB.raw.prepare('UPDATE oauth_tokens SET expires_at=? WHERE grant_id=?').run(Date.now() - 1, w.a.grant);
    const made = await w.subscribe(w.b, ROTATED);
    assert.notEqual(made.id, id);
    assert.equal(row(w.env, made.id).grant_id, w.b.grant);
    if (row(w.env, id)) {
      assert.equal(row(w.env, id).grant_id, w.a.grant);
      assert.equal(row(w.env, id).secret, before.secret);
    }
    assert.deepEqual(pending(w.env), { sub: id, state: 'pending', attempts: 0 });
    if (oldState !== 'live') {
      await deliver(w.env, () => Date.now());
      assert.equal(posts(w.seen).length, 0, 'the new subscription cannot release the old connection’s receipt');
      assert.deepEqual(pending(w.env), { sub: id, state: 'pending', attempts: 0 });
    }
  });
}

test('another grant cannot cancel orphaned old receipts by supplying their known subscription ID', async t => {
  const w = await fixture(t), id = await legacyRow(w);
  await enqueue(w.env, id);
  w.env.DB.raw.prepare('DELETE FROM subscriptions WHERE id=?').run(id);
  const before = w.env.DB.raw.prepare('SELECT * FROM state WHERE key=?').get('renew_by:' + NAME);
  assert.ok(before);
  await rpc(w.env, w.b.access, 'events/unsubscribe', { id });
  assert.deepEqual(pending(w.env), { sub: id, state: 'pending', attempts: 0 });
  assert.deepEqual(w.env.DB.raw.prepare('SELECT * FROM state WHERE key=?').get('renew_by:' + NAME), before);
});

test('the same grant can reconstruct its new scoped ID after expiry cleanup and release its own pending receipt', async t => {
  const w = await fixture(t), first = await w.subscribe(w.a);
  await enqueue(w.env, first.id);
  w.env.DB.raw.prepare('DELETE FROM subscriptions WHERE id=?').run(first.id);
  const renewed = await w.subscribe(w.a, ROTATED);
  assert.equal(renewed.id, first.id);
  await deliver(w.env, () => Date.now());
  assert.deepEqual(pending(w.env), { sub: first.id, state: 'delivered', attempts: 1 });
  assert.equal(posts(w.seen).length, 1);
});

test('a deleted pre-upgrade ID is not reconstructed even by a caller with matching profile and callback', async t => {
  const w = await fixture(t), id = await legacyRow(w);
  await enqueue(w.env, id);
  w.env.DB.raw.prepare('DELETE FROM subscriptions WHERE id=?').run(id);
  const made = await w.subscribe(w.a, ROTATED);
  assert.notEqual(made.id, id, 'without the old ownership row no caller may adopt that grant-free ID');
  await deliver(w.env, () => Date.now());
  assert.equal(posts(w.seen).length, 0);
  assert.deepEqual(pending(w.env), { sub: id, state: 'pending', attempts: 0 });
});

test('a verified same-task reconnect can recover a pre-upgrade lapse without inheriting its receipt', async t => {
  const w = await fixture(t), id = await legacyRow(w), now = Date.now();
  await enqueue(w.env, id);
  w.env.DB.raw.prepare('UPDATE subscriptions SET expires_at=? WHERE id=?').run(now, id);
  w.env.DB.raw.prepare('UPDATE state SET value=? WHERE key=?').run(String(now), 'renew_by:' + NAME);
  await tick(w.env, now);
  assert.deepEqual((await health(w.env, now)).problems, ['subscription_lapsed']);
  const replacement = await w.subscribe(w.b);
  assert.notEqual(replacement.id, id);
  assert.deepEqual(await health(w.env, now), { status: 'ok', problems: [] });
  assert.deepEqual(pending(w.env), { sub: id, state: 'pending', attempts: 0 });
});

for (const legacy of [false, true]) {
  test('unsubscribe by original parameters finds only the caller’s ' + (legacy ? 'pre-upgrade' : 'grant-scoped') + ' subscription', async t => {
    const w = await fixture(t);
    const id = legacy ? await legacyRow(w) : (await w.subscribe(w.a)).id;
    await enqueue(w.env, id);
    const other = await w.subscribe(w.b, ROTATED);
    await rpc(w.env, w.a.access, 'events/unsubscribe', {
      name: NAME, arguments: ARGS, delivery: { mode: 'webhook', url: CALLBACK },
    });
    assert.equal(row(w.env, id), undefined);
    assert.equal(row(w.env, other.id).grant_id, w.b.grant);
    assert.deepEqual(pending(w.env), { sub: id, state: 'cancelled', attempts: 0 });
  });
}

test('concurrent creation by two grants cannot race into one subscription owner', async t => {
  const w = await fixture(t);
  const [a, b] = await Promise.all([w.subscribe(w.a), w.subscribe(w.b, ROTATED)]);
  assert.notEqual(a.id, b.id);
  assert.equal(row(w.env, a.id).grant_id, w.a.grant);
  assert.equal(row(w.env, b.id).grant_id, w.b.grant);
});

test('a legacy renewal cannot rewrite ownership changed while callback verification awaited', async t => {
  const w = await fixture(t), id = await legacyRow(w), before = row(w.env, id).secret;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    w.env.DB.raw.prepare('UPDATE subscriptions SET grant_id=? WHERE id=?').run(w.b.grant, id);
    return Response.json({ challenge: body.challenge });
  });
  const response = await rpc(w.env, w.a.access, 'events/subscribe', params(ROTATED));
  assert.ok(response.body.error);
  assert.equal(row(w.env, id).grant_id, w.b.grant);
  assert.equal(row(w.env, id).secret, before);
});

for (const cleanup of ['subscribe_expiry', 'scheduled_expiry']) {
  for (const winnerIndex of [0, 1]) {
    test('same-grant renewal has one semantic owner after ' + cleanup + ' when the ' + (winnerIndex ? 'scoped' : 'legacy') + ' ID commits first', async t => {
      const w = await fixture(t), legacy = await legacyRow(w);
      await enqueue(w.env, legacy);
      const at = Date.now();
      w.env.DB.raw.prepare('UPDATE subscriptions SET expires_at=? WHERE id=?')
        .run(cleanup === 'subscribe_expiry' ? at - 1 : at + 500, legacy);
      const gate = () => {
        let arrived, release;
        return { started: new Promise(resolve => { arrived = resolve; }), waiting: new Promise(resolve => { release = resolve; }),
          arrive: () => arrived(), release: () => release() };
      };
      const gates = [gate(), gate()], upstream = globalThis.fetch;
      let verification = 0;
      t.mock.method(globalThis, 'fetch', async (url, init) => {
        const body = JSON.parse(init.body);
        if (body.type === 'verification') {
          const held = gates[verification++];
          if (held) { held.arrive(); await held.waiting; }
        }
        return upstream(url, init);
      });

      // The first request proves ownership of the old row before its verification
      // pauses. The second request begins only after cleanup removed that proof,
      // so it chooses the new grant-scoped ID for the same logical subscription.
      const calls = [rpc(w.env, w.a.access, 'events/subscribe', params())];
      let results;
      try {
        await gates[0].started;
        if (cleanup === 'scheduled_expiry') await tick(w.env, at + 1000);
        assert.equal(row(w.env, legacy), undefined);
        calls.push(rpc(w.env, w.a.access, 'events/subscribe', params(ROTATED)));
        await gates[1].started;
        gates[winnerIndex].release();
        const winner = await calls[winnerIndex];
        assert.ok(winner.body.result, JSON.stringify(winner.body));
        gates[1 - winnerIndex].release();
        results = await Promise.all(calls);
      } finally {
        for (const held of gates) held.release();
        await Promise.allSettled(calls);
      }

      const winner = results[winnerIndex].body.result, loser = results[1 - winnerIndex].body;
      assert.equal(loser.result, undefined);
      assert.equal(loser.error.data.reason, 'subscription_conflict');
      const matching = () => w.env.DB.raw.prepare('SELECT id,grant_id FROM subscriptions WHERE identity_id=? AND grant_id=? AND name=? AND args=? AND callback=?')
        .all('legacy', w.a.grant, NAME, canonical(ARGS), CALLBACK);
      assert.deepEqual(matching().map(r => r.id), [winner.id]);
      assert.equal(winner.id === legacy, winnerIndex === 0);
      assert.deepEqual(pending(w.env), { sub: legacy, state: 'pending', attempts: 0 });

      // An uncertain caller reconciles with the committed subscription on retry;
      // neither caller can move an old receipt to the alternate subscription ID.
      assert.equal((await w.subscribe(w.a, ROTATED)).id, winner.id);
      assert.deepEqual(matching().map(r => r.id), [winner.id]);
      await deliver(w.env, () => Date.now());
      if (winner.id === legacy) {
        assert.deepEqual(pending(w.env), { sub: legacy, state: 'delivered', attempts: 1 });
        assert.equal(posts(w.seen).length, 1);
        assert.equal(posts(w.seen)[0].headers['X-MCP-Subscription-Id'], legacy);
      } else {
        assert.deepEqual(pending(w.env), { sub: legacy, state: 'pending', attempts: 0 });
        assert.equal(posts(w.seen).length, 0);
      }
    });
  }
}
