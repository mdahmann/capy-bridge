import test from 'node:test';
import assert from 'node:assert/strict';
import { environment } from './d1.mjs';
import { CALLBACK, SECRET, expectedSignature, fakeChatGPT, rpc, tokens } from './helpers.mjs';
import { enqueueCrewJob, registerCrewWorker } from '../src/crew.mjs';
import { CREW_EVENT, subscribeCrew } from '../src/crew-events.mjs';

const NOW = 1_796_600_000_000, HOUR = 3_600_000, DAY = 24 * HOUR;
const identity = worker => ({ worker_id: worker.worker_id, worker_token: worker.worker_token });
const refused = reason => error => error?.reason === reason;

async function fixture(t, { realClock = false } = {}) {
  const clock = { now: realClock ? Date.now() : NOW };
  if (!realClock) t.mock.method(Date, 'now', () => clock.now);
  const env = { ...environment(), DOT_ROUTING_ENABLED: 'true', CREW_RENEW_ON_SUBSCRIBE: 'true' };
  if (!realClock) env.DB.raw.function('strftime', (format, value) => {
    assert.equal(value, 'now');
    if (format === '%s') return String(Math.floor(clock.now / 1000));
    assert.equal(format, '%f');
    const date = new Date(clock.now);
    return String(date.getUTCSeconds()).padStart(2, '0') + '.' + String(date.getUTCMilliseconds()).padStart(3, '0');
  });
  t.after(() => env.DB.raw.close());
  const access = (await tokens(env)).body.access_token;
  const grant = env.DB.raw.prepare('SELECT grant_id FROM oauth_tokens LIMIT 1').get().grant_id;
  const worker = await registerCrewWorker(env, grant, { name: 'Research', ttl_seconds: 600 }, clock.now);
  const params = (extra = {}) => ({ name: CREW_EVENT, arguments: identity(worker),
    delivery: { mode: 'webhook', url: CALLBACK, secret: SECRET }, ...extra });
  return { env, access, grant, worker, params, clock };
}

const expiry = ({ env, worker }) => env.DB.raw.prepare('SELECT expires_at FROM crew_workers WHERE id = ?').get(worker.worker_id).expires_at;
const subscriptions = ({ env }) => env.DB.raw.prepare('SELECT * FROM crew_subscriptions ORDER BY id').all();

test('worker renewal requires the exact opt-in string and preserves default expiry', async t => {
  const w = await fixture(t);
  fakeChatGPT(t);
  const before = expiry(w);
  for (const flag of [undefined, false, true, 'false', 'TRUE', '1']) {
    if (flag === undefined) delete w.env.CREW_RENEW_ON_SUBSCRIBE;
    else w.env.CREW_RENEW_ON_SUBSCRIBE = flag;
    const receipt = await subscribeCrew(w.env, w.grant, w.params(), NOW);
    assert.equal(expiry(w), before, String(flag));
    assert.equal(Date.parse(receipt.refreshBefore), before);
  }
});

test('verified subscription and renewal extend a live worker while task deadlines stay fixed', async t => {
  const w = await fixture(t), seen = fakeChatGPT(t);
  const lead = await registerCrewWorker(w.env, w.grant, { name: 'Lead' }, NOW);
  const job = await enqueueCrewJob(w.env, w.grant, { ...identity(lead), target_worker_id: w.worker.worker_id,
    request_id: 'fixed-deadline', prompt: 'A synthetic task with the original enrollment deadline.' }, NOW);
  const originalDeadline = Date.parse(job.expires_at);
  assert.equal(originalDeadline, NOW + 600_000);

  const first = await subscribeCrew(w.env, w.grant, w.params(), NOW);
  assert.equal(expiry(w), NOW + DAY);
  assert.equal(Date.parse(first.refreshBefore), NOW + HOUR);
  const renewed = await subscribeCrew(w.env, w.grant, w.params(), NOW + HOUR);
  assert.equal(renewed.id, first.id);
  assert.equal(expiry(w), NOW + HOUR + DAY);
  assert.equal(Date.parse(renewed.refreshBefore), NOW + 2 * HOUR);
  assert.equal(w.env.DB.raw.prepare('SELECT expires_at FROM crew_jobs WHERE id = ?').get(job.job_id).expires_at, originalDeadline);
  assert.deepEqual(Object.keys(renewed).sort(), ['cursor', 'id', 'refreshBefore', 'truncated']);
  for (const record of seen) {
    assert.equal(record.json.type, 'verification');
    assert.equal(record.headers['webhook-signature'], expectedSignature(SECRET,
      record.headers['webhook-id'], record.headers['webhook-timestamp'], record.body));
    assert.equal(record.body.includes(w.worker.worker_token), false);
  }
  assert.equal(JSON.stringify(subscriptions(w)).includes(w.worker.worker_token), false);
});

test('MCP accepts ttlMs null and still grants at most one hour without exposing capabilities', async t => {
  const w = await fixture(t);
  fakeChatGPT(t);
  const reply = await rpc(w.env, w.access, 'events/subscribe', w.params({ ttlMs: null }));
  assert.equal(reply.status, 200);
  assert.equal(reply.body.error, undefined, JSON.stringify(reply.body.error));
  assert.equal(Date.parse(reply.body.result.refreshBefore), NOW + HOUR);
  assert.equal(expiry(w), NOW + DAY);
  assert.equal(JSON.stringify(reply.body.result).includes(w.worker.worker_token), false);
  assert.equal(JSON.stringify(reply.body.result).includes(SECRET), false);
  for (const ttlMs of [1000, 2 * HOUR]) {
    const receipt = await subscribeCrew(w.env, w.grant, w.params({ ttlMs }), NOW);
    assert.equal(Date.parse(receipt.refreshBefore), NOW + Math.min(ttlMs, HOUR));
  }
});

test('invalid TTL requests are refused before callback verification or worker renewal', async t => {
  const w = await fixture(t), seen = fakeChatGPT(t), before = expiry(w);
  for (const ttlMs of [0, 999, -1, 1000.5, '3600000', true, NaN, Infinity]) {
    await assert.rejects(subscribeCrew(w.env, w.grant, w.params({ ttlMs }), NOW), refused('invalid_subscription_arguments'));
  }
  assert.equal(seen.length, 0);
  assert.equal(expiry(w), before);
  assert.deepEqual(subscriptions(w), []);
});

test('failed callback verification leaves an existing receipt and worker expiry unchanged', async t => {
  const w = await fixture(t);
  let failure;
  fakeChatGPT(t, row => failure === 'status' ? new Response(null, { status: 503 })
    : Response.json({ challenge: failure === 'challenge' ? 'wrong' : row.json.challenge }));
  w.env.CREW_RENEW_ON_SUBSCRIBE = 'false';
  await subscribeCrew(w.env, w.grant, w.params(), NOW);
  w.env.CREW_RENEW_ON_SUBSCRIBE = 'true';
  const before = expiry(w), stored = subscriptions(w);
  for (failure of ['status', 'challenge']) {
    await assert.rejects(subscribeCrew(w.env, w.grant, w.params(), NOW + 60_000), refused('challenge_failed'));
    assert.equal(expiry(w), before);
    assert.deepEqual(subscriptions(w), stored);
  }
});

test('another callback cannot use an existing worker subscription to extend enrollment', async t => {
  const w = await fixture(t), seen = fakeChatGPT(t);
  w.env.CREW_RENEW_ON_SUBSCRIBE = 'false';
  await subscribeCrew(w.env, w.grant, w.params(), NOW);
  w.env.CREW_RENEW_ON_SUBSCRIBE = 'true';
  const before = expiry(w), stored = subscriptions(w);
  const params = w.params({ delivery: { mode: 'webhook', url: CALLBACK + '-other', secret: SECRET } });
  await assert.rejects(subscribeCrew(w.env, w.grant, params, NOW + 60_000), refused('worker_already_subscribed'));
  assert.equal(seen.length, 1, 'the conflicting destination was refused before a challenge');
  assert.equal(expiry(w), before);
  assert.deepEqual(subscriptions(w), stored);
});

test('wrong worker capability and another grant cannot renew enrollment', async t => {
  const w = await fixture(t), seen = fakeChatGPT(t), before = expiry(w);
  await assert.rejects(subscribeCrew(w.env, w.grant, w.params({ arguments: {
    worker_id: w.worker.worker_id, worker_token: 'A'.repeat(43),
  } }), NOW), refused('worker_unavailable'));
  await assert.rejects(subscribeCrew(w.env, 'another-grant', w.params(), NOW), refused('worker_unavailable'));
  assert.equal(seen.length, 0);
  assert.equal(expiry(w), before);
  assert.deepEqual(subscriptions(w), []);
});

test('an already expired worker cannot be revived by a subscription request', async t => {
  const w = await fixture(t), seen = fakeChatGPT(t), before = expiry(w);
  await assert.rejects(subscribeCrew(w.env, w.grant, w.params(), before), refused('worker_unavailable'));
  assert.equal(seen.length, 0);
  assert.equal(expiry(w), before);
  assert.deepEqual(subscriptions(w), []);
});

test('subscription capacity refusal cannot extend a worker after a successful challenge', async t => {
  const w = await fixture(t), seen = fakeChatGPT(t), before = expiry(w);
  const insert = w.env.DB.raw.prepare(`INSERT INTO crew_subscriptions
    (id,grant_id,worker_id,callback,secret,revision,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?)`);
  for (let i = 0; i < 64; i++) insert.run('occupied-' + i, 'occupied-grant', 'occupied-worker-' + i,
    CALLBACK + '-' + i, 'encrypted-fixture', 'revision-' + i, NOW, NOW + HOUR);
  await assert.rejects(subscribeCrew(w.env, w.grant, w.params(), NOW), refused('admission_cap_reached'));
  assert.equal(seen.length, 1);
  assert.equal(expiry(w), before);
  assert.equal(subscriptions(w).length, 64);
  assert.equal(subscriptions(w).some(row => row.worker_id === w.worker.worker_id), false);
});

test('a failed worker update rolls back the corresponding subscription renewal', async t => {
  const w = await fixture(t);
  fakeChatGPT(t);
  w.env.CREW_RENEW_ON_SUBSCRIBE = 'false';
  await subscribeCrew(w.env, w.grant, w.params(), NOW);
  w.env.CREW_RENEW_ON_SUBSCRIBE = 'true';
  const before = expiry(w), stored = subscriptions(w);
  w.env.DB.raw.exec(`CREATE TRIGGER reject_worker_extension BEFORE UPDATE OF expires_at ON crew_workers
    BEGIN SELECT RAISE(ABORT, 'test extension failure'); END;`);
  await assert.rejects(subscribeCrew(w.env, w.grant, w.params(), NOW + 60_000), refused('admission_cap_reached'));
  assert.equal(expiry(w), before);
  assert.deepEqual(subscriptions(w), stored, 'neither the new receipt revision nor its expiry commits alone');
});

for (const mutation of ['worker expired', 'worker revoked', 'capability changed', 'grant expired', 'grant revoked']) {
  test(`${mutation} after preflight is refused atomically at subscription admission`, async t => {
    const w = await fixture(t), seen = fakeChatGPT(t), before = expiry(w);
    const batch = w.env.DB.batch;
    let changed = false;
    w.env.DB.batch = async statements => {
      assert.equal(changed, false);
      changed = true;
      if (mutation === 'worker expired') w.env.DB.raw.prepare('UPDATE crew_workers SET expires_at = ? WHERE id = ?').run(NOW, w.worker.worker_id);
      if (mutation === 'worker revoked') w.env.DB.raw.prepare('UPDATE crew_workers SET revoked_at = ? WHERE id = ?').run(NOW, w.worker.worker_id);
      if (mutation === 'capability changed') w.env.DB.raw.prepare('UPDATE crew_workers SET token_hash = ? WHERE id = ?').run('0'.repeat(64), w.worker.worker_id);
      if (mutation === 'grant expired') w.env.DB.raw.prepare('UPDATE oauth_tokens SET expires_at = ? WHERE grant_id = ?').run(NOW, w.grant);
      if (mutation === 'grant revoked') w.env.DB.raw.prepare('DELETE FROM oauth_tokens WHERE grant_id = ?').run(w.grant);
      return batch(statements);
    };
    await assert.rejects(subscribeCrew(w.env, w.grant, w.params(), NOW), refused('admission_cap_reached'));
    assert.equal(changed, true);
    assert.equal(seen.length, 1, 'the callback had already been verified');
    assert.equal(expiry(w), mutation === 'worker expired' ? NOW : before);
    assert.deepEqual(subscriptions(w), []);
  });
}

test('two callbacks racing for one worker cannot extend it through the rejected destination', { timeout: 5000 }, async t => {
  const w = await fixture(t);
  let entered, release;
  const pending = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  fakeChatGPT(t, async row => {
    if (row.url.endsWith('-later')) { entered(); await gate; }
    return Response.json({ challenge: row.json.challenge });
  });
  const later = w.params({ delivery: { mode: 'webhook', url: CALLBACK + '-later', secret: SECRET } });
  const rejected = assert.rejects(subscribeCrew(w.env, w.grant, later, NOW + 60_000), refused('admission_cap_reached'));
  await pending;
  const winner = await subscribeCrew(w.env, w.grant, w.params(), NOW);
  release();
  await rejected;
  assert.equal(subscriptions(w).length, 1);
  assert.equal(subscriptions(w)[0].id, winner.id);
  assert.equal(subscriptions(w)[0].callback, CALLBACK);
  assert.equal(expiry(w), NOW + DAY, 'the rejected later request did not extend the winner by another minute');
});

for (const boundary of ['worker', 'grant']) {
  test(`${boundary} expiry while the batch waits is checked against the database execution clock`, async t => {
    const w = await fixture(t);
    fakeChatGPT(t);
    const deadline = NOW + 1000;
    if (boundary === 'worker') w.env.DB.raw.prepare('UPDATE crew_workers SET expires_at = ? WHERE id = ?').run(deadline, w.worker.worker_id);
    else w.env.DB.raw.prepare('UPDATE oauth_tokens SET expires_at = ? WHERE grant_id = ?').run(deadline, w.grant);
    const before = expiry(w);
    w.clock.now = deadline - 1;
    const batch = w.env.DB.batch;
    w.env.DB.batch = async statements => { w.clock.now = deadline + 1; return batch(statements); };
    await assert.rejects(subscribeCrew(w.env, w.grant, w.params()), refused('admission_cap_reached'));
    assert.equal(expiry(w), before);
    assert.deepEqual(subscriptions(w), []);
  });

  test(`${boundary} expiry between admission and extension rolls back the admitted receipt`, async t => {
    const w = await fixture(t);
    fakeChatGPT(t);
    const deadline = NOW + 1000;
    if (boundary === 'worker') w.env.DB.raw.prepare('UPDATE crew_workers SET expires_at = ? WHERE id = ?').run(deadline, w.worker.worker_id);
    else w.env.DB.raw.prepare('UPDATE oauth_tokens SET expires_at = ? WHERE grant_id = ?').run(deadline, w.grant);
    const before = expiry(w);
    w.clock.now = deadline - 1;
    const batch = w.env.DB.batch;
    let receiptWasInserted = false;
    w.env.DB.batch = statements => batch(statements.map((statement, index) => index !== 1 ? statement : {
      ...statement,
      now: () => {
        receiptWasInserted = subscriptions(w).length === 1;
        w.clock.now = deadline + 1;
        return statement.now();
      },
    }));
    await assert.rejects(subscribeCrew(w.env, w.grant, w.params()), refused('admission_cap_reached'));
    assert.equal(receiptWasInserted, true);
    assert.equal(expiry(w), before);
    assert.deepEqual(subscriptions(w), []);
  });

  test(`${boundary} expiry during a real awaited D1 delay uses SQLite's unmodified clock`, { timeout: 5000 }, async t => {
    const w = await fixture(t, { realClock: true });
    fakeChatGPT(t);
    const deadline = Date.now() + 500;
    if (boundary === 'worker') w.env.DB.raw.prepare('UPDATE crew_workers SET expires_at = ? WHERE id = ?').run(deadline, w.worker.worker_id);
    else w.env.DB.raw.prepare('UPDATE oauth_tokens SET expires_at = ? WHERE grant_id = ?').run(deadline, w.grant);
    const before = expiry(w), batch = w.env.DB.batch;
    let delayed = false;
    w.env.DB.batch = async statements => {
      delayed = true;
      await new Promise(resolve => setTimeout(resolve, Math.max(0, deadline - Date.now()) + 20));
      assert.ok(Date.now() > deadline);
      return batch(statements);
    };
    await assert.rejects(subscribeCrew(w.env, w.grant, w.params()), refused('admission_cap_reached'));
    assert.equal(delayed, true);
    assert.equal(expiry(w), before);
    assert.deepEqual(subscriptions(w), []);
  });
}

test('grant expiry after extension rolls back both the extension and its receipt', async t => {
  const w = await fixture(t);
  fakeChatGPT(t);
  const deadline = NOW + 1000, before = expiry(w);
  w.env.DB.raw.prepare('UPDATE oauth_tokens SET expires_at = ? WHERE grant_id = ?').run(deadline, w.grant);
  w.clock.now = deadline - 1;
  const batch = w.env.DB.batch;
  let workerWasExtended = false;
  w.env.DB.batch = statements => batch(statements.map((statement, index) => index !== 2 ? statement : {
    ...statement,
    now: () => {
      workerWasExtended = expiry(w) > before;
      w.clock.now = deadline + 1;
      return statement.now();
    },
  }));
  await assert.rejects(subscribeCrew(w.env, w.grant, w.params()), refused('admission_cap_reached'));
  assert.equal(workerWasExtended, true);
  assert.equal(expiry(w), before);
  assert.deepEqual(subscriptions(w), []);
});
