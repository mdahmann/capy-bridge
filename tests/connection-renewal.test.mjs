// Real Worker/OAuth/SQLite checks for extending one existing delegated lease.
// No live accounts, callbacks, or model executions are involved.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { identityEnvironment, connection } from './identity-fixtures.mjs';
import { maintainCrew } from '../src/crew.mjs';

const RENEW = 'bridge_connection_task_renew';
const ACK = 'allow_this_connection_to_act_as_this_worker';
const identity = worker => ({ worker_id: worker.worker_id, worker_token: worker.worker_token });
const ok = reply => {
  assert.notEqual(reply?.isError, true, JSON.stringify(reply));
  assert.ok(reply?.structuredContent, 'a successful tool result needs structured content');
  return reply.structuredContent;
};
const denied = reply => {
  assert.equal(reply?.isError, true, JSON.stringify(reply));
  const code = reply.structuredContent?.error?.code;
  assert.ok(code, 'denial needs a fixed public code');
  assert.notEqual(code, 'tool_failed', 'an expected renewal denial is not an unclassified failure');
  return code;
};
async function setup(t, { delegatedClaim = true } = {}) {
  const clock = { now: Date.now() }, start = clock.now;
  t.mock.method(Date, 'now', () => clock.now);
  const env = identityEnvironment(false);
  env.CREW_CONNECTION_DELEGATION_ENABLED = 'true';
  env.DB.raw.exec(readFileSync(new URL('../crew-connection-delegation-schema.sql', import.meta.url), 'utf8'));
  env.DB.raw.function('strftime', (format, value) => {
    assert.equal(value, 'now');
    if (format === '%s') return String(Math.floor(clock.now / 1000));
    assert.equal(format, '%f');
    const date = new Date(clock.now);
    return `${String(date.getUTCSeconds()).padStart(2, '0')}.${String(date.getUTCMilliseconds()).padStart(3, '0')}`;
  });
  t.after(() => env.DB.raw.close());
  const conn = await connection(env, 'tundra_crew');
  const lead = await conn.worker('Lead'), target = await conn.worker('Target');
  const approval = ok(await conn.tool('bridge_worker_delegate_connection', { ...identity(target),
    permissions: ['read', 'claim', 'finish'], acknowledgement: ACK }));
  const job = ok(await conn.tool('bridge_task_enqueue', { ...identity(lead), target_worker_id: target.worker_id,
    request_id: 'renewal-job', prompt: 'Private renewal fixture content', ttl_seconds: 3600 }));
  const claimArgs = { worker_id: target.worker_id, job_id: job.job_id, request_id: 'claim-first', lease_seconds: 30 };
  const lease = delegatedClaim
    ? ok(await conn.tool('bridge_connection_task_claim', claimArgs))
    : ok(await conn.tool('bridge_task_claim', { ...identity(target), job_id: job.job_id, lease_seconds: 30 }));
  const state = () => ({
    job: { ...env.DB.raw.prepare('SELECT * FROM crew_jobs WHERE id=?').get(job.job_id) },
    claim: { ...env.DB.raw.prepare('SELECT * FROM crew_connection_claims WHERE job_id=?').get(job.job_id) },
    notices: env.DB.raw.prepare('SELECT * FROM crew_notifications ORDER BY id').all().map(row => ({ ...row })),
  });
  return { env, conn, clock, start, lead, target, approval, job, claimArgs, lease, state };
}
const renewArgs = (f, extra = {}) => ({ worker_id: f.target.worker_id, job_id: f.job.job_id,
  lease_token: f.lease.lease_token, ...extra });
const renew = (f, extra = {}, conn = f.conn) => conn.tool(RENEW, renewArgs(f, extra));
const replaceApproval = (f, permissions = ['read', 'claim', 'finish']) => f.conn.tool('bridge_worker_delegate_connection', {
  ...identity(f.target), permissions, acknowledgement: ACK, expected_revision: f.approval.revision,
});
function beforeStatement(env, pattern, action) {
  const prepare = env.DB.prepare.bind(env.DB);
  let calls = 0;
  env.DB.prepare = sql => {
    const decorate = statement => ({ ...statement, bind: (...args) => decorate(statement.bind(...args)), now: () => {
      if (pattern.test(sql)) { calls++; action(sql, calls); }
      return statement.now();
    } });
    return decorate(prepare(sql));
  };
  return () => calls;
}

test('delegated renewal extends both deadlines while preserving the exact claim and exposing no new capability or task text', async t => {
  const f = await setup(t), before = f.state();
  f.clock.now += 10_000;
  const result = ok(await renew(f));
  const after = f.state(), expected = f.clock.now + 300_000;
  assert.equal(after.job.lease_until, expected);
  assert.equal(after.claim.lease_until, expected);
  assert.equal(result.lease_expires_at, new Date(expected).toISOString());
  for (const key of ['lease_hash', 'attempts', 'target_worker_id', 'requester_worker_id', 'expires_at']) {
    assert.equal(after.job[key], before.job[key], key);
  }
  for (const key of ['request_id', 'request_hash', 'attempt', 'lease_hash', 'sealed_lease', 'delegation_revision', 'created_at']) {
    assert.equal(after.claim[key], before.claim[key], key);
  }
  assert.deepEqual(after.notices, before.notices);
  assert.match(result.renewal_note, /not a new execution admission/i);
  for (const key of ['prompt', 'result', 'lease_token', 'worker_token']) assert.equal(Object.hasOwn(result, key), false, key);
  for (const secret of [f.lease.lease_token, f.target.worker_token, before.claim.sealed_lease, 'Private renewal fixture content']) {
    assert.equal(JSON.stringify(result).includes(secret), false);
  }
});

test('an uncertain renewal retry keeps the same execution and never shortens a live deadline', async t => {
  const f = await setup(t);
  f.clock.now += 10_000;
  const first = ok(await renew(f, { lease_seconds: 900 }));
  f.clock.now += 1000;
  const retried = ok(await renew(f, { lease_seconds: 900 }));
  assert.equal(new Date(retried.lease_expires_at).getTime(), new Date(first.lease_expires_at).getTime() + 1000);
  const shorter = ok(await renew(f, { lease_seconds: 30 }));
  assert.equal(shorter.lease_expires_at, retried.lease_expires_at);
  assert.equal(f.state().job.attempts, 1);
  const receipt = ok(await f.conn.tool('bridge_connection_task_claim', f.claimArgs));
  assert.equal(receipt.claim_disposition, 'retry_receipt');
  assert.equal(receipt.lease_token, f.lease.lease_token);
  assert.equal(receipt.lease_expires_at, shorter.lease_expires_at);
  assert.equal(receipt.attempts, 1);
});

test('concurrent renewals retain one attempt and a consistent maximum deadline', async t => {
  const f = await setup(t);
  f.clock.now += 10_000;
  const results = await Promise.all([60, 600, 30, 900].map(lease_seconds => renew(f, { lease_seconds })));
  results.forEach(ok);
  assert.equal(f.state().job.attempts, 1);
  assert.equal(f.state().job.lease_until, f.clock.now + 900_000);
  assert.equal(f.state().claim.lease_until, f.state().job.lease_until);
});

test('a capability-only claim cannot acquire delegated renewal authority without matching claim provenance', async t => {
  const f = await setup(t, { delegatedClaim: false }), before = f.state();
  denied(await renew(f));
  assert.deepEqual(f.state(), before);
});

test('a foreign grant, wrong worker, or wrong private lease cannot renew another execution', async t => {
  const f = await setup(t), foreign = await connection(f.env, 'tundra_crew'), before = f.state();
  denied(await renew(f, {}, foreign));
  denied(await renew(f, { worker_id: f.lead.worker_id }));
  denied(await renew(f, { lease_token: 'X'.repeat(43) }));
  assert.deepEqual(f.state(), before);
});

test('renewal input bounds are enforced without changing either deadline', async t => {
  const f = await setup(t), before = f.state();
  for (const lease_seconds of [29, 901, '60', 0, 30.5]) assert.equal(denied(await renew(f, { lease_seconds })), 'invalid_arguments');
  assert.equal(denied(await renew(f, { request_id: 'must-not-start-another-attempt' })), 'invalid_arguments');
  assert.deepEqual(f.state(), before);
});

for (const change of ['approval replaced', 'approval revoked', 'worker token rotated']) {
  test(`${change} invalidates renewal of the earlier delegated claim`, async t => {
    const f = await setup(t);
    if (change === 'approval replaced') ok(await replaceApproval(f));
    else if (change === 'approval revoked') ok(await f.conn.tool('bridge_worker_revoke_connection_delegation', identity(f.target)));
    else f.env.DB.raw.prepare('UPDATE crew_workers SET token_hash=? WHERE id=?').run('rotated-private-generation', f.target.worker_id);
    const before = f.state();
    denied(await renew(f));
    assert.deepEqual(f.state(), before);
  });
}

for (const boundary of ['job', 'recipient', 'requester', 'grant', 'delegation']) {
  test(`renewal is clipped to the ${boundary} deadline`, async t => {
    const f = await setup(t), until = f.start + 70_000;
    if (boundary === 'job') f.env.DB.raw.prepare('UPDATE crew_jobs SET expires_at=? WHERE id=?').run(until, f.job.job_id);
    if (boundary === 'recipient' || boundary === 'requester') f.env.DB.raw.prepare('UPDATE crew_workers SET expires_at=? WHERE id=?')
      .run(until, boundary === 'recipient' ? f.target.worker_id : f.lead.worker_id);
    if (boundary === 'grant') f.env.DB.raw.prepare('UPDATE oauth_tokens SET expires_at=? WHERE grant_id=?').run(until, f.conn.grant);
    if (boundary === 'delegation') f.env.DB.raw.prepare('UPDATE crew_connection_delegations SET expires_at=? WHERE worker_id=?').run(until, f.target.worker_id);
    f.clock.now += 10_000;
    const result = ok(await renew(f, { lease_seconds: 900 }));
    assert.equal(result.lease_expires_at, new Date(until).toISOString());
    assert.equal(f.state().job.lease_until, until);
    assert.equal(f.state().claim.lease_until, until);
    assert.equal(f.state().job.attempts, 1);
  });
}

test('lease expiry between receipt and job updates rolls back the first extension instead of reviving the old job lease', async t => {
  const f = await setup(t), before = f.state();
  f.clock.now += 10_000;
  const calls = beforeStatement(f.env, /^UPDATE crew_jobs SET lease_until=/, () => { f.clock.now = f.start + 30_001; });
  assert.equal(denied(await renew(f)), 'lease_unavailable');
  assert.equal(calls(), 1);
  assert.deepEqual(f.state(), before);
});

test('delegation expiry between the two deadline updates rolls back the entire renewal', async t => {
  const f = await setup(t);
  f.env.DB.raw.prepare('UPDATE crew_connection_delegations SET expires_at=? WHERE worker_id=?').run(f.start + 20_000, f.target.worker_id);
  const before = f.state();
  f.clock.now += 10_000;
  const calls = beforeStatement(f.env, /^UPDATE crew_jobs SET lease_until=/, () => { f.clock.now = f.start + 20_001; });
  denied(await renew(f));
  assert.equal(calls(), 1);
  assert.deepEqual(f.state(), before);
});

test('a second-update storage failure leaves neither deadline extended and permits a later safe retry', async t => {
  const f = await setup(t), before = f.state();
  f.clock.now += 10_000;
  const prepare = f.env.DB.prepare.bind(f.env.DB);
  const calls = beforeStatement(f.env, /^UPDATE crew_jobs SET lease_until=/, () => { throw new Error('synthetic second-update failure'); });
  denied(await renew(f));
  assert.equal(calls(), 1);
  assert.deepEqual(f.state(), before);
  f.env.DB.prepare = prepare;
  ok(await renew(f));
  assert.equal(f.state().job.lease_until, f.state().claim.lease_until);
  assert.equal(f.state().job.attempts, 1);
});

test('OAuth revocation immediately before the renewal transaction prevents both extensions', async t => {
  const f = await setup(t), before = f.state();
  const batch = f.env.DB.batch.bind(f.env.DB);
  let calls = 0;
  f.env.DB.batch = async statements => {
    calls++;
    f.env.DB.raw.prepare('DELETE FROM oauth_tokens WHERE grant_id=?').run(f.conn.grant);
    return batch(statements);
  };
  denied(await renew(f));
  assert.equal(calls, 1);
  assert.equal(f.env.DB.raw.prepare('SELECT COUNT(*) AS n FROM oauth_tokens WHERE grant_id=?').get(f.conn.grant).n, 0);
  assert.deepEqual(f.state(), before);
});

test('expiry while the final renewal read is awaited cannot return a stale successful lease', async t => {
  const f = await setup(t), prepare = f.env.DB.prepare.bind(f.env.DB);
  let delayed = 0;
  f.env.DB.prepare = sql => {
    const decorate = statement => ({ ...statement, bind: (...args) => decorate(statement.bind(...args)), first: async () => {
      const row = await statement.first();
      if (sql.startsWith('SELECT * FROM crew_jobs WHERE') && sql.includes('lease_until <= MIN(')) {
        delayed++;
        f.clock.now = row.lease_until + 1;
      }
      return row;
    } });
    return decorate(prepare(sql));
  };
  assert.equal(denied(await renew(f)), 'lease_unavailable');
  assert.equal(delayed, 1);
  assert.equal(f.state().job.lease_until, f.state().claim.lease_until);
  assert.equal(f.state().job.attempts, 1);
});

test('a stale attempt cannot renew the next attempt after ordinary lease expiry and requeue', async t => {
  const f = await setup(t);
  f.clock.now += 30_001;
  denied(await renew(f));
  await maintainCrew(f.env, f.clock.now);
  const next = ok(await f.conn.tool('bridge_connection_task_claim', { ...f.claimArgs, request_id: 'claim-second' }));
  assert.equal(next.attempts, 2);
  const before = f.state();
  denied(await renew(f));
  assert.deepEqual(f.state(), before);
  ok(await renew(f, { lease_token: next.lease_token }));
  assert.equal(f.state().job.attempts, 2);
});

test('completion with the existing private lease still works after renewal and a completed execution cannot be renewed', async t => {
  const f = await setup(t);
  f.clock.now += 10_000;
  ok(await renew(f));
  f.clock.now += 30_000;
  const result = ok(await f.conn.tool('bridge_connection_task_complete', { worker_id: f.target.worker_id,
    job_id: f.job.job_id, lease_token: f.lease.lease_token, result: 'Finished the same execution.' }));
  assert.equal(result.state, 'completed');
  assert.equal(result.attempts, 1);
  const before = f.state();
  denied(await renew(f));
  assert.deepEqual(f.state(), before);
});

const ordinaryRenew = (f, extra = {}) => f.conn.tool('bridge_task_renew', {
  ...identity(f.target), job_id: f.job.job_id, lease_token: f.lease.lease_token, lease_seconds: 900, ...extra,
});

test('ordinary renewal cannot alter a delegated claim or break its retry receipt', async t => {
  const f = await setup(t), before = f.state();
  f.clock.now += 10_000;
  assert.equal(denied(await ordinaryRenew(f)), 'lease_unavailable');
  assert.deepEqual(f.state(), before);
  const extended = ok(await renew(f));
  const receipt = ok(await f.conn.tool('bridge_connection_task_claim', f.claimArgs));
  assert.equal(receipt.claim_disposition, 'retry_receipt');
  assert.equal(receipt.lease_token, f.lease.lease_token);
  assert.equal(receipt.lease_expires_at, extended.lease_expires_at);
  assert.equal(f.state().job.lease_until, f.state().claim.lease_until);
  assert.equal(f.state().job.attempts, 1);
});

test('flag-off cannot make an outstanding delegated claim renewable with its private worker capability', async t => {
  const f = await setup(t), before = f.state();
  f.clock.now += 10_000;
  f.env.CREW_CONNECTION_DELEGATION_ENABLED = 'false';
  assert.equal(denied(await ordinaryRenew(f)), 'lease_unavailable');
  assert.deepEqual(f.state(), before);
  f.env.CREW_CONNECTION_DELEGATION_ENABLED = 'true';
  ok(await renew(f));
  assert.equal(f.state().job.lease_until, f.state().claim.lease_until);
});

test('revoked delegation does not change the original claim renewal path', async t => {
  const f = await setup(t);
  ok(await f.conn.tool('bridge_worker_revoke_connection_delegation', identity(f.target)));
  const before = f.state();
  assert.equal(denied(await ordinaryRenew(f)), 'lease_unavailable');
  assert.deepEqual(f.state(), before);
});

test('ordinary capability claim renews with the optional schema present regardless of the flag', async t => {
  const f = await setup(t, { delegatedClaim: false });
  const initial = f.state().job.lease_until;
  f.clock.now += 10_000;
  ok(await ordinaryRenew(f, { lease_seconds: 60 }));
  const first = f.state().job.lease_until;
  assert.ok(first > initial);
  f.env.CREW_CONNECTION_DELEGATION_ENABLED = 'false';
  ok(await ordinaryRenew(f));
  assert.ok(f.state().job.lease_until > first);
  assert.equal(f.state().job.attempts, 1);
});

test('an expired delegated receipt cannot block the next genuinely capability-claimed attempt', async t => {
  const f = await setup(t);
  f.clock.now += 30_001;
  await maintainCrew(f.env, f.clock.now);
  const next = ok(await f.conn.tool('bridge_task_claim', { ...identity(f.target), job_id: f.job.job_id, lease_seconds: 30 }));
  assert.equal(next.attempts, 2);
  assert.ok(f.env.DB.raw.prepare('SELECT 1 FROM crew_connection_claims WHERE job_id=? AND attempt=1').get(f.job.job_id));
  ok(await ordinaryRenew(f, { lease_token: next.lease_token }));
  assert.equal(f.state().job.attempts, 2);
});

test('missing optional claim schema permits legacy renewal only while delegation is disabled', async t => {
  const f = await setup(t, { delegatedClaim: false });
  f.env.DB.raw.exec('DROP TABLE crew_connection_claims');
  const stored = () => ({ ...f.env.DB.raw.prepare('SELECT * FROM crew_jobs WHERE id=?').get(f.job.job_id) });
  const before = stored();
  assert.equal(denied(await ordinaryRenew(f)), 'lease_unavailable');
  assert.deepEqual(stored(), before);
  f.env.CREW_CONNECTION_DELEGATION_ENABLED = 'false';
  ok(await ordinaryRenew(f));
  assert.ok(stored().lease_until > before.lease_until);
});

test('mixed concurrent renewal paths admit only the delegated path and keep one consistent receipt', async t => {
  const f = await setup(t);
  f.clock.now += 10_000;
  const [legacy, delegated] = await Promise.all([ordinaryRenew(f), renew(f, { lease_seconds: 60 })]);
  assert.equal(denied(legacy), 'lease_unavailable');
  ok(delegated);
  const after = f.state();
  assert.equal(after.job.attempts, 1);
  assert.equal(after.job.lease_until, f.clock.now + 60_000);
  assert.equal(after.claim.lease_until, after.job.lease_until);
});

test('an unavailable schema probe refuses ordinary renewal before changing a claim', async t => {
  const f = await setup(t, { delegatedClaim: false }), before = f.state(), prepare = f.env.DB.prepare.bind(f.env.DB);
  f.env.DB.prepare = sql => {
    if (sql.includes('FROM sqlite_master') && sql.includes('crew_connection_claims')) throw new Error('synthetic schema probe failure');
    return prepare(sql);
  };
  assert.equal(denied(await ordinaryRenew(f)), 'lease_unavailable');
  assert.deepEqual(f.state(), before);
});
