import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { environment } from './d1.mjs';
import { annotateCrewRegistration, chatRoutingTools, cleanupChatRoutes } from '../src/chat-routing.mjs';
import { CrewError, registerCrewWorker, enqueueCrewJob, getCrewJob, claimCrewJob } from '../src/crew.mjs';
import { sha256hex } from '../src/crypto.mjs';

const GRANT = 'grant_chat_routes', OTHER_GRANT = 'grant_other_routes', DAY = 86400000;
const context = session => ({ client: 'chatgpt', metadata: { 'openai/session': session } });
const identity = worker => ({ worker_id: worker.worker_id, worker_token: worker.worker_token });
const wrap = output => ({ content: [{ type: 'text', text: JSON.stringify(output) }], structuredContent: output });
const count = env => env.DB.raw.prepare('SELECT COUNT(*) AS n FROM crew_chat_routes').get().n;

function setup(t) {
  const env = { ...environment(), DOT_ROUTING_ENABLED: 'true' }, now = Date.now();
  env.DB.raw.exec(readFileSync(new URL('../crew-schema.sql', import.meta.url), 'utf8'));
  env.DB.raw.exec(readFileSync(new URL('../chat-routing-schema.sql', import.meta.url), 'utf8'));
  for (const grant of [GRANT, OTHER_GRANT]) seedGrant(env, grant, now);
  t.after(() => env.DB.raw.close());
  return env;
}

function seedGrant(env, grant, now = Date.now()) {
  env.DB.raw.prepare('INSERT INTO oauth_tokens (hash, kind, client_id, grant_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(grant, 'access', 'client_test', grant, now, now + 2 * DAY);
  env.DB.raw.prepare("INSERT INTO oauth_grant_identities (grant_id,identity_id,approved_at) VALUES (?,'legacy',?)").run(grant, now);
}

async function enroll(env, name, session, grant = GRANT) {
  const worker = await registerCrewWorker(env, grant, { name });
  const registered = await annotateCrewRegistration(env, grant, context(session), wrap(worker));
  return { worker, registered };
}

const current = async (env, session, grant = GRANT) =>
  (await chatRoutingTools(env)[0].run(env, {}, grant, context(session))).structuredContent;

// Interleave a real SQLite mutation at an await boundary without weakening any SQL predicate.
function beforeOnce(env, expression, method, action) {
  const prepare = env.DB.prepare.bind(env.DB);
  let triggered = false;
  const decorate = (statement, sql) => ({
    ...statement,
    bind: (...values) => decorate(statement.bind(...values), sql),
    [method]: async (...args) => {
      if (!triggered && expression.test(sql)) { triggered = true; await action(); }
      return statement[method](...args);
    },
  });
  env.DB.prepare = sql => decorate(prepare(sql), sql);
  return () => assert.equal(triggered, true, 'the intended SQL boundary was reached');
}

test('chat correlation is optional, read-only discovery takes no routing arguments', async t => {
  const env = setup(t), tool = chatRoutingTools(env)[0];
  assert.equal(tool.name, 'bridge_current_chat');
  assert.deepEqual(tool.inputSchema, { type: 'object', properties: {}, additionalProperties: false });
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.equal(tool.annotations.destructiveHint, false);
  for (const args of [{ chat_id: 'caller-chosen' }, { worker_id: 'wrk_chosen' }, null, [], 'session']) {
    const invalid = await tool.run(env, args, GRANT, context('actual-session'));
    assert.equal(invalid.isError, true);
    assert.equal(invalid.structuredContent.error.code, 'invalid_arguments');
  }
  const worker = await registerCrewWorker(env, GRANT, { name: 'Optional' });
  delete env.DOT_ROUTING_ENABLED;
  assert.deepEqual(chatRoutingTools(env), []);
  const annotated = await annotateCrewRegistration(env, GRANT, context('session'), wrap(worker));
  assert.deepEqual(annotated.structuredContent.chat_route, { status: 'unavailable', reason: 'routing_disabled' });
  assert.equal(annotated.structuredContent.worker_token, worker.worker_token);
  assert.equal(await cleanupChatRoutes(env), 0);
});

test('routes are stable for the same grant and session and isolate other sessions and grants', async t => {
  const env = setup(t);
  const first = await enroll(env, 'Research', 'session-A');
  const second = await enroll(env, 'Second worker', 'session-A');
  const otherChat = await enroll(env, 'Build', 'session-B');
  const otherGrant = await enroll(env, 'Another connection', 'session-A', OTHER_GRANT);
  const route = first.registered.structuredContent.chat_route;
  assert.equal(route.status, 'associated');
  assert.match(route.route_id, /^chat_[a-f0-9]{64}$/);
  assert.equal(second.registered.structuredContent.chat_route.route_id, route.route_id);
  assert.notEqual(otherChat.registered.structuredContent.chat_route.route_id, route.route_id);
  assert.notEqual(otherGrant.registered.structuredContent.chat_route.route_id, route.route_id);

  const found = await current(env, 'session-A');
  assert.equal(found.route_id, route.route_id);
  assert.equal(found.correlation_only, true);
  assert.deepEqual(found.workers.map(w => w.worker_id).sort(), [first.worker.worker_id, second.worker.worker_id].sort());
  assert.equal(Object.hasOwn(found, 'worker_id'), false, 'multiple matches never silently select a worker');
  const changedNonRoutingMetadata = await chatRoutingTools(env)[0].run(env, {}, GRANT, {
    client: 'chatgpt', metadata: { 'openai/session': 'session-A', 'openai/subject': 'ignored-subject', 'openai/organization': 'ignored-organization' },
  });
  assert.deepEqual(changedNonRoutingMetadata.structuredContent, found);
  const noWorkers = await current(env, 'new-session');
  assert.equal(noWorkers.status, 'available');
  assert.deepEqual(noWorkers.workers, []);
});

test('missing, malformed, oversized, and non-ChatGPT metadata returns an explicit fallback', async t => {
  const env = setup(t), worker = await registerCrewWorker(env, GRANT, { name: 'Manual enrollment' });
  const cases = [
    [undefined, 'client_not_supported'],
    [{ client: 'claude', metadata: { 'openai/session': 'pretend-chatgpt' } }, 'client_not_supported'],
    [{ client: 'chatgpt' }, 'session_metadata_unavailable'],
    [{ client: 'chatgpt', metadata: [] }, 'session_metadata_unavailable'],
    [{ client: 'chatgpt', metadata: { 'openai/subject': 'subject-only' } }, 'session_metadata_unavailable'],
    [context(undefined), 'session_metadata_invalid'], [context(null), 'session_metadata_invalid'],
    [context(123), 'session_metadata_invalid'], [context({ id: 'nested' }), 'session_metadata_invalid'],
    [context(''), 'session_metadata_invalid'], [context(' \t\n'), 'session_metadata_invalid'],
    [context('a'.repeat(257)), 'session_metadata_invalid'], [context('embedded\u0000control'), 'session_metadata_invalid'],
  ];
  for (const [ctx, reason] of cases) {
    const annotated = await annotateCrewRegistration(env, GRANT, ctx, wrap(worker));
    assert.deepEqual(annotated.structuredContent.chat_route, { status: 'unavailable', reason });
    assert.equal(annotated.structuredContent.worker_token, worker.worker_token);
    const lookedUp = await chatRoutingTools(env)[0].run(env, {}, GRANT, ctx);
    assert.deepEqual(lookedUp.structuredContent, { status: 'unavailable', reason, workers: [] });
  }
  assert.equal(count(env), 0);
});

test('metadata is opaque and only its grant-scoped digest is persisted or returned', async t => {
  const env = setup(t), session = 'opaque-conversation-value'.repeat(8);
  const worker = await registerCrewWorker(env, GRANT, { name: 'Research' });
  const ctx = { client: 'chatgpt', metadata: {
    'openai/session': session, 'openai/subject': 'private-subject-value', 'openai/organization': 'private-organization-value',
  } };
  const registered = await annotateCrewRegistration(env, GRANT, ctx, wrap(worker));
  assert.equal(registered.structuredContent.chat_route.status, 'associated');
  const lookedUp = await chatRoutingTools(env)[0].run(env, {}, GRANT, ctx);
  const stored = env.DB.raw.prepare('SELECT * FROM crew_chat_routes').all();
  for (const raw of [session, ctx.metadata['openai/subject'], ctx.metadata['openai/organization']]) {
    assert.equal(JSON.stringify(registered).includes(raw), false);
    assert.equal(JSON.stringify(lookedUp).includes(raw), false);
    assert.equal(JSON.stringify(stored).includes(raw), false);
  }
  assert.equal(JSON.stringify(stored).includes(worker.worker_token), false);
  assert.equal(JSON.stringify(lookedUp).includes(worker.worker_token), false);
  assert.equal(JSON.stringify(lookedUp).includes(await sha256hex(worker.worker_token)), false);
  assert.deepEqual(Object.keys(lookedUp.structuredContent.workers[0]).sort(), ['worker_id', 'name', 'role', 'expires_at', 'revoked'].sort());
  assert.notEqual((await current(env, ' ' + session)).route_id, lookedUp.structuredContent.route_id);
  assert.notEqual((await current(env, session.toUpperCase())).route_id, lookedUp.structuredContent.route_id);
  assert.equal((await current(env, 'a'.repeat(256))).status, 'available');
});

test('successful annotation preserves enrollment and original content without mutation', async t => {
  const env = setup(t), worker = await registerCrewWorker(env, GRANT, { name: 'Lead' });
  const original = { ...wrap(worker), _meta: { unrelated: 'preserve' } }, snapshot = structuredClone(original);
  const annotated = await annotateCrewRegistration(env, GRANT, context('lead'), original);
  assert.deepEqual(original, snapshot);
  const { chat_route, ...preserved } = annotated.structuredContent;
  assert.deepEqual(preserved, worker);
  assert.equal(chat_route.status, 'associated');
  assert.deepEqual(JSON.parse(annotated.content[0].text), annotated.structuredContent);
  assert.deepEqual(annotated._meta, original._meta);
  const customText = { content: [{ type: 'text', text: 'Enrollment completed.' }], structuredContent: worker };
  const customAnnotated = await annotateCrewRegistration(env, GRANT, context('lead'), customText);
  assert.equal(customAnnotated.content[0].text, 'Enrollment completed.');
  assert.deepEqual(JSON.parse(customAnnotated.content[1].text), { chat_route });
});

test('failed or nonstructured registration results are passed through without route writes', async t => {
  const env = setup(t);
  for (const original of [null, {}, { content: [] }, { isError: true, structuredContent: { worker_id: 'wrk_fake' } }]) {
    assert.equal(await annotateCrewRegistration(env, GRANT, context('session'), original), original);
  }
  assert.equal(count(env), 0);
});

test('an associated worker cannot silently move to a different conversation', async t => {
  const env = setup(t), { worker, registered } = await enroll(env, 'Research', 'first-chat');
  const again = await annotateCrewRegistration(env, GRANT, context('first-chat'), wrap(worker));
  assert.deepEqual(again.structuredContent.chat_route, registered.structuredContent.chat_route);
  const moved = await annotateCrewRegistration(env, GRANT, context('second-chat'), wrap(worker));
  assert.deepEqual(moved.structuredContent.chat_route, { status: 'unavailable', reason: 'worker_already_associated' });
  assert.equal((await current(env, 'first-chat')).workers[0].worker_id, worker.worker_id);
  assert.deepEqual((await current(env, 'second-chat')).workers, []);
  assert.equal(count(env), 1);
});

test('worker capability and grant are independently required before associating a registration result', async t => {
  const env = setup(t), worker = await registerCrewWorker(env, GRANT, { name: 'Real enrollment' });
  const changedCapability = await annotateCrewRegistration(env, GRANT, context('session'), wrap({ ...worker, worker_token: 'x'.repeat(43) }));
  assert.deepEqual(changedCapability.structuredContent.chat_route, { status: 'unavailable', reason: 'worker_unavailable' });
  const changedGrant = await annotateCrewRegistration(env, OTHER_GRANT, context('session'), wrap(worker));
  assert.deepEqual(changedGrant.structuredContent.chat_route, { status: 'unavailable', reason: 'worker_unavailable' });
  assert.equal(count(env), 0);
});

test('revoked or expired workers and revoked or expired grants cannot be associated', async t => {
  for (const invalidate of ['worker-revoked', 'worker-expired', 'grant-revoked', 'grant-expired']) {
    const env = setup(t), worker = await registerCrewWorker(env, GRANT, { name: invalidate }), now = Date.now();
    if (invalidate === 'worker-revoked') env.DB.raw.prepare('UPDATE crew_workers SET revoked_at = ?').run(now);
    if (invalidate === 'worker-expired') env.DB.raw.prepare('UPDATE crew_workers SET expires_at = ?').run(now);
    if (invalidate === 'grant-revoked') env.DB.raw.prepare('DELETE FROM oauth_tokens WHERE grant_id = ?').run(GRANT);
    if (invalidate === 'grant-expired') env.DB.raw.prepare('UPDATE oauth_tokens SET expires_at = ? WHERE grant_id = ?').run(now, GRANT);
    const registered = await annotateCrewRegistration(env, GRANT, context('session'), wrap(worker));
    assert.deepEqual(registered.structuredContent.chat_route, { status: 'unavailable', reason: 'worker_unavailable' }, invalidate);
    assert.equal(count(env), 0);
  }
});

test('the final insert refuses revocation, expiry, and capability changes after preflight', async t => {
  for (const invalidate of ['worker-revoked', 'worker-expired', 'worker-capability-changed', 'grant-revoked', 'grant-expired']) {
    const env = setup(t), worker = await registerCrewWorker(env, GRANT, { name: invalidate });
    const verifyBoundary = beforeOnce(env, /^INSERT INTO crew_chat_routes/, 'run', () => {
      const now = Date.now();
      if (invalidate === 'worker-revoked') env.DB.raw.prepare('UPDATE crew_workers SET revoked_at = ?').run(now);
      if (invalidate === 'worker-expired') env.DB.raw.prepare('UPDATE crew_workers SET expires_at = ?').run(0);
      if (invalidate === 'worker-capability-changed') env.DB.raw.prepare('UPDATE crew_workers SET token_hash = ?').run('0'.repeat(64));
      if (invalidate === 'grant-revoked') env.DB.raw.prepare('DELETE FROM oauth_tokens WHERE grant_id = ?').run(GRANT);
      if (invalidate === 'grant-expired') env.DB.raw.prepare('UPDATE oauth_tokens SET expires_at = ? WHERE grant_id = ?').run(0, GRANT);
    });
    const registered = await annotateCrewRegistration(env, GRANT, context('session'), wrap(worker));
    verifyBoundary();
    assert.deepEqual(registered.structuredContent.chat_route, { status: 'unavailable', reason: 'route_association_unavailable' }, invalidate);
    assert.equal(registered.structuredContent.worker_token, worker.worker_token);
    assert.notEqual(registered.isError, true);
    assert.equal(count(env), 0);
  }
});

test('revocation during final confirmation never reports a successful association', async t => {
  const env = setup(t), worker = await registerCrewWorker(env, GRANT, { name: 'Revoked during association' });
  const verifyBoundary = beforeOnce(env, /^SELECT r\.route_id/, 'first', () => {
    env.DB.raw.prepare('DELETE FROM oauth_tokens WHERE grant_id = ?').run(GRANT);
  });
  const registered = await annotateCrewRegistration(env, GRANT, context('session'), wrap(worker));
  verifyBoundary();
  assert.deepEqual(registered.structuredContent.chat_route, { status: 'unavailable', reason: 'route_association_unavailable' });
  assert.equal(await cleanupChatRoutes(env), 1);
  assert.equal(count(env), 0);
});

test('current chat omits inactive workers and refuses a connection without a live token', async t => {
  const env = setup(t);
  const active = await enroll(env, 'Active', 'session');
  const expired = await enroll(env, 'Expired', 'session');
  const revoked = await enroll(env, 'Revoked', 'session');
  env.DB.raw.prepare('UPDATE crew_workers SET expires_at = ? WHERE id = ?').run(0, expired.worker.worker_id);
  env.DB.raw.prepare('UPDATE crew_workers SET revoked_at = ? WHERE id = ?').run(Date.now(), revoked.worker.worker_id);
  const live = await current(env, 'session');
  assert.deepEqual(live.workers.map(w => w.worker_id), [active.worker.worker_id]);
  assert.equal(count(env), 3, 'read-only lookup does not perform cleanup writes');
  env.DB.raw.prepare('UPDATE oauth_tokens SET expires_at = ? WHERE grant_id = ?').run(0, GRANT);
  assert.deepEqual(await current(env, 'session'), { status: 'unavailable', reason: 'connection_unavailable', workers: [] });
});

test('a grant expiring while the lookup query completes does not return stale descriptors', async t => {
  const env = setup(t), now = Date.now();
  await enroll(env, 'Expiring connection', 'session');
  env.DB.raw.prepare('UPDATE oauth_tokens SET expires_at = ? WHERE grant_id = ?').run(now + 1000, GRANT);
  let clock = now;
  t.mock.method(Date, 'now', () => clock);
  const prepare = env.DB.prepare.bind(env.DB);
  env.DB.prepare = sql => {
    const decorate = statement => ({
      ...statement, bind: (...args) => decorate(statement.bind(...args)),
      all: async () => { const rows = await statement.all(); if (sql.startsWith('SELECT live.valid_until')) clock += 2000; return rows; },
    });
    return decorate(prepare(sql));
  };
  assert.deepEqual(await current(env, 'session'), { status: 'unavailable', reason: 'connection_unavailable', workers: [] });
});

test('forged session hints disclose no capability and cannot authorize job reads or claims', async t => {
  const env = setup(t), lead = await enroll(env, 'Lead', 'lead-session'), research = await enroll(env, 'Research', 'research-session');
  const job = await enqueueCrewJob(env, GRANT, {
    ...identity(lead.worker), target_worker_id: research.worker.worker_id, request_id: 'forged-session-test', prompt: 'A private synthetic task.',
  });
  // A hint is intentionally not an authenticity claim. Someone on this same grant can correlate
  // already-public labels, but receives no credential with which to fetch or execute the task.
  const forged = await current(env, 'research-session');
  assert.deepEqual(forged.workers.map(w => w.worker_id), [research.worker.worker_id]);
  for (const secret of [lead.worker.worker_token, research.worker.worker_token, job.job_id, 'A private synthetic task.']) {
    assert.equal(JSON.stringify(forged).includes(secret), false);
  }
  assert.deepEqual((await current(env, 'research-session', OTHER_GRANT)).workers, []);
  const noCapability = { worker_id: research.worker.worker_id, worker_token: 'x'.repeat(43), job_id: job.job_id };
  await assert.rejects(getCrewJob(env, GRANT, noCapability), e => e instanceof CrewError && e.reason === 'job_unavailable');
  await assert.rejects(claimCrewJob(env, GRANT, noCapability), e => e instanceof CrewError && e.reason === 'job_not_claimable');
  assert.equal(env.DB.raw.prepare('SELECT state FROM crew_jobs').get().state, 'queued');
});

test('optional database failure preserves the successful enrollment and emits only a fixed reason', async t => {
  const env = setup(t), worker = await registerCrewWorker(env, GRANT, { name: 'Still enrolled' });
  const original = wrap(worker), snapshot = structuredClone(original), session = 'private-session-should-not-escape';
  const verifyBoundary = beforeOnce(env, /^INSERT INTO crew_chat_routes/, 'run', () => {
    throw new Error('Private backend diagnostics: ' + session + ' other-secret-diagnostic');
  });
  const registered = await annotateCrewRegistration(env, GRANT, context(session), original);
  verifyBoundary();
  assert.deepEqual(original, snapshot);
  const { chat_route, ...preserved } = registered.structuredContent;
  assert.deepEqual(preserved, worker);
  assert.deepEqual(chat_route, { status: 'unavailable', reason: 'route_storage_unavailable' });
  assert.notEqual(registered.isError, true);
  assert.equal(JSON.stringify(registered).includes(session), false);
  assert.equal(JSON.stringify(registered).includes('other-secret-diagnostic'), false);
  assert.equal(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM crew_workers').get().n, 1);
  assert.equal(count(env), 0);
});

test('missing optional route storage reports unavailable without rolling back worker creation', async t => {
  const env = setup(t), worker = await registerCrewWorker(env, GRANT, { name: 'Migration not applied' });
  env.DB.raw.exec('DROP TABLE crew_chat_routes');
  const registered = await annotateCrewRegistration(env, GRANT, context('session'), wrap(worker));
  assert.equal(registered.structuredContent.worker_token, worker.worker_token);
  assert.deepEqual(registered.structuredContent.chat_route, { status: 'unavailable', reason: 'route_storage_unavailable' });
  assert.deepEqual(await current(env, 'session'), { status: 'unavailable', reason: 'route_storage_unavailable', workers: [] });
});

test('cleanup removes orphan, mismatched, expired, and revoked routes while retaining active bindings', async t => {
  const env = setup(t);
  const active = await enroll(env, 'Keep', 'session'), expired = await enroll(env, 'Expired', 'session');
  const revoked = await enroll(env, 'Revoked', 'session'), grantRevoked = await enroll(env, 'Grant revoked', 'session', OTHER_GRANT);
  env.DB.raw.prepare('UPDATE crew_workers SET expires_at = ? WHERE id = ?').run(0, expired.worker.worker_id);
  env.DB.raw.prepare('UPDATE crew_workers SET revoked_at = ? WHERE id = ?').run(Date.now(), revoked.worker.worker_id);
  env.DB.raw.prepare('DELETE FROM oauth_tokens WHERE grant_id = ?').run(OTHER_GRANT);
  env.DB.raw.prepare('INSERT INTO crew_chat_routes (worker_id, grant_id, route_id, created_at) VALUES (?, ?, ?, ?)')
    .run('wrk_orphan', GRANT, 'chat_orphan', Date.now());
  const mismatched = await registerCrewWorker(env, GRANT, { name: 'Mismatched binding' });
  env.DB.raw.prepare('INSERT INTO crew_chat_routes (worker_id, grant_id, route_id, created_at) VALUES (?, ?, ?, ?)')
    .run(mismatched.worker_id, OTHER_GRANT, 'chat_mismatched', Date.now());
  assert.ok(grantRevoked.worker.worker_id);
  assert.equal(await cleanupChatRoutes(env), 5);
  assert.equal(count(env), 1);
  assert.equal(env.DB.raw.prepare('SELECT worker_id FROM crew_chat_routes').get().worker_id, active.worker.worker_id);
  assert.equal(await cleanupChatRoutes(env), 0);
});

test('association admission is atomic and bounded to sixteen rows per grant', async t => {
  const env = setup(t), now = Date.now(), token = 'x'.repeat(43), tokenHash = await sha256hex(token);
  // Direct fixture enrollment isolates the optional association's own cap from the core worker cap.
  const insertWorker = env.DB.raw.prepare('INSERT INTO crew_workers (id, grant_id, name, role, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const registrations = Array.from({ length: 24 }, (_, n) => {
    const id = 'wrk_fixture_' + n;
    insertWorker.run(id, GRANT, 'Worker ' + n, 'worker', tokenHash, now + n, now + DAY);
    return wrap({ worker_id: id, worker_token: token, name: 'Worker ' + n, role: 'worker', expires_at: new Date(now + DAY).toISOString() });
  });
  const results = await Promise.all(registrations.map(registered => annotateCrewRegistration(env, GRANT, context('same-chat'), registered)));
  assert.equal(results.filter(r => r.structuredContent.chat_route.status === 'associated').length, 16);
  assert.equal(count(env), 16);
  const found = await current(env, 'same-chat');
  assert.equal(found.workers.length, 16);
  assert.equal(new Set(found.workers.map(w => w.worker_id)).size, 16);
});

test('global route admission stays bounded and cleanup frees an inactive slot', async t => {
  const env = setup(t), now = Date.now(), token = 'x'.repeat(43), tokenHash = await sha256hex(token);
  const insertWorker = env.DB.raw.prepare('INSERT INTO crew_workers (id, grant_id, name, role, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const insertRoute = env.DB.raw.prepare('INSERT INTO crew_chat_routes (worker_id, grant_id, route_id, created_at) VALUES (?, ?, ?, ?)');
  for (let n = 0; n < 1024; n++) {
    const grant = 'grant_fixture_' + Math.floor(n / 16), workerId = 'wrk_global_' + n;
    if (n % 16 === 0) seedGrant(env, grant, now);
    insertWorker.run(workerId, grant, 'Fixture', 'worker', tokenHash, now, now + DAY);
    insertRoute.run(workerId, grant, 'chat_fixture', now);
  }
  const candidate = { worker_id: 'wrk_candidate', worker_token: token, name: 'Candidate', role: 'worker', expires_at: new Date(now + DAY).toISOString() };
  insertWorker.run(candidate.worker_id, GRANT, candidate.name, candidate.role, tokenHash, now, now + DAY);
  const refused = await annotateCrewRegistration(env, GRANT, context('session'), wrap(candidate));
  assert.deepEqual(refused.structuredContent.chat_route, { status: 'unavailable', reason: 'route_association_unavailable' });
  assert.equal(count(env), 1024);
  env.DB.raw.prepare('UPDATE crew_workers SET revoked_at = ? WHERE id = ?').run(now, 'wrk_global_0');
  const admitted = await annotateCrewRegistration(env, GRANT, context('session'), wrap(candidate));
  assert.equal(admitted.structuredContent.chat_route.status, 'associated');
  assert.equal(count(env), 1024);
});
