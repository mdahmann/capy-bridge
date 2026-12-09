// Synthetic protocol acceptance for replacement contexts. The actual local Worker,
// OAuth sign-in, MCP dispatch and SQLite run; every upstream request is intercepted.
// A stored result notification is not evidence that a ChatGPT conversation woke.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { identityEnvironment, fakeIdentityCapy, HOME } from './identity-fixtures.mjs';
import { call, tokens } from './helpers.mjs';

const FLAG = 'CREW_CONNECTION_DELEGATION_ENABLED';
const ACK = 'allow_this_connection_to_act_as_this_worker';
const ISSUE = 'SYN-101';
const workerProof = worker => ({ worker_id: worker.worker_id, worker_token: worker.worker_token });
// Never include whole tool replies in assertion messages: an unexpected success
// from a registration or claim could otherwise print a synthetic private value.
const ok = reply => {
  assert.equal(reply?.isError === true, false, 'expected a successful MCP tool result');
  assert.ok(reply?.structuredContent, 'expected structured MCP content');
  return reply.structuredContent;
};
const denied = reply => {
  assert.equal(reply?.isError, true, 'expected a refused MCP tool result');
  const code = reply.structuredContent?.error?.code;
  assert.ok(code, 'expected a fixed public refusal code');
  assert.notEqual(code, 'tool_failed', 'known refusal must not become an unexpected exception');
  return code;
};
const count = (env, table) => env.DB.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
const rows = (env, sql) => env.DB.raw.prepare(sql).all().map(row => ({ ...row }));
const jobs = env => rows(env, 'SELECT id,state,attempts,requester_worker_id,target_worker_id,expires_at,lease_until,updated_at,result FROM crew_jobs ORDER BY id');
const workers = env => rows(env, 'SELECT id,name,expires_at,revoked_at FROM crew_workers ORDER BY id');
const approvals = env => rows(env, 'SELECT worker_id,revision,permissions_json,expires_at,revoked_at FROM crew_connection_delegations ORDER BY worker_id');
const claims = env => rows(env, 'SELECT worker_id,job_id,request_id,delegation_revision,attempt,lease_until FROM crew_connection_claims ORDER BY job_id');
const notices = env => rows(env, 'SELECT worker_id,job_id,kind FROM crew_notifications ORDER BY id');
const publicState = env => ({ workers: workers(env), jobs: jobs(env), approvals: approvals(env), claims: claims(env), notices: notices(env) });

// A fresh client closes over only its host OAuth connection and optional routing
// metadata, never an original worker capability. It records argument NAMES only.
function client(env, access, session) {
  const requests = [];
  async function request(method, params = {}) {
    const metadata = {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': {},
      'io.modelcontextprotocol/clientInfo': { name: 'synthetic-fresh-context', version: '1' },
      ...(session === undefined ? {} : { 'openai/session': session }),
    };
    if (method === 'tools/call') requests.push({ name: params.name, argument_names: Object.keys(params.arguments ?? {}).sort() });
    const response = await call(env, '/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
        Authorization: 'Bearer ' + access, 'mcp-protocol-version': '2026-07-28', 'mcp-method': method,
        ...(method === 'tools/call' ? { 'mcp-name': params.name } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: metadata } }),
    });
    assert.equal(response.status, 200, 'synthetic OAuth connection must reach MCP dispatch');
    return response.json();
  }
  return {
    requests,
    rawTool: (name, args = {}) => request('tools/call', { name, arguments: args }),
    async tool(name, args = {}) {
      const body = await request('tools/call', { name, arguments: args });
      assert.ok(body.result, 'expected an installed tool, not a protocol dispatch error');
      return body.result;
    },
    async catalog() {
      const body = await request('tools/list');
      assert.ok(Array.isArray(body.result?.tools), 'expected a tool catalog');
      return body.result.tools.map(tool => tool.name);
    },
  };
}

async function fixture(t, { delegation = true } = {}) {
  const clock = { now: Date.now() };
  t.mock.method(Date, 'now', () => clock.now);
  const env = identityEnvironment(false);
  // Match the current legacy identity configuration; the registry, continuity
  // helpers and ownership enforcement are not prerequisites for context reads.
  delete env.BRIDGE_IDENTITIES_JSON;
  delete env.CONTINUITY_ENABLED;
  if (delegation) {
    env[FLAG] = 'true';
    env.DB.raw.exec(readFileSync(new URL('../crew-connection-delegation-schema.sql', import.meta.url), 'utf8'));
  }
  env.DB.raw.function('strftime', (format, value) => {
    assert.equal(value, 'now');
    if (format === '%s') return String(Math.floor(clock.now / 1000));
    assert.equal(format, '%f');
    const at = new Date(clock.now);
    return `${String(at.getUTCSeconds()).padStart(2, '0')}.${String(at.getUTCMilliseconds()).padStart(3, '0')}`;
  });
  t.after(() => env.DB.raw.close());
  const capy = fakeIdentityCapy(t);
  capy.comments.set(ISSUE, { id: 'issue_synthetic_context', projectId: HOME,
    comments: [{ id: 'comment_synthetic_checkpoint', body: 'Resume the synthetic task. Keep the existing executor and hold.',
      author: { kind: 'user', id: 'user_fixture' }, createdAt: new Date(clock.now).toISOString() }] });
  const signed = await tokens(env);
  assert.ok(signed.body.access_token, 'complete local OAuth sign-in must succeed');
  return { env, clock, capy, access: signed.body.access_token };
}

// Capabilities remain private to this provisioning scope. The returned contexts
// receive only the shared host connection and public labels. Owner actions below
// are separate test controls, not methods on either replacement client.
async function provisionPair(f, { requesterTtl = 900, recipientTtl = 900, delegate = true } = {}) {
  const originalRequester = client(f.env, f.access, 'original-requester');
  const originalRecipient = client(f.env, f.access, 'original-recipient');
  const requester = ok(await originalRequester.tool('bridge_worker_register', { name: 'Synthetic requester' }));
  const recipient = ok(await originalRecipient.tool('bridge_worker_register', { name: 'Synthetic recipient' }));
  let requesterApproval, recipientApproval;
  if (delegate) {
    requesterApproval = ok(await originalRequester.tool('bridge_worker_delegate_connection', {
      ...workerProof(requester), permissions: ['read', 'enqueue'], acknowledgement: ACK,
      allow_target_worker_ids: [recipient.worker_id], ttl_seconds: requesterTtl,
    }));
    recipientApproval = ok(await originalRecipient.tool('bridge_worker_delegate_connection', {
      ...workerProof(recipient), permissions: ['read', 'claim', 'finish'], acknowledgement: ACK, ttl_seconds: recipientTtl,
    }));
  }
  return {
    requesterId: requester.worker_id, recipientId: recipient.worker_id,
    requesterRoute: requester.chat_route.route_id, recipientRoute: recipient.chat_route.route_id,
    requesterExpiry: requesterApproval?.expires_at, recipientExpiry: recipientApproval?.expires_at,
    owner: {
      enqueue: request_id => originalRequester.tool('bridge_task_enqueue', { ...workerProof(requester),
        target_worker_id: recipient.worker_id, request_id, prompt: 'Synthetic fixed-result task.' }),
      revokeRecipient: () => originalRecipient.tool('bridge_worker_revoke_connection_delegation', workerProof(recipient)),
      readRecipientJob: job_id => originalRecipient.tool('bridge_task_get', { ...workerProof(recipient), job_id }),
    },
  };
}

async function delegatedJob(requester, pair, requestId) {
  return ok(await requester.tool('bridge_connection_task_enqueue', { worker_id: pair.requesterId,
    target_worker_id: pair.recipientId, request_id: requestId, prompt: 'Return the synthetic fixed result.', ttl_seconds: 900 }));
}
async function claimJob(recipient, pair, job, requestId, seconds = 120) {
  return ok(await recipient.tool('bridge_connection_task_claim', { worker_id: pair.recipientId,
    job_id: job.job_id, request_id: requestId, lease_seconds: seconds }));
}
function queueProof(pair, job, lease) {
  return { worker_id: pair.recipientId, job_id: job.job_id, lease_token: lease.lease_token };
}
function noHostExecution(f) {
  assert.equal(f.capy.callbacks.length, 0, 'no callback was attempted; no host wake is established');
  assert.equal(count(f.env, 'crew_subscriptions'), 0, 'the fixture creates no event subscription');
  assert.equal(count(f.env, 'crew_deliveries'), 0, 'an outbox row is not a delivered host event');
}

test('legacy-mode fresh context reads saved issues without enrollment, while a recognized route cannot authorize task access', async t => {
  const f = await fixture(t, { delegation: false }), fresh = client(f.env, f.access, 'new-context');
  assert.equal(count(f.env, 'crew_workers'), 0);
  assert.equal(ok(await fresh.tool('capy_issue_get', { code: ISSUE })).code, ISSUE);
  const saved = ok(await fresh.tool('capy_issue_comments', { code: ISSUE }));
  assert.match(saved.items[0].body, /existing executor and hold/);
  const route = ok(await fresh.tool('bridge_current_chat'));
  assert.equal(route.correlation_only, true);
  assert.deepEqual(route.workers, []);
  const readiness = ok(await fresh.tool('bridge_status')).readiness;
  assert.deepEqual(readiness.configuration, { queue_routing: true, connection_delegation: false, ownership: false, continuity: false });
  assert.equal(readiness.chat_wake, 'not_observed');
  assert.equal(count(f.env, 'crew_workers'), 0, 'reading context must not enroll a replacement');
  assert.equal(f.env.DB.raw.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='crew_connection_delegations'").get().n, 0);

  const pair = await provisionPair(f, { delegate: false });
  const job = ok(await pair.owner.enqueue('capability-protected-job'));
  const recognized = client(f.env, f.access, 'original-recipient'), before = { workers: workers(f.env), jobs: jobs(f.env) };
  const associated = ok(await recognized.tool('bridge_current_chat'));
  assert.equal(associated.route_id, pair.recipientRoute);
  assert.deepEqual(associated.workers.map(worker => worker.worker_id), [pair.recipientId]);
  assert.equal(associated.correlation_only, true);
  for (const name of ['bridge_task_get', 'bridge_task_claim']) {
    assert.equal(denied(await recognized.tool(name, { worker_id: pair.recipientId, job_id: job.job_id })), 'invalid_arguments');
  }
  assert.equal((await recognized.catalog()).includes('bridge_connection_task_get'), false);
  const unavailable = await recognized.rawTool('bridge_connection_task_get', { worker_id: pair.recipientId, job_id: job.job_id });
  assert.equal(unavailable.error?.data?.reason, 'unknown_tool');
  assert.deepEqual({ workers: workers(f.env), jobs: jobs(f.env) }, before);
  assert.equal(f.capy.calls.every(request => request.method === 'GET'), true, 'context recovery makes no upstream write');
  noHostExecution(f);
});

test('replacement requester and receiver complete a delegated queue round trip with no original capability and no host-wake claim', async t => {
  const f = await fixture(t), pair = await provisionPair(f);
  const requester = client(f.env, f.access, 'replacement-requester'), recipient = client(f.env, f.access);
  const route = ok(await requester.tool('bridge_current_chat'));
  assert.notEqual(route.route_id, pair.requesterRoute);
  assert.deepEqual(route.workers, []);
  assert.equal(ok(await recipient.tool('bridge_current_chat')).reason, 'session_metadata_unavailable');
  assert.equal(ok(await recipient.tool('bridge_connection_worker_status', { worker_id: pair.recipientId })).active, true);
  const job = await delegatedJob(requester, pair, 'replacement-context-job');
  assert.ok(new Date(job.expires_at).getTime() <= new Date(pair.requesterExpiry).getTime());
  const lease = await claimJob(recipient, pair, job, 'replacement-context-claim');
  assert.equal(lease.claim_disposition, 'admitted');
  assert.equal(lease.attempts, 1);
  ok(await recipient.tool('bridge_connection_task_complete', { ...queueProof(pair, job, lease), result: 'Synthetic result received.' }));
  const returned = ok(await requester.tool('bridge_connection_task_get', { worker_id: pair.requesterId, job_id: job.job_id }));
  assert.equal(returned.state, 'completed');
  assert.equal(returned.result, 'Synthetic result received.');
  assert.deepEqual(notices(f.env), [{ worker_id: pair.requesterId, job_id: job.job_id, kind: 'task_result' }]);
  for (const run of [requester, recipient]) {
    assert.equal(run.requests.some(request => request.argument_names.includes('worker_token')), false);
    assert.equal(run.requests.some(request => request.name === 'bridge_worker_register'), false);
  }
  const readiness = ok(await requester.tool('bridge_status')).readiness;
  assert.equal(readiness.chat_wake, 'not_observed');
  assert.equal(readiness.scheduled_run, 'not_observed');
  noHostExecution(f);
});

test('flag stop refuses active delegated work, re-enable restores live approval, and expired approval stays refused', async t => {
  const f = await fixture(t), pair = await provisionPair(f, { requesterTtl: 900, recipientTtl: 300 });
  const requester = client(f.env, f.access, 'fresh-requester'), recipient = client(f.env, f.access, 'fresh-recipient');
  const job = await delegatedJob(requester, pair, 'leased-before-stop');
  const pending = await delegatedJob(requester, pair, 'queued-before-stop');
  const lease = await claimJob(recipient, pair, job, 'claim-before-stop');
  const before = publicState(f.env);
  f.env[FLAG] = 'false';
  const catalog = await recipient.catalog();
  assert.equal(catalog.some(name => name.startsWith('bridge_connection_')), false);
  for (const name of ['bridge_worker_delegate_connection', 'bridge_worker_revoke_connection_delegation']) {
    assert.equal(catalog.includes(name), false);
    assert.equal((await recipient.rawTool(name, { worker_id: pair.recipientId })).error?.data?.reason, 'unknown_tool');
  }
  const blocked = [
    ['bridge_connection_task_get', { worker_id: pair.recipientId, job_id: job.job_id }],
    ['bridge_connection_task_claim', { worker_id: pair.recipientId, job_id: pending.job_id, request_id: 'held-claim' }],
    ['bridge_connection_task_renew', queueProof(pair, job, lease)],
    ['bridge_connection_task_complete', { ...queueProof(pair, job, lease), result: 'Must not commit.' }],
  ];
  for (const [name, args] of blocked) assert.equal((await recipient.rawTool(name, args)).error?.data?.reason, 'unknown_tool');
  assert.deepEqual(publicState(f.env), before, 'flag stop preserves approvals and outstanding work');
  assert.equal(ok(await recipient.tool('bridge_status')).readiness.configuration.connection_delegation, false);

  f.clock.now += 10_000;
  f.env[FLAG] = 'true';
  assert.equal(ok(await recipient.tool('bridge_connection_task_get', { worker_id: pair.recipientId, job_id: job.job_id })).state, 'leased');
  const renewed = ok(await recipient.tool('bridge_connection_task_renew', { ...queueProof(pair, job, lease), lease_seconds: 900 }));
  assert.equal(renewed.lease_expires_at, pair.recipientExpiry, 'renewal is clipped to the still-live approval');
  assert.equal(renewed.attempts, 1);
  assert.equal(jobs(f.env).find(row => row.id === pending.job_id).state, 'queued');

  f.env[FLAG] = 'false';
  f.clock.now = new Date(pair.recipientExpiry).getTime();
  f.env[FLAG] = 'true';
  const expiredState = publicState(f.env);
  for (const [name, args] of blocked) assert.equal(denied(await recipient.tool(name, args)), 'connection_delegation_unavailable');
  assert.deepEqual(publicState(f.env), expiredState, 'expiry refusals do not finish, renew or cancel existing work');
  const status = ok(await recipient.tool('bridge_connection_worker_status', { worker_id: pair.recipientId }));
  assert.equal(status.active, false);
  assert.equal(status.revoked, false, 'expiry is not recorded as an explicit revocation');
  noHostExecution(f);
});

test('OAuth-only callers cannot change protected authority; explicit delegation revocation preserves the worker and jobs', async t => {
  const f = await fixture(t), pair = await provisionPair(f);
  const requester = client(f.env, f.access, 'replacement-requester'), recipient = client(f.env, f.access, 'original-recipient');
  const job = await delegatedJob(requester, pair, 'revocation-job');
  const lease = await claimJob(recipient, pair, job, 'revocation-claim');
  const status = ok(await recipient.tool('bridge_connection_worker_status', { worker_id: pair.recipientId }));
  const before = publicState(f.env);
  const approveArgs = { worker_id: pair.recipientId, permissions: ['read'], acknowledgement: ACK };
  for (const [name, args] of [
    ['bridge_worker_delegate_connection', approveArgs],
    ['bridge_worker_delegate_connection', { ...approveArgs, expected_revision: status.revision }],
    ['bridge_worker_revoke_connection_delegation', { worker_id: pair.recipientId }],
    ['bridge_worker_renew', { worker_id: pair.recipientId }],
    ['bridge_worker_revoke', { worker_id: pair.recipientId }],
  ]) assert.equal(denied(await recipient.tool(name, args)), 'invalid_arguments');
  assert.deepEqual(publicState(f.env), before);

  ok(await pair.owner.revokeRecipient());
  f.env[FLAG] = 'false';
  f.env[FLAG] = 'true';
  for (const [name, args] of [
    ['bridge_connection_task_get', { worker_id: pair.recipientId, job_id: job.job_id }],
    ['bridge_connection_task_renew', queueProof(pair, job, lease)],
    ['bridge_connection_task_complete', { ...queueProof(pair, job, lease), result: 'Must not complete after revocation.' }],
  ]) assert.equal(denied(await recipient.tool(name, args)), 'connection_delegation_unavailable');
  assert.deepEqual(jobs(f.env), before.jobs);
  assert.deepEqual(claims(f.env), before.claims);
  assert.deepEqual(workers(f.env), before.workers);
  assert.deepEqual(notices(f.env), before.notices);
  assert.equal(ok(await pair.owner.readRecipientJob(job.job_id)).state, 'leased', 'the original worker capability is not revoked');
  assert.equal(ok(await requester.tool('bridge_connection_task_get', { worker_id: pair.requesterId, job_id: job.job_id })).state, 'leased');
  const revoked = ok(await recipient.tool('bridge_connection_worker_status', { worker_id: pair.recipientId }));
  assert.equal(revoked.active, false);
  assert.equal(revoked.revoked, true);
  noHostExecution(f);
});

test('delegated renewal independently requires claim permission even when revision and existing lease still match', async t => {
  const f = await fixture(t), pair = await provisionPair(f);
  const requester = client(f.env, f.access), recipient = client(f.env, f.access);
  const job = await delegatedJob(requester, pair, 'permission-job');
  const lease = await claimJob(recipient, pair, job, 'permission-claim', 30);
  const original = ok(await recipient.tool('bridge_connection_worker_status', { worker_id: pair.recipientId }));
  // Test-only surgery isolates the permission predicate. The public replacement
  // API correctly changes revision, which would otherwise mask this condition.
  f.env.DB.raw.prepare('UPDATE crew_connection_delegations SET permissions_json=? WHERE worker_id=?')
    .run(JSON.stringify(['read', 'finish']), pair.recipientId);
  const before = publicState(f.env), readable = ok(await recipient.tool('bridge_connection_worker_status', { worker_id: pair.recipientId }));
  assert.equal(readable.active, true);
  assert.equal(readable.revision, original.revision);
  assert.equal(ok(await recipient.tool('bridge_connection_task_get', { worker_id: pair.recipientId, job_id: job.job_id })).state, 'leased');
  assert.equal(denied(await recipient.tool('bridge_connection_task_renew', queueProof(pair, job, lease))), 'connection_delegation_unavailable');
  assert.deepEqual(publicState(f.env), before, 'a live matching receipt cannot substitute for claim permission');

  f.env.DB.raw.prepare('UPDATE crew_connection_delegations SET permissions_json=? WHERE worker_id=?')
    .run(JSON.stringify(['read', 'claim', 'finish']), pair.recipientId);
  f.clock.now += 10_000;
  const renewed = ok(await recipient.tool('bridge_connection_task_renew', { ...queueProof(pair, job, lease), lease_seconds: 60 }));
  assert.ok(new Date(renewed.lease_expires_at).getTime() > new Date(lease.lease_expires_at).getTime());
  assert.equal(renewed.attempts, 1, 'the positive control keeps the same admitted claim');
  assert.equal(ok(await recipient.tool('bridge_connection_worker_status', { worker_id: pair.recipientId })).revision, original.revision);
  noHostExecution(f);
});
