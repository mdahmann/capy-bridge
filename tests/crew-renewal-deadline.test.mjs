// A request admitted before a deadline must not revive a worker after D1 executes it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { environment } from './d1.mjs';
import { registerCrewWorker, renewCrewWorker, enqueueCrewJob, claimCrewJob, renewCrewLease } from '../src/crew.mjs';

const GRANT = 'grant_renewal_deadline', DAY = 86_400_000;
async function setup(t) {
  const clock = { now: Date.now() }, start = clock.now;
  t.mock.method(Date, 'now', () => clock.now);
  const env = { ...environment(), DOT_ROUTING_ENABLED: 'true' };
  env.DB.raw.function('strftime', (format, value) => {
    assert.equal(value, 'now');
    if (format === '%s') return String(Math.floor(clock.now / 1000));
    assert.equal(format, '%f');
    const date = new Date(clock.now);
    return `${String(date.getUTCSeconds()).padStart(2, '0')}.${String(date.getUTCMilliseconds()).padStart(3, '0')}`;
  });
  env.DB.raw.prepare('INSERT INTO oauth_tokens (hash,kind,client_id,grant_id,created_at,expires_at) VALUES (?,?,?,?,?,?)')
    .run('private-renewal-token-hash', 'access', 'deadline-client', GRANT, start, start + DAY);
  const worker = await registerCrewWorker(env, GRANT, { name: 'Renewal boundary fixture', ttl_seconds: 600 });
  t.after(() => env.DB.raw.close());
  const stored = () => ({ ...env.DB.raw.prepare('SELECT expires_at,token_hash,revoked_at FROM crew_workers WHERE id=?').get(worker.worker_id) });
  return { env, clock, start, worker, stored };
}
function beforeUpdate(env, action) {
  const prepare = env.DB.prepare.bind(env.DB);
  let calls = 0;
  env.DB.prepare = sql => {
    const decorate = statement => ({ ...statement, bind: (...values) => decorate(statement.bind(...values)), run: async () => {
      if (/^UPDATE crew_workers SET expires_at/.test(sql)) { calls++; action(); }
      return statement.run();
    } });
    return decorate(prepare(sql));
  };
  return () => calls;
}
const renew = ({ env, worker }) => renewCrewWorker(env, GRANT, {
  worker_id: worker.worker_id, worker_token: worker.worker_token, ttl_seconds: 1800,
});

test('worker renewal cannot revive enrollment that expires while its UPDATE waits for execution', async t => {
  const f = await setup(t);
  f.env.DB.raw.prepare('UPDATE crew_workers SET expires_at=? WHERE id=?').run(f.start + 100, f.worker.worker_id);
  const original = f.stored();
  const calls = beforeUpdate(f.env, () => { f.clock.now = f.start + 101; });
  await assert.rejects(renew(f), error => error.reason === 'worker_unavailable');
  assert.equal(calls(), 1);
  assert.deepEqual(f.stored(), original);
});

test('OAuth expiry while a worker renewal UPDATE waits cannot extend enrollment even if the later response refuses', async t => {
  const f = await setup(t), original = f.stored();
  f.env.DB.raw.prepare('UPDATE oauth_tokens SET expires_at=? WHERE grant_id=?').run(f.start + 100, GRANT);
  const calls = beforeUpdate(f.env, () => { f.clock.now = f.start + 101; });
  await assert.rejects(renew(f), error => error.reason === 'worker_unavailable');
  assert.equal(calls(), 1);
  assert.deepEqual(f.stored(), original, 'a refused response must not hide a committed expiry extension');
});

test('OAuth revocation before a pending worker renewal UPDATE prevents any extension', async t => {
  const f = await setup(t), original = f.stored();
  const calls = beforeUpdate(f.env, () => { f.env.DB.raw.prepare('DELETE FROM oauth_tokens WHERE grant_id=?').run(GRANT); });
  await assert.rejects(renew(f), error => error.reason === 'worker_unavailable');
  assert.equal(calls(), 1);
  assert.deepEqual(f.stored(), original);
});

test('a still-live renewal retains the worker and capability generation and never shortens its deadline', async t => {
  const f = await setup(t), original = f.stored();
  f.clock.now += 100;
  const result = await renew(f);
  assert.equal(result.worker_id, f.worker.worker_id);
  assert.equal(f.stored().token_hash, original.token_hash);
  assert.ok(f.stored().expires_at >= f.clock.now + 1800_000);
  const extended = f.stored().expires_at;
  await renewCrewWorker(f.env, GRANT, { worker_id: f.worker.worker_id, worker_token: f.worker.worker_token, ttl_seconds: 300 });
  assert.equal(f.stored().expires_at, extended);
});

for (const boundary of ['lease', 'worker', 'requester', 'grant', 'job']) {
  test(`capability lease renewal cannot commit after its ${boundary} expires while the UPDATE waits`, async t => {
    const f = await setup(t);
    const lead = await registerCrewWorker(f.env, GRANT, { name: 'Lease requester', ttl_seconds: 600 });
    const job = await enqueueCrewJob(f.env, GRANT, { worker_id: lead.worker_id, worker_token: lead.worker_token,
      target_worker_id: f.worker.worker_id, request_id: 'lease-deadline-fixture', prompt: 'Synthetic boundary test.', ttl_seconds: 600 });
    const lease = await claimCrewJob(f.env, GRANT, { worker_id: f.worker.worker_id, worker_token: f.worker.worker_token,
      job_id: job.job_id, lease_seconds: 300 });
    if (boundary === 'lease') f.env.DB.raw.prepare('UPDATE crew_jobs SET lease_until=? WHERE id=?').run(f.start + 100, job.job_id);
    if (boundary === 'worker') f.env.DB.raw.prepare('UPDATE crew_workers SET expires_at=? WHERE id=?').run(f.start + 100, f.worker.worker_id);
    if (boundary === 'requester') f.env.DB.raw.prepare('UPDATE crew_workers SET expires_at=? WHERE id=?').run(f.start + 100, lead.worker_id);
    if (boundary === 'grant') f.env.DB.raw.prepare('UPDATE oauth_tokens SET expires_at=? WHERE grant_id=?').run(f.start + 100, GRANT);
    if (boundary === 'job') f.env.DB.raw.prepare('UPDATE crew_jobs SET expires_at=? WHERE id=?').run(f.start + 100, job.job_id);
    const snapshot = () => ({ ...f.env.DB.raw.prepare('SELECT lease_until,updated_at,state,attempts FROM crew_jobs WHERE id=?').get(job.job_id) });
    const original = snapshot(), prepare = f.env.DB.prepare.bind(f.env.DB);
    let calls = 0;
    f.env.DB.prepare = sql => {
      const decorate = statement => ({ ...statement, bind: (...values) => decorate(statement.bind(...values)), run: async () => {
        if (/^UPDATE crew_jobs SET lease_until/.test(sql)) { calls++; f.clock.now = f.start + 101; }
        return statement.run();
      } });
      return decorate(prepare(sql));
    };
    const outcome = await renewCrewLease(f.env, GRANT, { worker_id: f.worker.worker_id, worker_token: f.worker.worker_token,
      job_id: job.job_id, lease_token: lease.lease_token, lease_seconds: 900 }).then(value => ({ value }), error => ({ error }));
    assert.equal(calls, 1);
    assert.deepEqual(snapshot(), original, 'a deadline refusal must not hide a committed lease change');
    assert.equal(outcome.error?.reason, 'lease_unavailable');
  });
}
