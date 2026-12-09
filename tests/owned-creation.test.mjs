import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { environment } from './d1.mjs';
import { registerCrewWorker } from '../src/crew.mjs';
import { resolveIdentityEnvironment } from '../src/identities.mjs';
import { OwnershipError, claimOwnership, ownershipRecord, runOwnedMutation } from '../src/ownership.mjs';
import { runOwnedCreation, reconcileOwnedCreation } from '../src/owned-creation.mjs';

const PROJECT = 'project_shared';
const resource = id => ({ kind: 'thread', id, project_id: PROJECT });
const success = (id = 'thread_created', extra = {}) => ({ content: [{ type: 'text', text: 'Synthetic created item' }], structuredContent: { id, projectId: PROJECT, ...extra } });
const failed = (status, extra = {}) => ({ isError: true, content: [{ type: 'text', text: 'Synthetic refusal' }], structuredContent: { error: { code: 'upstream_http_error', status, ...extra } } });
const descriptor = (operation = 'threads.create', extra = {}) => ({ operation, project_id: PROJECT,
  args: { projectId: PROJECT, ...(operation === 'threads.create' ? { requestId: 'caller_key', message: 'PRIVATE CREATE PROMPT' } : { title: 'Synthetic issue' }), ...extra } });
const rejected = (promise, reason) => assert.rejects(promise, e => e instanceof OwnershipError && (!reason || e.reason === reason));
const proof = (w, request_id = 'creation_one') => ({ worker_id: w.worker_id, worker_token: w.worker_token, request_id });

async function fixture(t) {
  const root = { ...environment(), DOT_ROUTING_ENABLED: 'true', OWNERSHIP_ENABLED: 'true', OWNERSHIP_NAMESPACE: 'capy_org_fixture',
    CHATGPT_CAPY_KEY: 'chatgpt_fixture_key', TUNDRA_CAPY_KEY: 'tundra_fixture_key',
    BRIDGE_IDENTITIES_JSON: JSON.stringify({
      chatgpt: { name: 'ChatGPT', credential_binding: 'CHATGPT_CAPY_KEY', actor_id: 'actor_chatgpt', target: 'tundra', project_ids: [PROJECT], enabled: true },
      tundra: { name: 'Tundra', credential_binding: 'TUNDRA_CAPY_KEY', actor_id: 'actor_tundra', target: 'tundra', project_ids: [PROJECT], enabled: true },
    }) };
  for (const path of ['../ownership-schema.sql', '../owned-creation-schema.sql']) root.DB.raw.exec(readFileSync(new URL(path, import.meta.url), 'utf8'));
  t.after(() => root.DB.raw.close());
  const at = Date.now();
  for (const id of ['chatgpt', 'tundra']) {
    root.DB.raw.prepare('INSERT INTO oauth_clients VALUES(?,?,?)').run('client_' + id, '["https://chatgpt.com/connector_platform_oauth_redirect"]', at);
    root.DB.raw.prepare('INSERT INTO oauth_tokens VALUES(?,?,?,?,?,?)').run('hash_' + id, 'access', 'client_' + id, 'grant_' + id, at, at + 86400000);
    root.DB.raw.prepare('INSERT INTO oauth_grant_identities VALUES(?,?,?)').run('grant_' + id, id, at);
  }
  const ga = 'grant_chatgpt', gb = 'grant_tundra';
  const a = await resolveIdentityEnvironment(root, ga), b = await resolveIdentityEnvironment(root, gb);
  const wa = await registerCrewWorker(a, ga, { name: 'Creator ChatGPT' }), wb = await registerCrewWorker(b, gb, { name: 'Creator Tundra' });
  return { root, a, b, wa, wb, ga, gb, pa: proof(wa), pb: proof(wb) };
}
const create = (f, execute, value = descriptor(), p = f.pa) => runOwnedCreation(f.a, f.ga, p, value, execute);

test('thread creation binds ownership atomically and returns a replay receipt without another request', async t => {
  const f = await fixture(t); let calls = 0, sent;
  const args = descriptor();
  const first = await create(f, async rewritten => { calls++; sent = rewritten; return success(); }, args);
  assert.equal(first.isError, undefined);
  assert.match(sent.requestId, /^bridge_[a-f0-9]{64}$/);
  assert.notEqual(sent.requestId, args.args.requestId);
  assert.equal(args.args.requestId, 'caller_key', 'the caller input is not mutated');
  assert.equal(first.structuredContent.bridge_creation.state, 'applied');
  assert.deepEqual(first.structuredContent.bridge_ownership, { identity_id: 'chatgpt', worker_id: f.wa.worker_id, epoch: 1 });
  const duplicate = await create(f, async () => { calls++; return success('wrong'); });
  assert.equal(calls, 1); assert.equal(duplicate.structuredContent.previously_created, true);
  assert.equal(duplicate.structuredContent.id, 'thread_created');
  assert.equal(duplicate.structuredContent.bridge_creation.duplicate, true);
  await rejected(claimOwnership(f.b, f.gb, f.pb, resource('thread_created')), 'ownership_claim_refused');
  const dump = JSON.stringify(f.root.DB.raw.prepare('SELECT * FROM ownership_creations').all());
  for (const secret of ['PRIVATE CREATE PROMPT', f.wa.worker_token, f.a.CAPY_API_KEY]) assert.equal(dump.includes(secret), false);
});

test('thread provider idempotency keys differ across authenticated identities sharing caller keys', async t => {
  const f = await fixture(t), keys = [];
  await create(f, async args => { keys.push(args.requestId); return success('thread_a'); });
  await runOwnedCreation(f.b, f.gb, f.pb, descriptor(), async args => { keys.push(args.requestId); return success('thread_b'); });
  assert.equal(new Set(keys).size, 2);
  assert.equal(f.root.DB.raw.prepare('SELECT COUNT(*) AS n FROM ownership_resources').get().n, 2);
});

test('an in-flight creation blocks new project claims but permits writes to an already-owned item', async t => {
  const f = await fixture(t), existing = resource('thread_existing');
  await claimOwnership(f.a, f.ga, f.pa, existing);
  let entered, finish;
  const started = new Promise(resolve => { entered = resolve; }), paused = new Promise(resolve => { finish = resolve; });
  const running = create(f, async () => { entered(); await paused; return success(); });
  await started;
  await rejected(claimOwnership(f.b, f.gb, f.pb, resource('thread_created')), 'ownership_claim_refused');
  await rejected(claimOwnership(f.b, f.gb, f.pb, resource('thread_other')), 'ownership_claim_refused');
  const written = await runOwnedMutation(f.a, f.ga, { ...f.pa, epoch: 1 }, existing,
    { request_id: 'existing_write', operation: 'messages.send', input: { text: 'Synthetic' } },
    async () => ({ accepted: true }), () => ({ outcome: 'applied' }));
  assert.equal(written.ownership.state, 'applied');
  finish(); await running;
  await rejected(claimOwnership(f.b, f.gb, f.pb, resource('thread_created')), 'ownership_claim_refused');
  assert.equal((await claimOwnership(f.b, f.gb, f.pb, resource('thread_other'))).owned, true);
});

test('concurrent creates admit one project intent and same-request races never execute twice', async t => {
  const f = await fixture(t); let calls = 0;
  const run = () => create(f, async () => { calls++; return success(); });
  const results = await Promise.all([run(), run()]);
  assert.equal(calls, 1);
  assert.equal(f.root.DB.raw.prepare('SELECT COUNT(*) AS n FROM ownership_creations').get().n, 1);
  assert.ok(results.some(r => r.structuredContent.bridge_creation?.state === 'applied'));
});

test('non-idempotent issue creation is never retried after an uncertain response', async t => {
  const f = await fixture(t); let calls = 0;
  const execute = async args => { calls++; assert.equal(Object.hasOwn(args, 'requestId'), false); throw new Error('private transport failure'); };
  const first = await create(f, execute, descriptor('issues.create'));
  const again = await create(f, execute, descriptor('issues.create'));
  assert.equal(calls, 1); assert.equal(first.isError, true); assert.equal(again.isError, true);
  assert.equal(first.structuredContent.bridge_creation.state, 'uncertain');
  await rejected(runOwnedCreation(f.b, f.gb, f.pb, descriptor(), async () => success()), 'ownership_creation_refused');
  await rejected(claimOwnership(f.b, f.gb, f.pb, resource('unclaimed')), 'ownership_claim_refused');
});

test('the same request key with a different body conflicts even when the original result is known', async t => {
  const f = await fixture(t); await create(f, async () => success());
  await rejected(create(f, async () => success(), descriptor('threads.create', { message: 'different' })), 'ownership_idempotency_conflict');
});

test('issue success binds canonical ID and issue code, not a user-selected ownership key', async t => {
  const f = await fixture(t);
  const result = await create(f, async () => success('issue_created', { code: 'BASE-60' }), descriptor('issues.create'));
  assert.equal(result.structuredContent.bridge_creation.state, 'applied');
  const row = await ownershipRecord(f.a, { kind: 'issue', id: 'issue_created' });
  assert.equal(row.resource_ref, 'BASE-60'); assert.equal(row.owner_grant_id, f.ga);
});

test('definitive provider refusal settles not_applied and releases the project claim fence', async t => {
  const f = await fixture(t);
  const result = await create(f, async () => failed(401));
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.bridge_creation.state, 'not_applied');
  assert.equal((await claimOwnership(f.b, f.gb, f.pb, resource('thread_other'))).owned, true);
  const duplicate = await create(f, async () => { assert.fail('a rejected create must not automatically retry'); });
  assert.equal(duplicate.structuredContent.error.code, 'ownership_creation_not_applied');
});

test('a known prefetch tool refusal does not leave the project held', async t => {
  const f = await fixture(t);
  const result = await create(f, async () => ({ isError: true, content: [], structuredContent: { error: { code: 'bridge_has_no_capy_key' } } }));
  assert.equal(result.structuredContent.bridge_creation.state, 'not_applied');
});

test('timeouts, provider errors and unverifiable success bodies retain uncertainty', async t => {
  for (const [label, response] of [
    ['500', failed(500, { writeMayHaveSucceeded: true })], ['408', failed(408)],
    ['wrong project', success('thread_created', { projectId: 'project_other' })],
    ['missing identity', { content: [], structuredContent: { ok: true } }],
  ]) await t.test(label, async sub => {
    const f = await fixture(sub); const result = await create(f, async () => response);
    assert.equal(result.isError, true); assert.equal(result.structuredContent.bridge_creation.state, 'uncertain');
    assert.equal(f.root.DB.raw.prepare('SELECT COUNT(*) AS n FROM ownership_resources').get().n, 0);
    await rejected(claimOwnership(f.b, f.gb, f.pb, resource('thread_other')), 'ownership_claim_refused');
  });
});

test('an optional authoritative read can verify a missing project field without changing the returned ID', async t => {
  const f = await fixture(t); let reads = 0;
  const result = await runOwnedCreation(f.a, f.ga, f.pa, descriptor(), async () => success('thread_created', { projectId: null }),
    async (env, grant, ref) => { reads++; assert.equal(env, f.a); assert.equal(grant, f.ga); assert.equal(ref.id, 'thread_created'); return resource('thread_created'); });
  assert.equal(reads, 1); assert.equal(result.structuredContent.bridge_creation.state, 'applied');
});

test('a grant revoked during the external request still gets a protective owner record on known creation success', async t => {
  const f = await fixture(t);
  const result = await create(f, async () => { f.root.DB.raw.prepare('DELETE FROM oauth_tokens WHERE grant_id=?').run(f.ga); return success(); });
  assert.equal(result.structuredContent.bridge_creation.state, 'applied');
  const row = await ownershipRecord(f.b, resource('thread_created'));
  assert.equal(row.owner_grant_id, f.ga);
  await rejected(claimOwnership(f.b, f.gb, f.pb, resource('thread_created')), 'ownership_claim_refused');
});

test('a failed binding transaction cannot commit an owner without settling its creation intent', async t => {
  const f = await fixture(t);
  f.root.DB.raw.exec("CREATE TRIGGER ignore_creation_settle BEFORE UPDATE OF state ON ownership_creations WHEN NEW.state='applied' BEGIN SELECT RAISE(IGNORE); END");
  const result = await create(f, async () => success());
  assert.equal(result.structuredContent.bridge_creation.state, 'uncertain');
  assert.equal(f.root.DB.raw.prepare('SELECT COUNT(*) AS n FROM ownership_resources').get().n, 0);
  await rejected(claimOwnership(f.b, f.gb, f.pb, resource('thread_created')), 'ownership_claim_refused');
});

test('a lost binding response reads the committed receipt without recreating upstream work', async t => {
  const f = await fixture(t), batch = f.root.DB.batch; let calls = 0;
  f.root.DB.batch = async statements => { const result = await batch(statements); throw new Error('response lost after commit'); };
  const result = await create(f, async () => { calls++; return success(); });
  assert.equal(calls, 1); assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.bridge_creation.state, 'applied');
  assert.equal(f.root.DB.raw.prepare('SELECT COUNT(*) AS n FROM ownership_resources').get().n, 1);
});

test('an unexpected existing owner is never overwritten by a create response', async t => {
  const f = await fixture(t); await claimOwnership(f.b, f.gb, f.pb, resource('thread_created'));
  const result = await create(f, async () => success());
  assert.equal(result.structuredContent.bridge_creation.state, 'uncertain');
  assert.equal((await ownershipRecord(f.a, resource('thread_created'))).owner_identity_id, 'tundra');
});

test('authority expiry while the dispatch response is delayed prevents the external create', async t => {
  const f = await fixture(t), expiry = Date.now() + 100, prepare = f.root.DB.prepare;
  f.root.DB.raw.prepare('UPDATE crew_workers SET expires_at=? WHERE id=?').run(expiry, f.wa.worker_id);
  f.root.DB.prepare = query => {
    const statement = prepare(query);
    if (!query.startsWith("UPDATE ownership_creations AS c SET state='dispatched'")) return statement;
    return { bind(...values) { const bound = statement.bind(...values); return { ...bound, first: async () => {
      const row = await bound.first();
      await new Promise(resolve => setTimeout(resolve, Math.max(0, expiry - Date.now()) + 10));
      return row;
    } }; } };
  };
  let calls = 0; const result = await create(f, async () => { calls++; return success(); });
  assert.equal(calls, 0); assert.equal(result.structuredContent.bridge_creation.state, 'not_applied');
});

test('revocation before dispatch cancels only the never-sent intent', async t => {
  const f = await fixture(t), prepare = f.root.DB.prepare;
  f.root.DB.prepare = query => {
    if (query.startsWith("UPDATE ownership_creations AS c SET state='dispatched'")) f.root.DB.raw.prepare('DELETE FROM oauth_tokens WHERE grant_id=?').run(f.ga);
    return prepare(query);
  };
  let calls = 0; const result = await create(f, async () => { calls++; return success(); });
  assert.equal(calls, 0); assert.equal(result.structuredContent.bridge_creation.state, 'not_applied');
  assert.equal((await claimOwnership(f.b, f.gb, f.pb, resource('thread_other'))).owned, true);
});

test('creation reconciliation requires provider finality and binds the original owner without repeating creation', async t => {
  const f = await fixture(t);
  const pending = await create(f, async () => { throw new Error('timeout'); });
  const id = pending.structuredContent.bridge_creation.creation_id;
  await rejected(reconcileOwnedCreation(f.a, f.ga, f.pa, id, async () => ({ outcome: 'not_applied', evidence_id: 'not_found' })), 'ownership_finality_not_established');
  const recovered = await reconcileOwnedCreation(f.a, f.ga, f.pa, id,
    async () => ({ provider_terminal: true, outcome: 'applied', evidence_id: 'provider_final_receipt', resource: resource('thread_created') }));
  assert.equal(recovered.structuredContent.bridge_creation.state, 'applied');
  assert.equal((await ownershipRecord(f.b, resource('thread_created'))).owner_worker_id, f.wa.worker_id);
});

test('authority lost between reconciliation insert and settlement rolls the owner binding back', async t => {
  const f = await fixture(t);
  const pending = await create(f, async () => { throw new Error('timeout'); });
  const id = pending.structuredContent.bridge_creation.creation_id, batch = f.root.DB.batch;
  f.root.DB.batch = statements => batch([statements[0],
    f.root.DB.prepare('DELETE FROM oauth_tokens WHERE grant_id=?').bind(f.ga), ...statements.slice(1)]);
  const terminal = async () => ({ provider_terminal: true, outcome: 'applied', evidence_id: 'provider_final_receipt', resource: resource('thread_created') });
  await assert.rejects(reconcileOwnedCreation(f.a, f.ga, f.pa, id, terminal));
  assert.equal(f.root.DB.raw.prepare('SELECT COUNT(*) AS n FROM ownership_resources').get().n, 0);
  assert.equal(f.root.DB.raw.prepare('SELECT state FROM ownership_creations WHERE id=?').get(id).state, 'uncertain');
  assert.equal(f.root.DB.raw.prepare('SELECT COUNT(*) AS n FROM oauth_tokens WHERE grant_id=?').get(f.ga).n, 1,
    'the injected revocation rolled back with the entire transaction');
  f.root.DB.batch = batch;
  assert.equal((await reconcileOwnedCreation(f.a, f.ga, f.pa, id, terminal)).structuredContent.bridge_creation.state, 'applied');
});

test('project, identity, capability and request validation refuse before intent admission', async t => {
  const f = await fixture(t), noRun = async () => assert.fail('must not call upstream');
  await rejected(runOwnedCreation(f.a, f.gb, f.pa, descriptor(), noRun));
  await rejected(runOwnedCreation(f.b, f.ga, f.pa, descriptor(), noRun));
  await rejected(create(f, noRun, descriptor(), { ...f.pa, worker_token: f.wb.worker_token }));
  await rejected(create(f, noRun, { ...descriptor(), project_id: 'project_other' }));
  await rejected(create(f, noRun, { ...descriptor(), args: Object.create(descriptor().args) }));
  await rejected(create(f, noRun, descriptor(), { worker_id: f.wa.worker_id, worker_token: f.wa.worker_token }));
  assert.equal(f.root.DB.raw.prepare('SELECT COUNT(*) AS n FROM ownership_creations').get().n, 0);
});

test('the creation migration is additive and retains known creation receipts', async t => {
  const f = await fixture(t); await create(f, async () => success());
  const before = f.root.DB.raw.prepare('SELECT * FROM ownership_creations').all();
  const schema = readFileSync(new URL('../owned-creation-schema.sql', import.meta.url), 'utf8');
  assert.equal(schema, readFileSync(new URL('../migrations/0003-owned-creation.sql', import.meta.url), 'utf8'));
  f.root.DB.raw.exec(schema); f.root.DB.raw.exec(schema);
  assert.deepEqual(f.root.DB.raw.prepare('SELECT * FROM ownership_creations').all(), before);
});
