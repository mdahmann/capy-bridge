// Readiness is an observation, not a worker credential or proof that a host woke a chat.
// These checks run the real SQL against SQLite and use no live Capy or ChatGPT services.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { environment } from './d1.mjs';
import { identityEnvironment, connection } from './identity-fixtures.mjs';
import { workerReadiness } from '../src/worker-readiness.mjs';
import { delegateConnection, CONNECTION_DELEGATION_ACK } from '../src/crew-connection-delegation.mjs';
import { registerCrewWorker, enqueueCrewJob, claimCrewJob, finishCrewJob } from '../src/crew.mjs';

const NOW = Date.now(), HOUR = 3_600_000, DAY = 24 * HOUR;
const GRANT = 'grant_readiness_own', OTHER = 'grant_readiness_other';
const FLAG = 'CREW_CONNECTION_DELEGATION_ENABLED';
const identity = worker => ({ worker_id: worker.worker_id, worker_token: worker.worker_token });
const iso = value => new Date(value).toISOString();

function setup(t, { delegation = true, schema = true } = {}) {
  const clock = { now: NOW };
  t.mock.method(Date, 'now', () => clock.now);
  const env = { ...environment(), DOT_ROUTING_ENABLED: 'true', OWNERSHIP_ENABLED: 'false' };
  if (delegation) env[FLAG] = 'true';
  if (schema) env.DB.raw.exec(readFileSync(new URL('../crew-connection-delegation-schema.sql', import.meta.url), 'utf8'));
  env.DB.raw.function('strftime', (format, value) => {
    assert.equal(value, 'now');
    if (format === '%s') return String(Math.floor(clock.now / 1000));
    assert.equal(format, '%f');
    const at = new Date(clock.now);
    return `${String(at.getUTCSeconds()).padStart(2, '0')}.${String(at.getUTCMilliseconds()).padStart(3, '0')}`;
  });
  for (const grant of [GRANT, OTHER]) {
    env.DB.raw.prepare('INSERT INTO oauth_tokens (hash,kind,client_id,grant_id,created_at,expires_at) VALUES (?,?,?,?,?,?)')
      .run('secret-token-hash-' + grant, 'access', 'readiness-client', grant, NOW, NOW + DAY);
    env.DB.raw.prepare("INSERT INTO oauth_grant_identities (grant_id,identity_id,approved_at) VALUES (?,'legacy',?)").run(grant, NOW);
  }
  t.after(() => env.DB.raw.close());
  return { env, clock };
}
const enroll = (env, name, grant = GRANT, ttl = 86400) => registerCrewWorker(env, grant,
  { name, role: 'worker', ttl_seconds: ttl }, NOW);
const delegate = (env, worker, permissions = ['read', 'claim', 'finish'], extra = {}, grant = GRANT) =>
  delegateConnection(env, grant, { ...identity(worker), permissions,
    acknowledgement: CONNECTION_DELEGATION_ACK, ...extra }, NOW);
const workerView = (report, worker) => report.workers.find(item => item.worker_id === worker.worker_id);
const assertUnavailable = report => {
  assert.equal(report.status, 'unavailable');
  assert.equal(report.workers, null);
  assert.equal(typeof report.reason, 'string');
  assert.equal(report.chat_wake, 'not_observed');
};

test('readiness does not query storage when queue routing is absent or not the exact true string', async () => {
  for (const routing of [undefined, false, true, 'false', 'TRUE', '1']) {
    const env = { DOT_ROUTING_ENABLED: routing, [FLAG]: 'true', OWNERSHIP_ENABLED: true, CONTINUITY_ENABLED: 'TRUE',
      DB: { prepare() { throw new Error('disabled routing must not read storage'); } } };
    const report = await workerReadiness(env, GRANT, NOW);
    assert.equal(report.status, 'disabled');
    assert.equal(report.configuration.queue_routing, false);
    assert.equal(report.configuration.ownership, false);
    assert.equal(report.configuration.continuity, false);
    assert.equal(report.workers, null);
    assert.equal(report.chat_wake, 'not_observed');
    assert.equal(report.scheduled_run, 'not_observed');
  }
});

test('a queue connection can report disabled delegation without its optional schema', async t => {
  const { env } = setup(t, { delegation: false, schema: false });
  const worker = await enroll(env, 'Capability-protected worker');
  const prepare = env.DB.prepare.bind(env.DB);
  env.DB.prepare = sql => {
    assert.doesNotMatch(sql, /crew_connection_(delegations|claims)/);
    return prepare(sql);
  };
  for (const flag of [undefined, false, true, 'false', 'TRUE', '1']) {
    env[FLAG] = flag;
    const report = await workerReadiness(env, GRANT, NOW);
    assert.equal(report.status, 'available');
    assert.equal(report.configuration.connection_delegation, false);
    assert.equal(workerView(report, worker).connection_authorization.state, 'disabled');
    assert.equal(workerView(report, worker).connection_authorization.can_process_queue, false);
    assert.equal(report.private_capability_availability, 'not_observed');
  }
});

test('readiness lists only live workers of this exact connection and cannot infer private capability access', async t => {
  const { env } = setup(t);
  const own = await enroll(env, 'Own'), expired = await enroll(env, 'Expired'), revoked = await enroll(env, 'Revoked');
  const foreign = await enroll(env, 'Foreign private name', OTHER);
  env.DB.raw.prepare('UPDATE crew_workers SET expires_at=? WHERE id=?').run(NOW, expired.worker_id);
  env.DB.raw.prepare('UPDATE crew_workers SET revoked_at=? WHERE id=?').run(NOW, revoked.worker_id);
  env.DB.raw.prepare('INSERT INTO crew_chat_routes (worker_id,grant_id,route_id,created_at) VALUES (?,?,?,?)')
    .run(own.worker_id, GRANT, 'chat_known_correlation_without_authority', NOW);
  const report = await workerReadiness(env, GRANT, NOW);
  assert.equal(report.status, 'available');
  assert.deepEqual(report.workers.map(worker => worker.worker_id), [own.worker_id]);
  const auth = workerView(report, own).connection_authorization;
  assert.equal(auth.state, 'not_delegated');
  assert.equal(auth.can_read, false);
  assert.equal(auth.can_process_queue, false);
  assert.equal(report.private_capability_availability, 'not_observed');
  assert.equal(report.connection_authority, 'shared_oauth_connection_queue_only');
  assert.equal(report.assessment_scope, 'connection_delegated_queue_processing');
  const encoded = JSON.stringify(report);
  for (const hidden of [foreign.worker_id, foreign.worker_token, foreign.name, own.worker_token,
    'chat_known_correlation_without_authority', GRANT, OTHER]) assert.equal(encoded.includes(hidden), false, hidden);
});

test('a live approval reports separate read, process, and target-limited enqueue permissions with real deadlines', async t => {
  const { env } = setup(t), lead = await enroll(env, 'Lead', GRANT, 3600), target = await enroll(env, 'Target');
  await delegate(env, lead, ['read', 'claim', 'finish', 'enqueue'], { ttl_seconds: 600, allow_target_worker_ids: [target.worker_id] });
  const report = await workerReadiness(env, GRANT, NOW);
  const worker = workerView(report, lead), auth = worker.connection_authorization;
  assert.equal(worker.expires_at, iso(NOW + HOUR));
  assert.equal(worker.expires_within_one_hour, true);
  assert.equal(workerView(report, target).expires_within_one_hour, false);
  assert.equal(auth.state, 'active');
  assert.equal(auth.expires_at, iso(NOW + 600_000));
  assert.deepEqual(new Set(auth.permissions), new Set(['read', 'claim', 'finish', 'enqueue']));
  assert.equal(auth.can_read, true);
  assert.equal(auth.can_process_queue, true);
  assert.equal(auth.can_enqueue, true);
  assert.equal(auth.active_target_count, 1);
  assert.equal(report.chat_wake, 'not_observed');
  assert.equal(report.scheduled_run, 'not_observed');
});

test('read-only approval never appears able to process work and expired targets remove enqueue availability', async t => {
  const { env } = setup(t), reader = await enroll(env, 'Reader'), lead = await enroll(env, 'Lead'), target = await enroll(env, 'Target');
  await delegate(env, reader, ['read']);
  await delegate(env, lead, ['enqueue'], { allow_target_worker_ids: [target.worker_id] });
  let report = await workerReadiness(env, GRANT, NOW);
  const read = workerView(report, reader).connection_authorization;
  assert.equal(read.state, 'active');
  assert.equal(read.can_read, true);
  assert.equal(read.can_process_queue, false);
  assert.equal(read.can_enqueue, false);
  assert.equal(workerView(report, lead).connection_authorization.can_enqueue, true);
  env.DB.raw.prepare('UPDATE crew_workers SET expires_at=? WHERE id=?').run(NOW, target.worker_id);
  report = await workerReadiness(env, GRANT, NOW);
  assert.equal(workerView(report, lead).connection_authorization.can_enqueue, false);
  assert.equal(workerView(report, lead).connection_authorization.active_target_count, 0);
});

test('revocation, approval expiry, token rotation, and identity mismatch each remove connection queue authority', async t => {
  const { env } = setup(t);
  const scenarios = [
    ['revoked', 'UPDATE crew_connection_delegations SET revoked_at=? WHERE worker_id=?', NOW],
    ['expired', 'UPDATE crew_connection_delegations SET expires_at=? WHERE worker_id=?', NOW],
    ['worker_credential_changed', 'UPDATE crew_workers SET token_hash=? WHERE id=?', 'secret-rotated-worker-hash'],
    ['identity_mismatch', 'UPDATE crew_connection_delegations SET identity_id=? WHERE worker_id=?', 'unrelated_identity'],
  ];
  for (const [state, sql, value] of scenarios) {
    const worker = await enroll(env, state);
    await delegate(env, worker);
    env.DB.raw.prepare(sql).run(value, worker.worker_id);
    const auth = workerView(await workerReadiness(env, GRANT, NOW), worker).connection_authorization;
    assert.equal(auth.state, state);
    assert.deepEqual(auth.permissions, []);
    assert.equal(auth.can_read, false);
    assert.equal(auth.can_process_queue, false);
    assert.equal(auth.can_enqueue, false);
  }
});

test('missing, expired, unmapped, or wrong-identity grants cannot disclose worker observations', async t => {
  const { env } = setup(t);
  await enroll(env, 'Private worker');
  for (const grant of [null, '', 'x'.repeat(201), 'unknown-grant']) assertUnavailable(await workerReadiness(env, grant, NOW));
  env.DB.raw.prepare('UPDATE oauth_tokens SET expires_at=? WHERE grant_id=?').run(NOW, GRANT);
  assertUnavailable(await workerReadiness(env, GRANT, NOW));
  env.DB.raw.prepare('UPDATE oauth_tokens SET expires_at=? WHERE grant_id=?').run(NOW + DAY, GRANT);
  env.DB.raw.prepare('DELETE FROM oauth_grant_identities WHERE grant_id=?').run(GRANT);
  assertUnavailable(await workerReadiness(env, GRANT, NOW));
  env.DB.raw.prepare('INSERT INTO oauth_grant_identities (grant_id,identity_id,approved_at) VALUES (?,?,?)').run(GRANT, 'different_identity', NOW);
  assertUnavailable(await workerReadiness(env, GRANT, NOW));
});

test('an enabled but unapplied schema and storage failures are unavailable, without secret exception text or partial rows', async t => {
  const { env } = setup(t, { schema: false });
  await enroll(env, 'Existing worker');
  const missing = await workerReadiness(env, GRANT, NOW);
  assertUnavailable(missing);
  assert.equal(missing.reason, 'readiness_unavailable');
  env.DB.prepare = () => { throw new Error('secret failure SQL, credential, and private callback address'); };
  const failed = await workerReadiness(env, GRANT, NOW);
  assertUnavailable(failed);
  assert.equal(JSON.stringify(failed).includes('secret failure'), false);
  assert.equal(JSON.stringify(failed).includes('Existing worker'), false);
});

test('an incomplete optional delegation schema cannot advertise authority that the queue tools cannot use', async t => {
  const { env } = setup(t), worker = await enroll(env, 'Existing approval');
  await delegate(env, worker);
  assert.equal(workerView(await workerReadiness(env, GRANT, NOW), worker).connection_authorization.can_process_queue, true);
  env.DB.raw.exec('ALTER TABLE crew_connection_delegations DROP COLUMN revision');
  const report = await workerReadiness(env, GRANT, NOW);
  assertUnavailable(report);
  assert.equal(report.reason, 'readiness_unavailable');
});

test('a readiness read performs no cleanup, renewal, claims, delegation changes, or other storage mutation', async t => {
  const { env } = setup(t), worker = await enroll(env, 'Readiness worker');
  await delegate(env, worker);
  env.DB.raw.prepare('UPDATE crew_connection_delegations SET expires_at=? WHERE worker_id=?').run(NOW - 2 * DAY, worker.worker_id);
  const snapshot = () => JSON.stringify(env.DB.raw.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()
    .map(({ name }) => [name, env.DB.raw.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()]));
  const before = snapshot(), prepare = env.DB.prepare.bind(env.DB);
  let reads = 0;
  env.DB.prepare = sql => {
    assert.match(sql.trimStart(), /^(SELECT|WITH)\b/i);
    assert.doesNotMatch(sql, /\b(?:INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER|CREATE)\b/i);
    reads++;
    return prepare(sql);
  };
  env.DB.batch = () => { throw new Error('readiness may not run a write batch'); };
  const report = await workerReadiness(env, GRANT, NOW);
  assert.equal(report.status, 'available');
  assert.ok(reads > 0);
  assert.equal(snapshot(), before);
});

test('successful callback and completed queue job do not establish a chat wake, scheduled run, or credential persistence', async t => {
  const { env } = setup(t), lead = await enroll(env, 'Lead'), target = await enroll(env, 'Target');
  const approval = await delegate(env, target);
  const job = await enqueueCrewJob(env, GRANT, { ...identity(lead), target_worker_id: target.worker_id,
    request_id: 'private-readiness-task', prompt: 'Private task contents must not appear in readiness' }, NOW);
  const lease = await claimCrewJob(env, GRANT, { ...identity(target), job_id: job.job_id }, NOW);
  await finishCrewJob(env, GRANT, { ...identity(target), job_id: job.job_id, lease_token: lease.lease_token,
    result: 'Private result contents must not appear in readiness' }, 'completed', NOW);
  const sub = 'crewsub_readiness-private';
  env.DB.raw.prepare('INSERT INTO crew_subscriptions (id,grant_id,worker_id,callback,secret,revision,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(sub, GRANT, lead.worker_id, 'https://private-callback.example/secret', 'private-signing-ciphertext', 'private-subscription-revision', NOW, NOW + HOUR);
  env.DB.raw.prepare('INSERT INTO crew_deliveries (notification_id,sub_id,state,status,attempts,last_attempt_at,next_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run('evt_' + job.job_id + '_result', sub, 'delivered', 202, 1, NOW, NOW, NOW, NOW);
  const hashes = env.DB.raw.prepare('SELECT token_hash FROM crew_workers').all().map(row => row.token_hash);
  const report = await workerReadiness(env, GRANT, NOW), encoded = JSON.stringify(report);
  assert.equal(workerView(report, target).connection_authorization.can_process_queue, true);
  assert.equal(report.chat_wake, 'not_observed');
  assert.equal(report.scheduled_run, 'not_observed');
  assert.equal(report.private_capability_availability, 'not_observed');
  for (const secret of [GRANT, lead.worker_token, target.worker_token, ...hashes, lease.lease_token, approval.revision,
    'private-signing-ciphertext', 'private-subscription-revision', 'https://private-callback.example/secret',
    'Private task contents', 'Private result contents', job.job_id, sub]) {
    assert.equal(encoded.includes(secret), false, secret + ' must stay out of readiness');
  }
});

test('a grant expiring while storage is awaited cannot return stale ready workers', async t => {
  const { env, clock } = setup(t), worker = await enroll(env, 'Near expiry');
  await delegate(env, worker);
  env.DB.raw.prepare('UPDATE oauth_tokens SET expires_at=? WHERE grant_id=?').run(NOW + 100, GRANT);
  const prepare = env.DB.prepare.bind(env.DB);
  env.DB.prepare = sql => {
    const decorate = statement => ({ ...statement,
      bind: (...args) => decorate(statement.bind(...args)),
      first: async () => { const row = await statement.first(); clock.now += 101; return row; },
      all: async () => { const rows = await statement.all(); clock.now += 101; return rows; },
    });
    return decorate(prepare(sql));
  };
  assertUnavailable(await workerReadiness(env, GRANT, NOW));
});

test('worker and approval expiry during an awaited read are reflected before readiness is returned', async t => {
  const { env, clock } = setup(t), expiredWorker = await enroll(env, 'Expiring enrollment'), expiredApproval = await enroll(env, 'Expiring approval');
  await delegate(env, expiredWorker);
  await delegate(env, expiredApproval);
  env.DB.raw.prepare('UPDATE crew_workers SET expires_at=? WHERE id=?').run(NOW + 100, expiredWorker.worker_id);
  env.DB.raw.prepare('UPDATE crew_connection_delegations SET expires_at=? WHERE worker_id=?').run(NOW + 100, expiredApproval.worker_id);
  const prepare = env.DB.prepare.bind(env.DB);
  env.DB.prepare = sql => {
    const decorate = statement => ({ ...statement, bind: (...args) => decorate(statement.bind(...args)),
      all: async () => { const rows = await statement.all(); clock.now += 101; return rows; } });
    return decorate(prepare(sql));
  };
  const report = await workerReadiness(env, GRANT, NOW);
  assert.equal(report.status, 'available');
  assert.equal(workerView(report, expiredWorker), undefined);
  const auth = workerView(report, expiredApproval).connection_authorization;
  assert.equal(auth.state, 'expired');
  assert.equal(auth.can_process_queue, false);
});

test('feature shutdown while a read is awaited withholds its earlier authorization observations', async t => {
  const { env } = setup(t), worker = await enroll(env, 'Approved worker');
  await delegate(env, worker);
  const prepare = env.DB.prepare.bind(env.DB);
  env.DB.prepare = sql => {
    const decorate = statement => ({ ...statement, bind: (...args) => decorate(statement.bind(...args)),
      all: async () => { const rows = await statement.all(); env[FLAG] = 'false'; return rows; } });
    return decorate(prepare(sql));
  };
  const report = await workerReadiness(env, GRANT, NOW);
  assertUnavailable(report);
  assert.equal(report.reason, 'configuration_changed');
});

test('an over-limit worker set is unavailable instead of silently hiding eligible workers from the report', async t => {
  const { env } = setup(t);
  for (let index = 0; index < 17; index++) {
    env.DB.raw.prepare('INSERT INTO crew_workers (id,grant_id,name,role,token_hash,created_at,expires_at) VALUES (?,?,?,?,?,?,?)')
      .run('wrk_fixture_' + String(index).padStart(2, '0'), GRANT, 'Synthetic overflow', 'worker', 'private-fixture-hash', NOW, NOW + HOUR);
  }
  const report = await workerReadiness(env, GRANT, NOW);
  assertUnavailable(report);
  assert.equal(report.reason, 'readiness_unavailable');
});

test('rotating an OAuth token preserves exact-grant observations without asserting private capability persistence', async t => {
  const { env } = setup(t), worker = await enroll(env, 'Approved worker');
  await delegate(env, worker);
  env.DB.raw.prepare('UPDATE oauth_tokens SET expires_at=? WHERE grant_id=?').run(NOW, GRANT);
  env.DB.raw.prepare('INSERT INTO oauth_tokens (hash,kind,client_id,grant_id,created_at,expires_at) VALUES (?,?,?,?,?,?)')
    .run('secret-replacement-refresh-hash', 'refresh', 'readiness-client', GRANT, NOW, NOW + HOUR);
  const report = await workerReadiness(env, GRANT, NOW);
  assert.equal(report.status, 'available');
  assert.equal(workerView(report, worker).connection_authorization.can_process_queue, true);
  assert.equal(report.private_capability_availability, 'not_observed');
  assert.equal(JSON.stringify(report).includes('secret-replacement-refresh-hash'), false);
});

test('MCP bridge_status exposes readiness for its resolved identity without adding a write or leaking another connection', async t => {
  const env = identityEnvironment(false);
  env[FLAG] = 'true';
  env.DB.raw.exec(readFileSync(new URL('../crew-connection-delegation-schema.sql', import.meta.url), 'utf8'));
  t.after(() => env.DB.raw.close());
  const own = await connection(env, 'tundra_crew'), other = await connection(env, 'kiwi_crew');
  const ownWorker = await own.worker('Tundra worker'), otherWorker = await other.worker('Kiwi worker');
  const catalog = await own.catalog(), statusTool = catalog.find(tool => tool.name === 'bridge_status');
  assert.equal(statusTool.annotations.readOnlyHint, true);
  const before = env.DB.raw.prepare('SELECT COUNT(*) AS n FROM crew_workers').get().n;
  const result = await own.tool('bridge_status');
  assert.notEqual(result.isError, true);
  const status = result.structuredContent;
  assert.equal(status.health_scope, 'legacy_capy_events');
  assert.equal(status.crew.workers.active, 1);
  assert.equal(status.readiness.status, 'available');
  assert.deepEqual(status.readiness.workers.map(worker => worker.worker_id), [ownWorker.worker_id]);
  assert.equal(JSON.stringify(status).includes(otherWorker.worker_id), false);
  assert.equal(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM crew_workers').get().n, before);
});
