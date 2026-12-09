import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { environment } from './d1.mjs';
import { crewStatus } from '../src/crew-status.mjs';
import { registerCrewWorker, enqueueCrewJob, claimCrewJob, finishCrewJob } from '../src/crew.mjs';

const NOW = Date.now(), DAY = 86_400_000, GRANT = 'grant_status_own', OTHER = 'grant_status_other';
const identity = worker => ({ worker_id: worker.worker_id, worker_token: worker.worker_token });
function setup(t) {
  const env = { ...environment(), DOT_ROUTING_ENABLED: 'true' };
  env.DB.raw.exec(readFileSync(new URL('../crew-schema.sql', import.meta.url), 'utf8'));
  env.DB.raw.exec(readFileSync(new URL('../crew-events-schema.sql', import.meta.url), 'utf8'));
  for (const grant of [GRANT, OTHER]) {
    env.DB.raw.prepare('INSERT INTO oauth_tokens (hash, kind, client_id, grant_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(grant, 'access', 'status_client', grant, NOW, NOW + 2 * DAY);
    env.DB.raw.prepare("INSERT INTO oauth_grant_identities (grant_id,identity_id,approved_at) VALUES (?,'legacy',?)").run(grant, NOW);
  }
  t.after(() => env.DB.raw.close());
  return env;
}
const enroll = (env, name, grant = GRANT) => registerCrewWorker(env, grant, { name }, NOW);
const enqueue = (env, lead, target, id, grant = GRANT) => enqueueCrewJob(env, grant, {
  ...identity(lead), target_worker_id: target.worker_id, request_id: id, prompt: 'Private task contents ' + id,
}, NOW);
function subscription(env, worker, grant = GRANT, suffix = worker.worker_id, expires = NOW + 3_600_000) {
  const id = 'crewsub_' + suffix;
  env.DB.raw.prepare('INSERT INTO crew_subscriptions (id, grant_id, worker_id, callback, secret, revision, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, grant, worker.worker_id, 'https://callback.invalid/private-destination-' + suffix, 'private-encrypted-secret-' + suffix, 'private-revision-' + suffix, NOW, expires);
  return id;
}
function receipt(env, sub, notification, state, status = null, attempts = 0, at = NOW) {
  env.DB.raw.prepare('INSERT INTO crew_deliveries (notification_id, sub_id, state, status, attempts, last_attempt_at, next_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(notification, sub, state, status, attempts, attempts ? at : 0, at, at, at);
}
const empty = {
  enabled: true, status: 'available', workers: { active: 0 }, subscriptions: { active: 0 }, tasks: { queued: 0, leased: 0 },
  notifications: { undelivered_tasks: 0, undelivered_results: 0 },
  delivery: { scope: 'retained_subscriptions', pending: 0, sending: 0, failed: 0, refused: 0,
    last_attempt: null, last_http_acceptance_at: null, chat_wake: 'not_observed' },
};

test('disabled diagnostics touch no storage and report no observed feature state', async () => {
  const env = { DB: { prepare() { throw new Error('must not read'); } } };
  assert.deepEqual(await crewStatus(env, GRANT, NOW), { enabled: false });
  env.DOT_ROUTING_ENABLED = 'false';
  assert.deepEqual(await crewStatus(env, GRANT, NOW), { enabled: false });
});

test('an enabled but unused live connection has explicit zero counts and no wake observation', async t => {
  assert.deepEqual(await crewStatus(setup(t), GRANT, NOW), empty);
});

test('counts belong only to the exact live grant', async t => {
  const env = setup(t), own = await enroll(env, 'Own'), otherLead = await enroll(env, 'Other lead', OTHER);
  const otherTarget = await enroll(env, 'Other target', OTHER);
  subscription(env, own);
  const otherSub = subscription(env, otherTarget, OTHER);
  await enqueue(env, otherLead, otherTarget, 'other-task', OTHER);
  receipt(env, otherSub, 'evt_other_failure', 'failed', 503, 6);
  const report = await crewStatus(env, GRANT, NOW);
  assert.deepEqual(report, { ...empty, workers: { active: 1 }, subscriptions: { active: 1 } });
  assert.equal((await crewStatus(env, OTHER, NOW)).tasks.queued, 1);
  assert.equal((await crewStatus(env, OTHER, NOW)).delivery.failed, 1);
});

test('active worker and subscription counts exclude expired and revoked enrollments', async t => {
  const env = setup(t), active = await enroll(env, 'Active'), expired = await enroll(env, 'Expired'), revoked = await enroll(env, 'Revoked');
  subscription(env, active); subscription(env, expired); subscription(env, revoked);
  env.DB.raw.prepare('UPDATE crew_workers SET expires_at = ? WHERE id = ?').run(NOW, expired.worker_id);
  env.DB.raw.prepare('UPDATE crew_workers SET revoked_at = ? WHERE id = ?').run(NOW, revoked.worker_id);
  assert.equal((await crewStatus(env, GRANT, NOW)).workers.active, 1);
  assert.equal((await crewStatus(env, GRANT, NOW)).subscriptions.active, 1);
  env.DB.raw.prepare('UPDATE crew_subscriptions SET expires_at = ?').run(NOW);
  assert.equal((await crewStatus(env, GRANT, NOW)).subscriptions.active, 0);
});

test('task counts distinguish queued and leased work and omit expired or unavailable tasks', async t => {
  const env = setup(t), lead = await enroll(env, 'Lead'), target = await enroll(env, 'Target');
  await enqueue(env, lead, target, 'waiting');
  const leased = await enqueue(env, lead, target, 'working');
  await claimCrewJob(env, GRANT, { ...identity(target), job_id: leased.job_id }, NOW);
  const expired = await enqueue(env, lead, target, 'expired');
  env.DB.raw.prepare('UPDATE crew_jobs SET expires_at = ? WHERE id = ?').run(NOW, expired.job_id);
  const report = await crewStatus(env, GRANT, NOW);
  assert.deepEqual(report.tasks, { queued: 1, leased: 1 });
  assert.deepEqual(report.notifications, { undelivered_tasks: 1, undelivered_results: 0 });
  env.DB.raw.prepare('UPDATE crew_workers SET revoked_at = ? WHERE id = ?').run(NOW, lead.worker_id);
  const revoked = await crewStatus(env, GRANT, NOW);
  assert.deepEqual(revoked.tasks, { queued: 0, leased: 0 });
  assert.deepEqual(revoked.notifications, { undelivered_tasks: 0, undelivered_results: 0 });
});

test('undelivered result counts follow callback receipts without claiming an unread result or a chat wake', async t => {
  const env = setup(t), lead = await enroll(env, 'Lead'), target = await enroll(env, 'Target');
  const sub = subscription(env, lead), job = await enqueue(env, lead, target, 'result');
  const lease = await claimCrewJob(env, GRANT, { ...identity(target), job_id: job.job_id }, NOW);
  await finishCrewJob(env, GRANT, { ...identity(target), job_id: job.job_id, lease_token: lease.lease_token,
    result: 'Private result contents should never appear in diagnostics' }, 'completed', NOW);
  assert.equal((await crewStatus(env, GRANT, NOW)).notifications.undelivered_results, 1);
  receipt(env, sub, 'evt_' + job.job_id + '_result', 'delivered', 202, 1, NOW + 1);
  const report = await crewStatus(env, GRANT, NOW + 2);
  assert.equal(report.notifications.undelivered_results, 0);
  assert.equal(report.delivery.last_http_acceptance_at, new Date(NOW + 1).toISOString());
  assert.equal(report.delivery.chat_wake, 'not_observed');
  const output = JSON.stringify(report);
  for (const privateValue of [lead.worker_token, target.worker_token, lease.lease_token, job.job_id, sub,
    'Private task contents', 'Private result contents', 'private-destination', 'private-encrypted-secret', 'private-revision']) {
    assert.equal(output.includes(privateValue), false, privateValue + ' must be absent');
  }
});

test('pending result notices remain distinguishable from failed and refused HTTP deliveries', async t => {
  const env = setup(t), worker = await enroll(env, 'Receiver'), sub = subscription(env, worker);
  receipt(env, sub, 'evt_accepted', 'delivered', 204, 1, NOW + 10);
  receipt(env, sub, 'evt_failed', 'failed', 503, 6, NOW + 20);
  receipt(env, sub, 'evt_refused', 'refused', 410, 1, NOW + 30);
  receipt(env, sub, 'evt_retrying', 'pending', 503, 2, NOW + 40);
  receipt(env, sub, 'evt_sending', 'sending', null, 1, NOW + 50);
  receipt(env, sub, 'evt_unsent', 'pending', null, 0, NOW + 60);
  const delivery = (await crewStatus(env, GRANT, NOW + 100)).delivery;
  assert.deepEqual(delivery, {
    scope: 'retained_subscriptions', pending: 2, sending: 1, failed: 1, refused: 1,
    last_attempt: { state: 'sending', http_status: null, attempts: 1, recorded_at: new Date(NOW + 50).toISOString() },
    last_http_acceptance_at: new Date(NOW + 10).toISOString(), chat_wake: 'not_observed',
  });
});

test('expired or already-accepted notifications do not count as awaiting delivery', async t => {
  const env = setup(t), lead = await enroll(env, 'Lead'), target = await enroll(env, 'Target');
  const sub = subscription(env, target), delivered = await enqueue(env, lead, target, 'accepted-task');
  const stale = await enqueue(env, lead, target, 'stale-notice');
  receipt(env, sub, 'evt_' + delivered.job_id + '_available_0', 'delivered', 200, 1);
  env.DB.raw.prepare('UPDATE crew_notifications SET created_at = ? WHERE job_id = ?').run(NOW - DAY, stale.job_id);
  assert.equal((await crewStatus(env, GRANT, NOW)).notifications.undelivered_tasks, 0);
  assert.equal((await crewStatus(env, GRANT, NOW)).tasks.queued, 2, 'callback acceptance did not claim either task');
});

test('deleted subscriptions do not expose unattributable delivery history', async t => {
  const env = setup(t), worker = await enroll(env, 'Former receiver'), sub = subscription(env, worker);
  receipt(env, sub, 'evt_old', 'delivered', 200, 1);
  assert.ok((await crewStatus(env, GRANT, NOW)).delivery.last_http_acceptance_at);
  env.DB.raw.prepare('DELETE FROM crew_subscriptions WHERE id = ?').run(sub);
  const report = await crewStatus(env, GRANT, NOW);
  assert.deepEqual(report.delivery, empty.delivery);
  assert.equal(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM crew_deliveries').get().n, 1);
});

test('missing, malformed, revoked, and expired grants return no connection data', async t => {
  const env = setup(t);
  await enroll(env, 'Private worker');
  for (const grant of [null, '', 'x'.repeat(201), 'missing-grant']) {
    assert.deepEqual(await crewStatus(env, grant, NOW), { enabled: true, status: 'unavailable', reason: 'connection_unavailable' });
  }
  env.DB.raw.prepare('UPDATE oauth_tokens SET expires_at = ? WHERE grant_id = ?').run(NOW, GRANT);
  assert.deepEqual(await crewStatus(env, GRANT, NOW), { enabled: true, status: 'unavailable', reason: 'connection_unavailable' });
  env.DB.raw.prepare('DELETE FROM oauth_tokens WHERE grant_id = ?').run(OTHER);
  assert.deepEqual(await crewStatus(env, OTHER, NOW), { enabled: true, status: 'unavailable', reason: 'connection_unavailable' });
});

test('a still-live rotated token preserves the grant-scoped observations', async t => {
  const env = setup(t);
  await enroll(env, 'Current worker');
  env.DB.raw.prepare('UPDATE oauth_tokens SET expires_at = ? WHERE grant_id = ?').run(NOW, GRANT);
  env.DB.raw.prepare('INSERT INTO oauth_tokens (hash, kind, client_id, grant_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run('rotated-token-hash', 'refresh', 'status_client', GRANT, NOW, NOW + DAY);
  assert.equal((await crewStatus(env, GRANT, NOW)).workers.active, 1);
});

test('revocation at the query boundary refuses observations and a query is read-only', async t => {
  const env = setup(t);
  await enroll(env, 'Private worker');
  const prepare = env.DB.prepare.bind(env.DB);
  let statements = 0;
  env.DB.prepare = sql => {
    assert.match(sql, /^WITH\s/);
    statements++;
    const decorate = statement => ({ ...statement, bind: (...args) => decorate(statement.bind(...args)), first: async () => {
      env.DB.raw.prepare('DELETE FROM oauth_tokens WHERE grant_id = ?').run(GRANT);
      return statement.first();
    } });
    return decorate(prepare(sql));
  };
  assert.deepEqual(await crewStatus(env, GRANT, NOW), { enabled: true, status: 'unavailable', reason: 'connection_unavailable' });
  assert.equal(statements, 1);
});

test('grant expiry during the awaited query does not return stale observations', async t => {
  const env = setup(t);
  await enroll(env, 'Expiring worker');
  env.DB.raw.prepare('UPDATE oauth_tokens SET expires_at = ? WHERE grant_id = ?').run(NOW + 100, GRANT);
  let time = NOW;
  t.mock.method(Date, 'now', () => time);
  const prepare = env.DB.prepare.bind(env.DB);
  env.DB.prepare = sql => {
    const decorate = statement => ({ ...statement, bind: (...args) => decorate(statement.bind(...args)), first: async () => {
      const row = await statement.first(); time += 101; return row;
    } });
    return decorate(prepare(sql));
  };
  assert.deepEqual(await crewStatus(env, GRANT, NOW), { enabled: true, status: 'unavailable', reason: 'connection_unavailable' });
});

test('storage failure is explicit and does not expose exception text or partial observations', async t => {
  const env = setup(t);
  env.DB.prepare = () => { throw new Error('private callback secret and query values'); };
  assert.deepEqual(await crewStatus(env, GRANT, NOW), { enabled: true, status: 'unavailable', reason: 'crew_status_unavailable' });
});

test('an unapplied crew migration is unavailable rather than a falsely healthy empty crew', async t => {
  const env = setup(t);
  env.DB.raw.exec('DROP TABLE crew_deliveries');
  assert.deepEqual(await crewStatus(env, GRANT, NOW), { enabled: true, status: 'unavailable', reason: 'crew_status_unavailable' });
});
