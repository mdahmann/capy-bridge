import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { environment } from './d1.mjs';
import { CREW_LIMITS, CrewError, crewTools, registerCrewWorker, listCrewWorkers, renewCrewWorker, renewCrewLease, authenticateCrewWorker, activeCrewWorker,
  enqueueCrewJob, listCrewJobs, getCrewJob, claimCrewJob, finishCrewJob, revokeCrewWorker, maintainCrew,
  crewNotificationEligible } from '../src/crew.mjs';

const NOW = 1796600000000, GRANT = 'grant_crew_test';
function setup() {
  const env = { ...environment(), DOT_ROUTING_ENABLED: 'true' };
  // These unit cases use a fixed logical epoch; execution-time SQL fences must
  // see the same clock. Later explicit call times still win via MAX(now, SQL now).
  env.DB.raw.function('strftime', (format, value) => {
    assert.equal(value, 'now');
    if (format === '%s') return String(Math.floor(NOW / 1000));
    assert.equal(format, '%f');
    const at = new Date(NOW);
    return `${String(at.getUTCSeconds()).padStart(2, '0')}.${String(at.getUTCMilliseconds()).padStart(3, '0')}`;
  });
  env.DB.raw.exec(readFileSync(new URL('../crew-schema.sql', import.meta.url), 'utf8'));
  for (const grant of [GRANT, 'grant_other']) {
    env.DB.raw.prepare('INSERT INTO oauth_tokens (hash, kind, client_id, grant_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(grant, 'access', 'client_test', grant, NOW, NOW + 172800000);
    env.DB.raw.prepare("INSERT INTO oauth_grant_identities (grant_id,identity_id,approved_at) VALUES (?,'legacy',?)").run(grant, NOW);
  }
  return env;
}
const identity = worker => ({ worker_id: worker.worker_id, worker_token: worker.worker_token });
const count = (env, table) => env.DB.raw.prepare('SELECT COUNT(*) AS n FROM ' + table).get().n;
const reason = expected => error => error instanceof CrewError && error.reason === expected;
async function workers(env) {
  const lead = await registerCrewWorker(env, GRANT, { name: 'Lead', role: 'lead' }, NOW);
  const research = await registerCrewWorker(env, GRANT, { name: 'Research', role: 'research' }, NOW);
  const build = await registerCrewWorker(env, GRANT, { name: 'Builder', role: 'build' }, NOW);
  return { lead, research, build };
}
const enqueue = (env, lead, target, key = 'task-1', now = NOW) => enqueueCrewJob(env, GRANT,
  { ...identity(lead), target_worker_id: target.worker_id, request_id: key, prompt: 'Find the source.' }, now);
const claim = (env, target, job, now = NOW, lease = 30) => claimCrewJob(env, GRANT,
  { ...identity(target), job_id: job.job_id, lease_seconds: lease }, now);
const finish = (env, worker, job, lease, result = 'Found it.', now = NOW) => finishCrewJob(env, GRANT,
  { ...identity(worker), job_id: job.job_id, lease_token: lease.lease_token, result }, 'completed', now);

test('routing is absent unless explicitly enabled and names are not principal identifiers', async () => {
  const env = setup();
  delete env.DOT_ROUTING_ENABLED;
  assert.deepEqual(crewTools(env), []);
  await assert.rejects(registerCrewWorker(env, GRANT, { name: 'Lead' }, NOW), reason('routing_disabled'));
  env.DOT_ROUTING_ENABLED = 'true';
  const lead = await registerCrewWorker(env, GRANT, { name: 'Tundra', role: 'admin' }, NOW);
  assert.match(lead.worker_id, /^wrk_/);
  const stored = env.DB.raw.prepare('SELECT * FROM crew_workers WHERE id = ?').get(lead.worker_id);
  assert.equal(stored.grant_id, GRANT);
  assert.notEqual(stored.token_hash, lead.worker_token);
  assert.equal(stored.token_hash.length, 64);
  assert.equal(JSON.stringify(stored).includes(lead.worker_token), false);
});

test('registration requires a live persisted grant and bounds worker count atomically', async () => {
  const env = setup();
  await assert.rejects(registerCrewWorker(env, 'missing', { name: 'Lead' }, NOW), reason('worker_admission_refused'));
  const attempts = await Promise.allSettled(Array.from({ length: 24 }, (_, n) => registerCrewWorker(env, GRANT, { name: 'Worker ' + n }, NOW)));
  assert.equal(attempts.filter(r => r.status === 'fulfilled').length, 16);
  assert.equal(count(env, 'crew_workers'), 16);
});

test('revoked workers count against a per-grant stored cap so one grant cannot exhaust the shared table', async () => {
  const env = setup();
  for (let n = 0; n < CREW_LIMITS.storedWorkers; n++) {
    const worker = await registerCrewWorker(env, GRANT, { name: 'Churn ' + n }, NOW);
    await revokeCrewWorker(env, GRANT, identity(worker), NOW);
  }
  assert.equal(count(env, 'crew_workers'), CREW_LIMITS.storedWorkers);
  await assert.rejects(registerCrewWorker(env, GRANT, { name: 'One more' }, NOW), reason('worker_admission_refused'));
  const other = await registerCrewWorker(env, 'grant_other', { name: 'Other lead' }, NOW);
  assert.match(other.worker_id, /^wrk_/);
  await maintainCrew(env, NOW + CREW_LIMITS.retentionMs);
  assert.match((await registerCrewWorker(env, GRANT, { name: 'After retention' }, NOW + CREW_LIMITS.retentionMs)).worker_id, /^wrk_/);
});

test('a task and minimal notification commit together for only the chosen worker', async () => {
  const env = setup(), { lead, research, build } = await workers(env);
  const job = await enqueue(env, lead, research);
  const notifications = env.DB.raw.prepare('SELECT * FROM crew_notifications').all();
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].worker_id, research.worker_id);
  assert.equal(notifications[0].kind, 'task_available');
  assert.equal(await crewNotificationEligible(env, notifications[0], NOW), true);
  assert.equal(JSON.stringify(notifications).includes('Find the source.'), false);
  assert.equal(JSON.stringify(notifications).includes(lead.worker_token), false);
  assert.deepEqual(await listCrewJobs(env, GRANT, identity(build), NOW), { jobs: [] });
  assert.equal((await listCrewJobs(env, GRANT, identity(lead), NOW)).jobs[0].job_id, job.job_id);
  assert.equal((await getCrewJob(env, GRANT, { ...identity(research), job_id: job.job_id }, NOW)).prompt, 'Find the source.');
  await assert.rejects(getCrewJob(env, GRANT, { ...identity(build), job_id: job.job_id }, NOW), reason('job_unavailable'));
});

test('failure to insert the outbox rolls back the task write', async () => {
  const env = setup(), { lead, research } = await workers(env);
  env.DB.raw.exec("CREATE TRIGGER deny_notice BEFORE INSERT ON crew_notifications BEGIN SELECT RAISE(ABORT, 'test failure'); END;");
  await assert.rejects(enqueue(env, lead, research));
  assert.equal(count(env, 'crew_jobs'), 0);
  assert.equal(count(env, 'crew_notifications'), 0);
});

test('duplicate enqueue converges, but request-id reuse with changed content is refused', async () => {
  const env = setup(), { lead, research } = await workers(env);
  const results = await Promise.all(Array.from({ length: 12 }, () => enqueue(env, lead, research)));
  assert.equal(new Set(results.map(row => row.job_id)).size, 1);
  assert.equal(results.filter(row => !row.duplicate).length, 1);
  assert.equal(count(env, 'crew_jobs'), 1);
  assert.equal(count(env, 'crew_notifications'), 1);
  await assert.rejects(enqueueCrewJob(env, GRANT, { ...identity(lead), target_worker_id: research.worker_id,
    request_id: 'task-1', prompt: 'Changed task.' }, NOW), reason('idempotency_conflict'));
});

test('wrong grant, worker token, and cross-grant target cannot read or enqueue', async () => {
  const env = setup(), { lead, research } = await workers(env);
  const other = await registerCrewWorker(env, 'grant_other', { name: 'Other' }, NOW);
  await assert.rejects(enqueueCrewJob(env, GRANT, { ...identity(lead), target_worker_id: other.worker_id,
    request_id: 'cross-grant', prompt: 'No.' }, NOW), reason('job_admission_refused'));
  await assert.rejects(enqueueCrewJob(env, GRANT, { worker_id: lead.worker_id, worker_token: research.worker_token,
    target_worker_id: research.worker_id, request_id: 'wrong-token', prompt: 'No.' }, NOW), reason('job_admission_refused'));
  await assert.rejects(authenticateCrewWorker(env, 'grant_other', lead.worker_id, lead.worker_token, NOW), reason('worker_unavailable'));
  assert.equal(count(env, 'crew_jobs'), 0);
});

test('concurrent claims have one winner; other workers and stale capabilities fail', async () => {
  const env = setup(), { lead, research, build } = await workers(env), job = await enqueue(env, lead, research);
  await assert.rejects(claim(env, build, job), reason('job_not_claimable'));
  const attempts = await Promise.allSettled(Array.from({ length: 12 }, () => claim(env, research, job)));
  const winners = attempts.filter(r => r.status === 'fulfilled');
  assert.equal(winners.length, 1);
  assert.equal(winners[0].value.prompt, 'Find the source.');
  assert.equal(count(env, 'crew_notifications'), 0);
  const stored = env.DB.raw.prepare('SELECT * FROM crew_jobs').get();
  assert.equal(stored.attempts, 1);
  assert.notEqual(stored.lease_hash, winners[0].value.lease_token);
  assert.equal(JSON.stringify(stored).includes(winners[0].value.lease_token), false);
});

test('completion routes once to the requester, with exact idempotence', async () => {
  const env = setup(), { lead, research } = await workers(env), job = await enqueue(env, lead, research), lease = await claim(env, research, job);
  const done = await finish(env, research, job, lease);
  assert.equal(done.state, 'completed');
  assert.deepEqual(await finish(env, research, job, lease, 'Found it.', NOW + 90000), done);
  await assert.rejects(finish(env, research, job, lease, 'Actually changed.'), reason('lease_unavailable_or_result_conflict'));
  const notices = env.DB.raw.prepare('SELECT * FROM crew_notifications').all();
  assert.equal(notices.length, 1);
  assert.equal(notices[0].worker_id, lead.worker_id);
  assert.equal(notices[0].kind, 'task_result');
  assert.equal(await crewNotificationEligible(env, notices[0], NOW), true);
  assert.equal(JSON.stringify(notices).includes('Found it.'), false);
  assert.equal((await getCrewJob(env, GRANT, { ...identity(lead), job_id: job.job_id }, NOW)).result, 'Found it.');
});

test('completion outbox rollback leaves the lease usable', async () => {
  const env = setup(), { lead, research } = await workers(env), job = await enqueue(env, lead, research), lease = await claim(env, research, job);
  env.DB.raw.exec("CREATE TRIGGER deny_result BEFORE INSERT ON crew_notifications WHEN NEW.kind = 'task_result' BEGIN SELECT RAISE(ABORT, 'test failure'); END;");
  await assert.rejects(finish(env, research, job, lease));
  assert.equal(env.DB.raw.prepare('SELECT state FROM crew_jobs').get().state, 'leased');
  env.DB.raw.exec('DROP TRIGGER deny_result');
  assert.equal((await finish(env, research, job, lease)).state, 'completed');
});

test('lease expiration rejects completion without waiting for maintenance', async () => {
  const env = setup(), { lead, research } = await workers(env), job = await enqueue(env, lead, research), lease = await claim(env, research, job);
  await assert.rejects(finish(env, research, job, lease, 'Late.', NOW + 30000), reason('lease_unavailable_or_result_conflict'));
  await maintainCrew(env, NOW + 30000);
  const next = await claim(env, research, job, NOW + 30000);
  assert.notEqual(next.lease_token, lease.lease_token);
  await assert.rejects(finish(env, research, job, lease, 'Old lease.', NOW + 30001), reason('lease_unavailable_or_result_conflict'));
  assert.equal((await finish(env, research, job, next, 'New lease.', NOW + 30001)).state, 'completed');
});

test('expired leases requeue at most three claims and then report failure', async () => {
  const env = setup(), { lead, research } = await workers(env), job = await enqueue(env, lead, research);
  let lastNotice;
  for (let n = 0; n < 3; n++) {
    const time = NOW + n * 30000;
    lastNotice = env.DB.raw.prepare('SELECT * FROM crew_notifications WHERE kind = ?').get('task_available');
    assert.equal(await crewNotificationEligible(env, lastNotice, time), true);
    const lease = await claim(env, research, job, time);
    assert.equal(lease.attempts, n + 1);
    await maintainCrew(env, time + 30000);
    assert.equal(await crewNotificationEligible(env, lastNotice, time + 30000), false);
  }
  const row = env.DB.raw.prepare('SELECT * FROM crew_jobs').get();
  assert.equal(row.state, 'failed');
  assert.equal(row.terminal_reason, 'lease_attempts_exhausted');
  assert.equal(env.DB.raw.prepare('SELECT worker_id FROM crew_notifications WHERE kind = ?').get('task_result').worker_id, lead.worker_id);
  await assert.rejects(claim(env, research, job, NOW + 90000), reason('job_not_claimable'));
});

test('job expiry prevents claims and notifies requester even without an active lease', async () => {
  const env = setup(), { lead, research } = await workers(env);
  const job = await enqueueCrewJob(env, GRANT, { ...identity(lead), target_worker_id: research.worker_id,
    request_id: 'short', prompt: 'Brief task', ttl_seconds: 60 }, NOW);
  const notice = env.DB.raw.prepare('SELECT * FROM crew_notifications').get();
  assert.equal(await crewNotificationEligible(env, notice, NOW + 60000), false);
  await assert.rejects(claim(env, research, job, NOW + 60000), reason('job_not_claimable'));
  await maintainCrew(env, NOW + 60000);
  assert.equal(env.DB.raw.prepare('SELECT state FROM crew_jobs').get().state, 'expired');
  assert.equal(env.DB.raw.prepare('SELECT kind FROM crew_notifications').get().kind, 'task_result');
});

test('worker revocation cancels active work and invalidates pending callback eligibility', async () => {
  const env = setup(), { lead, research } = await workers(env), job = await enqueue(env, lead, research);
  const notice = env.DB.raw.prepare('SELECT * FROM crew_notifications').get(), lease = await claim(env, research, job);
  await revokeCrewWorker(env, GRANT, identity(research), NOW + 1);
  assert.equal(await crewNotificationEligible(env, notice, NOW + 1), false);
  assert.equal(await activeCrewWorker(env, GRANT, research.worker_id, NOW + 1), null);
  await assert.rejects(finish(env, research, job, lease, 'No.', NOW + 1), reason('lease_unavailable_or_result_conflict'));
  assert.equal(env.DB.raw.prepare('SELECT state FROM crew_jobs').get().state, 'cancelled');
  const resultNotice = env.DB.raw.prepare('SELECT * FROM crew_notifications WHERE kind = ?').get('task_result');
  assert.equal(resultNotice.worker_id, lead.worker_id);
  assert.equal(await crewNotificationEligible(env, resultNotice, NOW + 1), true);
});

test('revoking requester cancels recipient lease and prevents a result wake', async () => {
  const env = setup(), { lead, research } = await workers(env), job = await enqueue(env, lead, research), lease = await claim(env, research, job);
  await revokeCrewWorker(env, GRANT, identity(lead), NOW + 1);
  await assert.rejects(finish(env, research, job, lease, 'No.', NOW + 1), reason('lease_unavailable_or_result_conflict'));
  assert.equal(count(env, 'crew_notifications'), 0);
});

test('grant revocation takes effect for claims, reads, renewals, and notifications immediately', async () => {
  const env = setup(), { lead, research } = await workers(env), job = await enqueue(env, lead, research);
  const notice = env.DB.raw.prepare('SELECT * FROM crew_notifications').get();
  env.DB.raw.prepare('DELETE FROM oauth_tokens WHERE grant_id = ?').run(GRANT);
  assert.equal(await crewNotificationEligible(env, notice, NOW), false);
  await assert.rejects(claim(env, research, job), reason('job_not_claimable'));
  await assert.rejects(getCrewJob(env, GRANT, { ...identity(lead), job_id: job.job_id }, NOW), reason('job_unavailable'));
  await assert.rejects(renewCrewWorker(env, GRANT, identity(lead), NOW), reason('worker_unavailable'));
  await maintainCrew(env, NOW);
  assert.equal(env.DB.raw.prepare('SELECT state FROM crew_jobs').get().state, 'cancelled');
  assert.equal(count(env, 'crew_notifications'), 0);
});

test('worker TTL is bounded, renewal preserves identity, and expired workers cannot renew', async () => {
  const env = setup();
  await assert.rejects(registerCrewWorker(env, GRANT, { name: 'Too long', ttl_seconds: 86401 }, NOW), reason('invalid_arguments'));
  const worker = await registerCrewWorker(env, GRANT, { name: 'Short', ttl_seconds: 300 }, NOW);
  const renewed = await renewCrewWorker(env, GRANT, { ...identity(worker), ttl_seconds: 600 }, NOW + 100000);
  assert.equal(renewed.worker_id, worker.worker_id);
  assert.equal(renewed.expires_at, new Date(NOW + 700000).toISOString());
  assert.equal((await renewCrewWorker(env, GRANT, { ...identity(worker), ttl_seconds: 300 }, NOW + 100000)).expires_at, renewed.expires_at);
  await assert.rejects(renewCrewWorker(env, GRANT, identity(worker), NOW + 700000), reason('worker_unavailable'));
});

test('worker directory is scoped to the live grant and does not reveal capabilities', async () => {
  const env = setup(), { lead, research, build } = await workers(env);
  await registerCrewWorker(env, 'grant_other', { name: 'Private worker' }, NOW);
  await revokeCrewWorker(env, GRANT, identity(build), NOW);
  const directory = await listCrewWorkers(env, GRANT, {}, NOW);
  assert.deepEqual(directory.workers.map(w => w.worker_id).sort(), [lead.worker_id, research.worker_id].sort());
  assert.equal(JSON.stringify(directory).includes(lead.worker_token), false);
  assert.equal(JSON.stringify(directory).includes('token_hash'), false);
  env.DB.raw.prepare('DELETE FROM oauth_tokens WHERE grant_id = ?').run(GRANT);
  assert.deepEqual(await listCrewWorkers(env, GRANT, {}, NOW), { workers: [] });
});

test('long work can renew its lease, but expiry and wrong-token attempts cannot revive it', async () => {
  const env = setup(), { lead, research } = await workers(env), job = await enqueue(env, lead, research), lease = await claim(env, research, job);
  const args = { ...identity(research), job_id: job.job_id, lease_token: lease.lease_token, lease_seconds: 900 };
  const renewed = await renewCrewLease(env, GRANT, args, NOW + 20000);
  assert.equal(renewed.lease_expires_at, new Date(NOW + 920000).toISOString());
  assert.equal((await renewCrewLease(env, GRANT, { ...args, lease_seconds: 30 }, NOW + 25000)).lease_expires_at, renewed.lease_expires_at);
  await maintainCrew(env, NOW + 60000);
  assert.equal(env.DB.raw.prepare('SELECT state FROM crew_jobs').get().state, 'leased');
  await assert.rejects(renewCrewLease(env, GRANT, { ...args, lease_token: lead.worker_token }, NOW + 60000), reason('lease_unavailable'));
  assert.equal((await finish(env, research, job, lease, 'Long task finished.', NOW + 60000)).state, 'completed');
  await assert.rejects(renewCrewLease(env, GRANT, args, NOW + 70000), reason('lease_unavailable'));
  const nextJob = await enqueue(env, lead, research, 'next');
  const nextLease = await claim(env, research, nextJob);
  await assert.rejects(renewCrewLease(env, GRANT, { ...identity(research), job_id: nextJob.job_id, lease_token: nextLease.lease_token }, NOW + 30000), reason('lease_unavailable'));
});

test('lease renewal cannot extend beyond the job deadline', async () => {
  const env = setup(), { lead, research } = await workers(env);
  const job = await enqueueCrewJob(env, GRANT, { ...identity(lead), target_worker_id: research.worker_id,
    request_id: 'short-renew', prompt: 'Brief task', ttl_seconds: 60 }, NOW);
  const lease = await claim(env, research, job);
  const renewed = await renewCrewLease(env, GRANT, { ...identity(research), job_id: job.job_id,
    lease_token: lease.lease_token, lease_seconds: 900 }, NOW + 20000);
  assert.equal(renewed.lease_expires_at, new Date(NOW + 60000).toISOString());
});

test('queue capacity is checked atomically and duplicates remain available at capacity', async () => {
  const env = setup(), { lead, research } = await workers(env);
  const attempts = await Promise.allSettled(Array.from({ length: 48 }, (_, n) => enqueue(env, lead, research, 'task-' + n)));
  assert.equal(attempts.filter(r => r.status === 'fulfilled').length, 32);
  assert.equal(count(env, 'crew_jobs'), 32);
  const known = env.DB.raw.prepare('SELECT request_key FROM crew_jobs LIMIT 1').get().request_key;
  assert.equal((await enqueue(env, lead, research, known)).duplicate, true);
});

test('maintenance removes old terminal jobs and notifications after bounded retention', async () => {
  const env = setup(), { lead, research } = await workers(env), job = await enqueue(env, lead, research), lease = await claim(env, research, job);
  await finish(env, research, job, lease);
  await maintainCrew(env, NOW + 86400001);
  assert.equal(count(env, 'crew_jobs'), 0);
  assert.equal(count(env, 'crew_notifications'), 0);
});

test('tool wrappers return fixed errors and never include submitted tokens', async () => {
  const env = setup(), tools = crewTools(env), register = tools.find(t => t.name === 'bridge_worker_register');
  const result = await register.run(env, { name: 'Bad\nName' }, GRANT);
  assert.equal(result.isError, true);
  assert.deepEqual(result.structuredContent, { error: { code: 'invalid_arguments' } });
  for (const tool of tools) assert.equal(tool.inputSchema.additionalProperties, false);
  assert.equal(tools.find(t => t.name === 'bridge_worker_revoke').annotations.destructiveHint, true);
});
