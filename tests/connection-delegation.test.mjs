// Public MCP acceptance checks. Real Worker/OAuth/SQLite code runs; no live services are used.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { identityEnvironment, connection, fakeIdentityCapy, HARBOR, HOME } from './identity-fixtures.mjs';
import { rpc, call } from './helpers.mjs';
import { maintainCrew } from '../src/crew.mjs';

const ACKNOWLEDGEMENT = 'allow_this_connection_to_act_as_this_worker';
const FLAG = 'CREW_CONNECTION_DELEGATION_ENABLED';
const TOOLS = [
  'bridge_worker_delegate_connection', 'bridge_worker_revoke_connection_delegation',
  'bridge_connection_worker_status', 'bridge_connection_task_list', 'bridge_connection_task_get',
  'bridge_connection_task_enqueue', 'bridge_connection_task_claim', 'bridge_connection_task_renew',
  'bridge_connection_task_complete', 'bridge_connection_task_fail',
];
const identity = worker => ({ worker_id: worker.worker_id, worker_token: worker.worker_token });
const ok = reply => {
  assert.ok(reply, 'MCP tool must return a result');
  assert.notEqual(reply.isError, true, JSON.stringify(reply));
  assert.ok(reply.structuredContent, 'tool must return structured content');
  return reply.structuredContent;
};
const failed = reply => {
  assert.equal(reply?.isError, true, JSON.stringify(reply));
  assert.ok(reply.structuredContent?.error?.code, 'failure needs a stable public reason');
  assert.notEqual(reply.structuredContent.error.code, 'tool_failed', 'a known denial must not become an unexpected exception');
  return reply.structuredContent.error.code;
};
const count = (env, table) => env.DB.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

async function setup(t, { identityId = 'tundra_crew', enabled = true, clocked = true } = {}) {
  const clock = { now: Date.now() };
  if (clocked) t.mock.method(Date, 'now', () => clock.now);
  const env = identityEnvironment();
  if (enabled) env[FLAG] = 'true';
  env.DB.raw.exec(readFileSync(new URL('../crew-connection-delegation-schema.sql', import.meta.url), 'utf8'));
  if (clocked) env.DB.raw.function('strftime', (format, value) => {
    assert.equal(value, 'now');
    if (format === '%s') return String(Math.floor(clock.now / 1000));
    assert.equal(format, '%f');
    const at = new Date(clock.now);
    return `${String(at.getUTCSeconds()).padStart(2, '0')}.${String(at.getUTCMilliseconds()).padStart(3, '0')}`;
  });
  t.after(() => env.DB.raw.close());
  const conn = await connection(env, identityId);
  const lead = await conn.worker('lead'), target = await conn.worker('target'), other = await conn.worker('other');
  return { env, conn, clock, lead, target, other };
}

async function delegate(conn, worker, extra = {}) {
  return conn.tool('bridge_worker_delegate_connection', {
    ...identity(worker), permissions: ['read', 'claim', 'finish'],
    acknowledgement: ACKNOWLEDGEMENT, ...extra,
  });
}
const enqueue = (conn, lead, target, key = 'task-1', extra = {}) => conn.tool('bridge_task_enqueue', {
  ...identity(lead), target_worker_id: target.worker_id, request_id: key,
  prompt: 'A synthetic connection-delegation acceptance check.', ...extra,
});
const claim = (conn, worker, job, key = 'claim-1', extra = {}) => conn.tool('bridge_connection_task_claim', {
  worker_id: worker.worker_id, job_id: job.job_id, request_id: key, lease_seconds: 300, ...extra,
});
const complete = (conn, worker, job, lease, result = 'Synthetic result.') => conn.tool('bridge_connection_task_complete', {
  worker_id: worker.worker_id, job_id: job.job_id, lease_token: lease.lease_token, result,
});

test('connection delegation is absent unless both exact feature flags are enabled', async t => {
  const f = await setup(t);
  for (const flag of [undefined, false, true, 'false', 'TRUE', '1']) {
    if (flag === undefined) delete f.env[FLAG];
    else f.env[FLAG] = flag;
    const names = (await f.conn.catalog()).map(tool => tool.name);
    for (const name of TOOLS) {
      assert.equal(names.includes(name), false, `${name} must be absent for ${String(flag)}`);
      const denied = await rpc(f.env, f.conn.access, 'tools/call', { name, arguments: {} });
      assert.equal(denied.body.error?.data?.reason, 'unknown_tool');
    }
  }
  f.env[FLAG] = 'true';
  f.env.DOT_ROUTING_ENABLED = 'false';
  const names = (await f.conn.catalog()).map(tool => tool.name);
  assert.equal(names.some(name => TOOLS.includes(name)), false);
});

test('OAuth alone cannot read or claim a capability-protected worker task', async t => {
  const { conn, lead, target } = await setup(t);
  const job = ok(await enqueue(conn, lead, target));
  assert.equal(failed(await conn.tool('bridge_connection_task_get', { worker_id: target.worker_id, job_id: job.job_id })), 'connection_delegation_unavailable');
  assert.equal(failed(await claim(conn, target, job)), 'connection_delegation_unavailable');
  assert.equal(failed(await conn.tool('bridge_task_get', { worker_id: target.worker_id, job_id: job.job_id })), 'invalid_arguments');
  assert.equal(ok(await conn.tool('bridge_task_get', { ...identity(target), job_id: job.job_id })).state, 'queued');
});

test('delegation requires the actual capability, explicit acknowledgement, and bounded schema', async t => {
  const { conn, lead, target } = await setup(t);
  const base = { ...identity(target), permissions: ['read'], acknowledgement: ACKNOWLEDGEMENT };
  const inputs = [
    { ...base, worker_token: lead.worker_token },
    { ...base, worker_token: 'X'.repeat(43) },
    { ...base, acknowledgement: 'yes' },
    { ...base, permissions: [] },
    { ...base, permissions: ['read', 'read'] },
    { ...base, permissions: ['ownership'] },
    { ...base, ttl_seconds: 299 },
    { ...base, ttl_seconds: 86401 },
    { ...base, ttl_seconds: '3600' },
    { ...base, permissions: ['enqueue'] },
    { ...base, permissions: ['enqueue'], allow_target_worker_ids: [] },
    { ...base, chat_id: 'trusted-chat' },
    { ...base, identity_id: 'legacy' },
  ];
  for (const args of inputs) failed(await conn.tool('bridge_worker_delegate_connection', args));
  assert.equal(failed(await conn.tool('bridge_connection_task_list', { worker_id: target.worker_id })), 'connection_delegation_unavailable');
  ok(await delegate(conn, target, { permissions: ['read'] }));
  const listed = ok(await conn.tool('bridge_connection_task_list', { worker_id: target.worker_id }));
  assert.deepEqual(listed.jobs, []);
});

test('same-grant connection authority completes a task without exposing the worker capability', async t => {
  const { env, conn, lead, target } = await setup(t);
  const opted = ok(await delegate(conn, target));
  const status = ok(await conn.tool('bridge_connection_worker_status', { worker_id: target.worker_id }));
  assert.match(JSON.stringify(status), /oauth_connection_delegation/);
  assert.match(JSON.stringify(status), /queue_only/);
  assert.equal(JSON.stringify([opted, status]).includes(target.worker_token), false);
  const job = ok(await enqueue(conn, lead, target));
  assert.equal(ok(await conn.tool('bridge_connection_task_get', { worker_id: target.worker_id, job_id: job.job_id })).state, 'queued');
  const lease = ok(await claim(conn, target, job));
  assert.match(lease.lease_token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(lease.attempts, 1);
  const result = ok(await complete(conn, target, job, lease));
  assert.equal(result.state, 'completed');
  assert.equal(result.result, 'Synthetic result.');
  const requesterRead = ok(await conn.tool('bridge_task_get', { ...identity(lead), job_id: job.job_id }));
  assert.equal(requesterRead.result, 'Synthetic result.');
  assert.equal(count(env, 'crew_notifications'), 1);
  assert.equal(env.DB.raw.prepare('SELECT kind FROM crew_notifications').get().kind, 'task_result');
  assert.equal(JSON.stringify([lease, result, requesterRead]).includes(target.worker_token), false);
});

test('read-only delegation cannot claim, finish, or enqueue and cannot read another worker task', async t => {
  const { conn, lead, target, other } = await setup(t);
  ok(await delegate(conn, target, { permissions: ['read'] }));
  const job = ok(await enqueue(conn, lead, target));
  assert.equal(ok(await conn.tool('bridge_connection_task_get', { worker_id: target.worker_id, job_id: job.job_id })).state, 'queued');
  assert.equal(failed(await claim(conn, target, job)), 'connection_delegation_unavailable');
  const legacyLease = ok(await conn.tool('bridge_task_claim', { ...identity(target), job_id: job.job_id }));
  failed(await complete(conn, target, job, legacyLease));
  failed(await conn.tool('bridge_connection_task_enqueue', { worker_id: target.worker_id, target_worker_id: other.worker_id,
    request_id: 'unapproved-create', prompt: 'Must not start.' }));
  const unrelated = ok(await enqueue(conn, lead, other, 'unrelated'));
  assert.equal(failed(await conn.tool('bridge_connection_task_get', { worker_id: target.worker_id, job_id: unrelated.job_id })), 'job_unavailable');
});

test('enqueue permission is restricted to explicit live same-grant targets and remains idempotent', async t => {
  const { env, conn, lead, target, other } = await setup(t);
  const second = await connection(env, 'tundra_crew'), foreign = await second.worker('foreign');
  failed(await delegate(conn, lead, { permissions: ['enqueue'], allow_target_worker_ids: [foreign.worker_id] }));
  ok(await delegate(conn, lead, { permissions: ['read', 'enqueue'], allow_target_worker_ids: [target.worker_id] }));
  const args = { worker_id: lead.worker_id, target_worker_id: target.worker_id, request_id: 'delegated-enqueue', prompt: 'Synthetic allowed job.' };
  const jobs = await Promise.all(Array.from({ length: 5 }, () => conn.tool('bridge_connection_task_enqueue', args).then(ok)));
  assert.equal(new Set(jobs.map(job => job.job_id)).size, 1);
  assert.equal(count(env, 'crew_jobs'), 1);
  assert.equal(count(env, 'crew_notifications'), 1);
  failed(await conn.tool('bridge_connection_task_enqueue', { ...args, prompt: 'Changed content.' }));
  failed(await conn.tool('bridge_connection_task_enqueue', { ...args, request_id: 'wrong-target', target_worker_id: other.worker_id }));
  failed(await conn.tool('bridge_connection_task_enqueue', { ...args, request_id: 'foreign-target', target_worker_id: foreign.worker_id }));
  assert.equal(count(env, 'crew_jobs'), 1);
});

test('a separate OAuth grant cannot use a delegation even for the same approved identity', async t => {
  const { env, conn, lead, target } = await setup(t);
  ok(await delegate(conn, target));
  const job = ok(await enqueue(conn, lead, target));
  for (const identityId of ['tundra_crew', 'legacy', 'kiwi_crew']) {
    const stranger = await connection(env, identityId);
    failed(await stranger.tool('bridge_connection_task_get', { worker_id: target.worker_id, job_id: job.job_id }));
    failed(await claim(stranger, target, job));
    failed(await delegate(stranger, target));
  }
  assert.equal(ok(await conn.tool('bridge_connection_task_get', { worker_id: target.worker_id, job_id: job.job_id })).state, 'queued');
});

test('delegated and capability claims race on one job and exactly one attempt wins', async t => {
  const { env, conn, lead, target } = await setup(t);
  ok(await delegate(conn, target));
  const job = ok(await enqueue(conn, lead, target));
  const calls = Array.from({ length: 5 }, (_, i) => claim(conn, target, job, `claim-race-${i}`));
  calls.push(conn.tool('bridge_task_claim', { ...identity(target), job_id: job.job_id }));
  const results = await Promise.all(calls);
  assert.equal(results.filter(reply => reply && reply.isError !== true).length, 1);
  const row = env.DB.raw.prepare('SELECT state,attempts FROM crew_jobs WHERE id=?').get(job.job_id);
  assert.deepEqual({ ...row }, { state: 'leased', attempts: 1 });
  assert.equal(count(env, 'crew_notifications'), 0);
});

test('lost claim responses retry the same receipt and reject changed request inputs', async t => {
  const { env, conn, lead, target } = await setup(t);
  ok(await delegate(conn, target));
  const job = ok(await enqueue(conn, lead, target));
  const first = ok(await claim(conn, target, job));
  assert.equal(first.duplicate, false);
  assert.equal(first.claim_disposition, 'admitted');
  const repeats = await Promise.all(Array.from({ length: 4 }, () => claim(conn, target, job).then(ok)));
  for (const reply of repeats) {
    assert.equal(reply.lease_token, first.lease_token);
    assert.equal(reply.attempts, 1);
    assert.equal(reply.lease_expires_at, first.lease_expires_at);
    assert.equal(reply.duplicate, true);
    assert.equal(reply.claim_disposition, 'retry_receipt');
  }
  assert.equal(failed(await claim(conn, target, job, 'claim-1', { lease_seconds: 600 })), 'idempotency_conflict');
  const anotherJob = ok(await enqueue(conn, lead, target, 'another-job'));
  assert.equal(failed(await claim(conn, target, anotherJob, 'claim-1')), 'idempotency_conflict');
  assert.equal(env.DB.raw.prepare('SELECT attempts FROM crew_jobs WHERE id=?').get(job.job_id).attempts, 1);
});

test('simultaneous retries of one claim admit one attempt and explicitly label every other response a receipt replay', async t => {
  const { env, conn, lead, target } = await setup(t);
  ok(await delegate(conn, target));
  const job = ok(await enqueue(conn, lead, target));
  const replies = await Promise.all(Array.from({ length: 5 }, () => claim(conn, target, job, 'one-execution-attempt').then(ok)));
  assert.equal(replies.filter(reply => reply.duplicate === false && reply.claim_disposition === 'admitted').length, 1);
  assert.equal(replies.filter(reply => reply.duplicate === true && reply.claim_disposition === 'retry_receipt').length, 4);
  assert.equal(new Set(replies.map(reply => reply.lease_token)).size, 1);
  assert.equal(env.DB.raw.prepare('SELECT attempts FROM crew_jobs WHERE id=?').get(job.job_id).attempts, 1);
  assert.equal(count(env, 'crew_connection_claims'), 1);
});

test('completion needs the exact lease; identical retries converge and changed results fail', async t => {
  const { env, conn, lead, target, other } = await setup(t);
  ok(await delegate(conn, target));
  const job = ok(await enqueue(conn, lead, target));
  const lease = ok(await claim(conn, target, job));
  failed(await complete(conn, target, job, { lease_token: other.worker_token }));
  failed(await conn.tool('bridge_connection_task_complete', { worker_id: target.worker_id, job_id: job.job_id, result: 'No lease' }));
  const first = ok(await complete(conn, target, job, lease));
  const repeated = ok(await complete(conn, target, job, lease));
  assert.equal(repeated.result, first.result);
  assert.equal(repeated.state, 'completed');
  failed(await complete(conn, target, job, lease, 'Conflicting result.'));
  assert.equal(count(env, 'crew_notifications'), 1);
});

test('revoking connection delegation immediately stops queue access without revoking the protected worker', async t => {
  const { conn, lead, target } = await setup(t);
  ok(await delegate(conn, target));
  const job = ok(await enqueue(conn, lead, target));
  const lease = ok(await claim(conn, target, job));
  failed(await conn.tool('bridge_worker_revoke_connection_delegation', { worker_id: target.worker_id, worker_token: lead.worker_token }));
  ok(await conn.tool('bridge_worker_revoke_connection_delegation', identity(target)));
  failed(await conn.tool('bridge_connection_task_get', { worker_id: target.worker_id, job_id: job.job_id }));
  failed(await claim(conn, target, job));
  failed(await complete(conn, target, job, lease));
  const existing = ok(await conn.tool('bridge_task_get', { ...identity(target), job_id: job.job_id }));
  assert.equal(existing.state, 'leased');
  const finished = ok(await conn.tool('bridge_task_complete', { ...identity(target), job_id: job.job_id,
    lease_token: lease.lease_token, result: 'Original capability remains authoritative.' }));
  assert.equal(finished.state, 'completed');
});

test('replacing delegation invalidates earlier delegated claims and retry receipts', async t => {
  const { conn, lead, target } = await setup(t);
  const approval = ok(await delegate(conn, target));
  const job = ok(await enqueue(conn, lead, target));
  const lease = ok(await claim(conn, target, job));
  ok(await delegate(conn, target, { ttl_seconds: 7200, expected_revision: approval.revision }));
  failed(await claim(conn, target, job));
  failed(await complete(conn, target, job, lease));
  assert.equal(ok(await conn.tool('bridge_task_get', { ...identity(target), job_id: job.job_id })).state, 'leased');
});

test('queue delegation never supplies a resource owner proof or broadens Kiwi project access', async t => {
  const f = await setup(t, { identityId: 'kiwi_crew' }), capy = fakeIdentityCapy(t);
  capy.threads.set('thread_harbor', { projectId: HARBOR, messages: [] });
  capy.threads.set('thread_home', { projectId: HOME, title: 'Out of scope', messages: [] });
  ok(await delegate(f.conn, f.target));
  const owner = ok(await f.conn.tool('bridge_owner_claim', { ...identity(f.target), resource_kind: 'thread', resource_id: 'thread_harbor' }));
  assert.equal(owner.owner.epoch, 1);
  const args = { threadId: 'thread_harbor', text: 'This must stay blocked.', clientKey: 'delegation-does-not-own',
    bridge_owner: { worker_id: f.target.worker_id, epoch: 1, request_id: 'delegation-does-not-own' } };
  failed(await f.conn.tool('capy_message_send', args));
  failed(await f.conn.tool('capy_message_send', { ...args, bridge_owner: { ...args.bridge_owner, connection_delegation: true } }));
  failed(await f.conn.tool('bridge_owner_claim', { worker_id: f.target.worker_id, resource_kind: 'thread', resource_id: 'thread_harbor' }));
  assert.equal(failed(await f.conn.tool('capy_thread_get', { threadId: 'thread_home' })), 'project_not_permitted');
  assert.equal(capy.calls.filter(row => row.method === 'POST').length, 0);
});

test('public status, failures, persisted records and logs do not expose long-lived capabilities', async t => {
  const { env, conn, lead, target } = await setup(t), logged = [];
  t.mock.method(console, 'log', (...args) => logged.push(args.join(' ')));
  t.mock.method(console, 'error', (...args) => logged.push(args.join(' ')));
  const granted = ok(await delegate(conn, target));
  const job = ok(await enqueue(conn, lead, target));
  const lease = ok(await claim(conn, target, job));
  const status = ok(await conn.tool('bridge_connection_worker_status', { worker_id: target.worker_id }));
  const denied = await conn.tool('bridge_connection_task_get', { worker_id: target.worker_id, job_id: 'job_missing' });
  failed(denied);
  const names = env.DB.raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'crew_%'").all().map(row => row.name);
  const stored = names.map(name => env.DB.raw.prepare(`SELECT * FROM ${name}`).all());
  const text = JSON.stringify({ granted, status, denied, stored, logged });
  for (const secret of [lead.worker_token, target.worker_token, lease.lease_token, conn.access, env.CAPY_API_KEY, env.TUNDRA_CREW_KEY, env.KIWI_CREW_KEY]) {
    assert.equal(text.includes(secret), false);
  }
});

test('disabled feature works against the original database without the optional migration', async t => {
  const env = identityEnvironment();
  t.after(() => env.DB.raw.close());
  const conn = await connection(env, 'tundra_crew'), worker = await conn.worker('original');
  assert.ok(worker.worker_token);
  assert.equal((await conn.catalog()).some(tool => TOOLS.includes(tool.name)), false);
  assert.equal(env.DB.raw.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='crew_connection_delegations'").get().n, 0);
  assert.equal(ok(await conn.tool('bridge_task_list', identity(worker))).jobs.length, 0);
});

test('delegation expiry is bounded by enrollment and OAuth lifetime without extending either', async t => {
  const { env, conn, clock, target } = await setup(t);
  const until = clock.now + 600_000;
  env.DB.raw.prepare('UPDATE crew_workers SET expires_at=? WHERE id=?').run(until, target.worker_id);
  const grantUntil = clock.now + 500_000;
  env.DB.raw.prepare('UPDATE oauth_tokens SET expires_at=? WHERE grant_id=?').run(grantUntil, conn.grant);
  ok(await delegate(conn, target, { ttl_seconds: 86400 }));
  const delegation = env.DB.raw.prepare('SELECT expires_at FROM crew_connection_delegations WHERE worker_id=?').get(target.worker_id);
  assert.ok(delegation.expires_at <= Math.min(until, grantUntil));
  assert.equal(env.DB.raw.prepare('SELECT expires_at FROM crew_workers WHERE id=?').get(target.worker_id).expires_at, until);
  assert.equal(env.DB.raw.prepare('SELECT expires_at FROM oauth_tokens WHERE grant_id=?').get(conn.grant).expires_at, grantUntil);
});

test('expired delegated leases cannot complete a later attempt or replay a lost-response receipt', async t => {
  const { env, conn, clock, lead, target } = await setup(t);
  ok(await delegate(conn, target));
  const job = ok(await enqueue(conn, lead, target));
  const first = ok(await claim(conn, target, job, 'claim-first', { lease_seconds: 30 }));
  clock.now += 30_001;
  await maintainCrew(env, clock.now);
  assert.equal(ok(await conn.tool('bridge_task_get', { ...identity(target), job_id: job.job_id })).state, 'queued');
  const second = ok(await claim(conn, target, job, 'claim-second'));
  assert.equal(second.attempts, 2);
  assert.notEqual(second.lease_token, first.lease_token);
  failed(await claim(conn, target, job, 'claim-first', { lease_seconds: 30 }));
  failed(await complete(conn, target, job, first));
  assert.equal(ok(await complete(conn, target, job, second)).state, 'completed');
});

for (const boundary of ['delegation', 'worker', 'grant', 'job']) {
  test(`${boundary} expiry while a delegated claim waits is checked at database execution`, async t => {
    const { env, conn, clock, lead, target } = await setup(t);
    ok(await delegate(conn, target));
    const job = ok(await enqueue(conn, lead, target)), deadline = clock.now + 1000;
    if (boundary === 'delegation') env.DB.raw.prepare('UPDATE crew_connection_delegations SET expires_at=? WHERE worker_id=?').run(deadline, target.worker_id);
    if (boundary === 'worker') env.DB.raw.prepare('UPDATE crew_workers SET expires_at=? WHERE id=?').run(deadline, target.worker_id);
    if (boundary === 'grant') env.DB.raw.prepare('UPDATE oauth_tokens SET expires_at=? WHERE grant_id=?').run(deadline, conn.grant);
    if (boundary === 'job') env.DB.raw.prepare('UPDATE crew_jobs SET expires_at=? WHERE id=?').run(deadline, job.job_id);
    clock.now = deadline - 1;
    const batch = env.DB.batch;
    let waited = false;
    env.DB.batch = async statements => {
      waited = true;
      clock.now = deadline + 1;
      return batch(statements);
    };
    failed(await claim(conn, target, job));
    assert.equal(waited, true);
    const row = env.DB.raw.prepare('SELECT state,attempts,lease_hash FROM crew_jobs WHERE id=?').get(job.job_id);
    assert.deepEqual({ ...row }, { state: 'queued', attempts: 0, lease_hash: null });
    assert.equal(count(env, 'crew_connection_claims'), 0);
  });
}

for (const change of ['delegation revoked', 'delegation replaced', 'worker revoked', 'worker token changed', 'grant revoked']) {
  test(`${change} after preflight prevents the delegated claim from committing`, async t => {
    const { env, conn, clock, lead, target } = await setup(t);
    ok(await delegate(conn, target));
    const job = ok(await enqueue(conn, lead, target)), batch = env.DB.batch;
    let changed = false;
    env.DB.batch = async statements => {
      if (!changed) {
        changed = true;
        if (change === 'delegation revoked') env.DB.raw.prepare('UPDATE crew_connection_delegations SET revoked_at=? WHERE worker_id=?').run(clock.now, target.worker_id);
        if (change === 'delegation replaced') env.DB.raw.prepare('UPDATE crew_connection_delegations SET revision=? WHERE worker_id=?').run('changed-revision', target.worker_id);
        if (change === 'worker revoked') env.DB.raw.prepare('UPDATE crew_workers SET revoked_at=? WHERE id=?').run(clock.now, target.worker_id);
        if (change === 'worker token changed') env.DB.raw.prepare('UPDATE crew_workers SET token_hash=? WHERE id=?').run('0'.repeat(64), target.worker_id);
        if (change === 'grant revoked') env.DB.raw.prepare('DELETE FROM oauth_tokens WHERE grant_id=?').run(conn.grant);
      }
      return batch(statements);
    };
    failed(await claim(conn, target, job));
    assert.equal(changed, true);
    assert.equal(env.DB.raw.prepare('SELECT attempts FROM crew_jobs WHERE id=?').get(job.job_id).attempts, 0);
    assert.equal(count(env, 'crew_connection_claims'), 0);
  });
}

test('delegation revoked during completion preflight cannot commit a result or outbox notification', async t => {
  const { env, conn, clock, lead, target } = await setup(t);
  ok(await delegate(conn, target));
  const job = ok(await enqueue(conn, lead, target)), lease = ok(await claim(conn, target, job));
  const batch = env.DB.batch;
  env.DB.batch = async statements => {
    env.DB.raw.prepare('UPDATE crew_connection_delegations SET revoked_at=? WHERE worker_id=?').run(clock.now, target.worker_id);
    return batch(statements);
  };
  failed(await complete(conn, target, job, lease));
  const row = env.DB.raw.prepare('SELECT state,result FROM crew_jobs WHERE id=?').get(job.job_id);
  assert.deepEqual({ ...row }, { state: 'leased', result: null });
  assert.equal(count(env, 'crew_notifications'), 0);
});

test('delegation expiry between claim receipt insertion and job update rolls back the whole claim', async t => {
  const { env, conn, clock, lead, target } = await setup(t);
  ok(await delegate(conn, target));
  const job = ok(await enqueue(conn, lead, target)), deadline = clock.now + 1000;
  env.DB.raw.prepare('UPDATE crew_connection_delegations SET expires_at=? WHERE worker_id=?').run(deadline, target.worker_id);
  clock.now = deadline - 1;
  const batch = env.DB.batch;
  let crossed = false;
  env.DB.batch = statements => batch(statements.map(statement => ({ ...statement, now: () => {
    if (!crossed && count(env, 'crew_connection_claims') === 1) {
      crossed = true;
      clock.now = deadline + 1;
    }
    return statement.now();
  } })));
  failed(await claim(conn, target, job));
  assert.equal(crossed, true, 'the receipt was inserted before the clock crossed the authority deadline');
  assert.equal(count(env, 'crew_connection_claims'), 0);
  assert.equal(env.DB.raw.prepare('SELECT state FROM crew_jobs WHERE id=?').get(job.job_id).state, 'queued');
  assert.equal(count(env, 'crew_notifications'), 1);
});

test('delegation expiry between result update and outbox insertion cannot leave a completed task without its notification', async t => {
  const { env, conn, clock, lead, target } = await setup(t);
  ok(await delegate(conn, target));
  const job = ok(await enqueue(conn, lead, target)), lease = ok(await claim(conn, target, job)), deadline = clock.now + 1000;
  env.DB.raw.prepare('UPDATE crew_connection_delegations SET expires_at=? WHERE worker_id=?').run(deadline, target.worker_id);
  clock.now = deadline - 1;
  const batch = env.DB.batch;
  let crossed = false;
  env.DB.batch = statements => batch(statements.map(statement => ({ ...statement, now: () => {
    if (!crossed && env.DB.raw.prepare('SELECT state FROM crew_jobs WHERE id=?').get(job.job_id).state === 'completed') {
      crossed = true;
      clock.now = deadline + 1;
    }
    return statement.now();
  } })));
  const answer = await complete(conn, target, job, lease);
  assert.equal(answer.isError, true);
  assert.equal(crossed, true, 'the result update was attempted before the clock crossed the authority deadline');
  const row = env.DB.raw.prepare('SELECT state,result FROM crew_jobs WHERE id=?').get(job.job_id);
  assert.deepEqual({ ...row }, { state: 'leased', result: null }, 'both result and notification must roll back together');
  assert.equal(count(env, 'crew_notifications'), 0);
});

test('a failed claim receipt rolls back the job claim and preserves its availability notification', async t => {
  const { env, conn, lead, target } = await setup(t);
  ok(await delegate(conn, target));
  const job = ok(await enqueue(conn, lead, target));
  env.DB.raw.exec("CREATE TRIGGER fail_connection_claim BEFORE INSERT ON crew_connection_claims BEGIN SELECT RAISE(ABORT, 'synthetic claim receipt fault'); END;");
  const answer = await claim(conn, target, job);
  assert.equal(answer.isError, true);
  const row = env.DB.raw.prepare('SELECT state,attempts,lease_hash FROM crew_jobs WHERE id=?').get(job.job_id);
  assert.deepEqual({ ...row }, { state: 'queued', attempts: 0, lease_hash: null });
  assert.equal(count(env, 'crew_connection_claims'), 0);
  assert.equal(count(env, 'crew_notifications'), 1);
});

test('a failed result notification rolls back delegated completion and permits an identical retry', async t => {
  const { env, conn, lead, target } = await setup(t);
  ok(await delegate(conn, target));
  const job = ok(await enqueue(conn, lead, target)), lease = ok(await claim(conn, target, job));
  env.DB.raw.exec("CREATE TRIGGER fail_connection_result BEFORE INSERT ON crew_notifications BEGIN SELECT RAISE(ABORT, 'synthetic result notification fault'); END;");
  assert.equal((await complete(conn, target, job, lease)).isError, true);
  assert.equal(env.DB.raw.prepare('SELECT state FROM crew_jobs WHERE id=?').get(job.job_id).state, 'leased');
  assert.equal(count(env, 'crew_notifications'), 0);
  env.DB.raw.exec('DROP TRIGGER fail_connection_result;');
  assert.equal(ok(await complete(conn, target, job, lease)).state, 'completed');
  assert.equal(count(env, 'crew_notifications'), 1);
});

test('a failed availability notification rolls back delegated enqueue', async t => {
  const { env, conn, lead, target } = await setup(t);
  ok(await delegate(conn, lead, { permissions: ['read', 'enqueue'], allow_target_worker_ids: [target.worker_id] }));
  env.DB.raw.exec("CREATE TRIGGER fail_connection_available BEFORE INSERT ON crew_notifications BEGIN SELECT RAISE(ABORT, 'synthetic task notification fault'); END;");
  const answer = await conn.tool('bridge_connection_task_enqueue', { worker_id: lead.worker_id, target_worker_id: target.worker_id,
    request_id: 'rollback-enqueue', prompt: 'Synthetic task should roll back.' });
  assert.equal(answer.isError, true);
  assert.equal(count(env, 'crew_jobs'), 0);
  assert.equal(count(env, 'crew_notifications'), 0);
});

test('a target revoked after delegated enqueue preflight cannot receive a committed job', async t => {
  const { env, conn, clock, lead, target } = await setup(t);
  ok(await delegate(conn, lead, { permissions: ['read', 'enqueue'], allow_target_worker_ids: [target.worker_id] }));
  const batch = env.DB.batch;
  let crossed = false;
  env.DB.batch = async statements => {
    crossed = true;
    env.DB.raw.prepare('UPDATE crew_workers SET revoked_at=? WHERE id=?').run(clock.now, target.worker_id);
    return batch(statements);
  };
  failed(await conn.tool('bridge_connection_task_enqueue', { worker_id: lead.worker_id, target_worker_id: target.worker_id,
    request_id: 'revoked-target', prompt: 'Must not reach the revoked target.' }));
  assert.equal(crossed, true);
  assert.equal(count(env, 'crew_jobs'), 0);
  assert.equal(count(env, 'crew_notifications'), 0);
});

test('terminal claims do not return a live execution receipt, while authorized result reads remain available', async t => {
  const { conn, lead, target } = await setup(t);
  ok(await delegate(conn, target));
  const job = ok(await enqueue(conn, lead, target)), lease = ok(await claim(conn, target, job));
  ok(await complete(conn, target, job, lease));
  failed(await claim(conn, target, job));
  const stored = ok(await conn.tool('bridge_connection_task_get', { worker_id: target.worker_id, job_id: job.job_id }));
  assert.equal(stored.state, 'completed');
  assert.equal(stored.result, 'Synthetic result.');
  assert.equal(Object.hasOwn(stored, 'lease_token'), false);
});

test('conversation metadata is irrelevant to explicit connection authority and cannot cross a grant', async t => {
  const { env, conn, lead, target } = await setup(t);
  ok(await delegate(conn, target));
  const job = ok(await enqueue(conn, lead, target));
  async function inConversation(access, session, args) {
    const name = 'bridge_connection_task_get';
    const response = await call(env, '/mcp', { method: 'POST',
      headers: { Authorization: `Bearer ${access}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': name },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args,
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {}, 'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
          ...(session === undefined ? {} : { 'openai/session': session }) } } }),
    });
    return (await response.json()).result;
  }
  const args = { worker_id: target.worker_id, job_id: job.job_id };
  for (const session of [undefined, 'original-chat', 'another-chat', 'forged-route']) {
    assert.equal(ok(await inConversation(conn.access, session, args)).job_id, job.job_id);
  }
  const second = await connection(env, 'tundra_crew');
  failed(await inConversation(second.access, 'original-chat', args));
});

test('disabled identities cannot use delegation and the approved connection identity cannot be remapped', async t => {
  const { env, conn, lead, target } = await setup(t);
  ok(await delegate(conn, target));
  const job = ok(await enqueue(conn, lead, target));
  const registry = JSON.parse(env.BRIDGE_IDENTITIES_JSON);
  registry.tundra_crew.enabled = false;
  env.BRIDGE_IDENTITIES_JSON = JSON.stringify(registry);
  const disabled = await rpc(env, conn.access, 'tools/call', { name: 'bridge_connection_task_get',
    arguments: { worker_id: target.worker_id, job_id: job.job_id } });
  assert.equal(disabled.status, 401);
  registry.tundra_crew.enabled = true;
  env.BRIDGE_IDENTITIES_JSON = JSON.stringify(registry);
  assert.throws(() => env.DB.raw.prepare("UPDATE oauth_grant_identities SET identity_id='legacy' WHERE grant_id=?").run(conn.grant), /grant_identity_immutable/);
  assert.equal(ok(await conn.tool('bridge_connection_task_get', { worker_id: target.worker_id, job_id: job.job_id })).state, 'queued');
});

test('delegated completion cannot adopt a claim created through the original capability path', async t => {
  const { conn, lead, target } = await setup(t);
  ok(await delegate(conn, target));
  const job = ok(await enqueue(conn, lead, target));
  const originalClaim = ok(await conn.tool('bridge_task_claim', { ...identity(target), job_id: job.job_id }));
  failed(await complete(conn, target, job, originalClaim));
  const state = ok(await conn.tool('bridge_task_get', { ...identity(target), job_id: job.job_id }));
  assert.equal(state.state, 'leased');
  assert.equal(state.result, null);
});

test('delegation admission cleans orphaned and old records while preserving recent expiry evidence', async t => {
  const { env, conn, clock, lead, target, other } = await setup(t);
  const insert = env.DB.raw.prepare('INSERT INTO crew_connection_delegations ' +
    '(grant_id,worker_id,revision,identity_id,token_generation,permissions_json,allowed_targets_json,created_at,expires_at,revoked_at) ' +
    'VALUES (?,?,?,?,?,?,?,?,?,NULL)');
  const generation = worker => env.DB.raw.prepare('SELECT token_hash FROM crew_workers WHERE id=?').get(worker.worker_id).token_hash;
  insert.run(conn.grant, target.worker_id, 'old-record', 'tundra_crew', generation(target), '["read"]', '[]',
    clock.now - 172_800_000, clock.now - 86_400_001);
  insert.run(conn.grant, other.worker_id, 'recent-record', 'tundra_crew', generation(other), '["read"]', '[]',
    clock.now - 1000, clock.now - 1);
  insert.run(conn.grant, 'wrk_orphaned_fixture', 'orphan-record', 'tundra_crew', '0'.repeat(64), '["read"]', '[]',
    clock.now, clock.now + 60_000);
  ok(await delegate(conn, lead, { permissions: ['read'] }));
  const kept = env.DB.raw.prepare('SELECT worker_id FROM crew_connection_delegations ORDER BY worker_id').all().map(row => row.worker_id).sort();
  assert.deepEqual(kept, [lead.worker_id, other.worker_id].sort());
  assert.equal(count(env, 'crew_workers'), 3, 'housekeeping must not revoke or remove actual workers');
});

test('the global delegation admission cap bounds new records while allowing the existing owner to replace its own record', async t => {
  const { env, conn, clock, lead, target } = await setup(t);
  ok(await delegate(conn, target, { permissions: ['read'] }));
  const addWorker = env.DB.raw.prepare('INSERT INTO crew_workers (id,grant_id,name,role,token_hash,created_at,expires_at) VALUES (?,?,?,?,?,?,?)');
  const addDelegation = env.DB.raw.prepare('INSERT INTO crew_connection_delegations ' +
    '(grant_id,worker_id,revision,identity_id,token_generation,permissions_json,allowed_targets_json,created_at,expires_at,revoked_at) ' +
    'VALUES (?,?,?,?,?,?,?,?,?,NULL)');
  for (let i = 0; i < 1023; i++) {
    const worker = `occupied_worker_${i}`;
    addWorker.run(worker, 'occupied_grant', 'Occupied fixture', 'worker', '0'.repeat(64), clock.now, clock.now + 600_000);
    addDelegation.run('occupied_grant', worker, `revision_${i}`, 'legacy', '0'.repeat(64), '["read"]', '[]', clock.now, clock.now + 600_000);
  }
  assert.equal(count(env, 'crew_connection_delegations'), 1024);
  assert.equal(failed(await delegate(conn, lead)), 'connection_delegation_admission_refused');
  const prior = env.DB.raw.prepare('SELECT revision FROM crew_connection_delegations WHERE worker_id=?').get(target.worker_id).revision;
  ok(await delegate(conn, target, { permissions: ['read'], ttl_seconds: 7200, expected_revision: prior }));
  assert.notEqual(env.DB.raw.prepare('SELECT revision FROM crew_connection_delegations WHERE worker_id=?').get(target.worker_id).revision, prior);
  assert.equal(count(env, 'crew_connection_delegations'), 1024);
});

test('a known private lease cannot be persisted in a delegated completion or failure result', async t => {
  const { env, conn, lead, target } = await setup(t);
  ok(await delegate(conn, target));
  const job = ok(await enqueue(conn, lead, target)), lease = ok(await claim(conn, target, job));
  for (const name of ['bridge_connection_task_complete', 'bridge_connection_task_fail']) {
    const reply = await conn.tool(name, { worker_id: target.worker_id, job_id: job.job_id,
      lease_token: lease.lease_token, result: `Do not store this lease: ${lease.lease_token}` });
    assert.equal(failed(reply), 'invalid_arguments');
    assert.equal(JSON.stringify(reply).includes(lease.lease_token), false);
  }
  const row = env.DB.raw.prepare('SELECT state,result FROM crew_jobs WHERE id=?').get(job.job_id);
  assert.deepEqual({ ...row }, { state: 'leased', result: null });
  assert.equal(count(env, 'crew_notifications'), 0);
  assert.equal(ok(await complete(conn, target, job, lease, 'Clean result.')).result, 'Clean result.');
});

test('retrying an uncertain initial approval cannot silently replace authority or strand an active claim', async t => {
  const { env, conn, lead, target } = await setup(t);
  const approval = ok(await delegate(conn, target));
  assert.ok(approval.revision, 'the owner can inspect the current public approval revision');
  const job = ok(await enqueue(conn, lead, target)), lease = ok(await claim(conn, target, job));
  assert.equal(failed(await delegate(conn, target)), 'connection_delegation_conflict');
  const status = ok(await conn.tool('bridge_connection_worker_status', { worker_id: target.worker_id }));
  assert.equal(status.revision, approval.revision);
  assert.equal(status.expires_at, approval.expires_at);
  assert.equal(ok(await complete(conn, target, job, lease)).state, 'completed');
  assert.equal(count(env, 'crew_connection_delegations'), 1);
});

test('concurrent explicit approval replacement uses compare-and-swap and only one new revision wins', async t => {
  const { conn, target } = await setup(t);
  const initial = ok(await delegate(conn, target, { permissions: ['read'] }));
  const updates = await Promise.all(Array.from({ length: 4 }, () => delegate(conn, target, {
    permissions: ['read', 'claim', 'finish'], ttl_seconds: 7200, expected_revision: initial.revision,
  })));
  const won = updates.filter(reply => reply.isError !== true);
  assert.equal(won.length, 1);
  const winner = ok(won[0]);
  assert.notEqual(winner.revision, initial.revision);
  assert.equal(updates.filter(reply => reply.isError === true).length, 3);
  for (const reply of updates.filter(reply => reply.isError === true)) assert.equal(failed(reply), 'connection_delegation_conflict');
  const status = ok(await conn.tool('bridge_connection_worker_status', { worker_id: target.worker_id }));
  assert.equal(status.revision, winner.revision);
  assert.equal(failed(await delegate(conn, target, { permissions: ['enqueue'], allow_target_worker_ids: [target.worker_id],
    expected_revision: initial.revision })), 'connection_delegation_conflict');
  assert.deepEqual(ok(await conn.tool('bridge_connection_worker_status', { worker_id: target.worker_id })), status);
});
