import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { environment } from './d1.mjs';
import { registerCrewWorker } from '../src/crew.mjs';
import { resolveIdentityEnvironment } from '../src/identities.mjs';
import { OwnershipError, claimOwnership, ownershipRecord, ownershipStatus, ownershipTools,
  offerOwnershipHandoff, acceptOwnershipHandoff, cancelOwnershipHandoff, reserveOwnedMutation,
  dispatchOwnedMutation, settleOwnedMutation, cancelAdmittedMutation, reconcileOwnedMutation,
  runOwnedMutation } from '../src/ownership.mjs';

const ITEM = { kind: 'issue', id: 'issue_one', project_id: 'project_shared', ref: 'BASE-50' };
const OTHER = { kind: 'thread', id: 'thread_other', project_id: 'project_shared' };
const resolve = async () => ITEM;
const descriptor = (request_id = 'request_one', body = 'synthetic body') => ({ request_id, operation: 'issues.comment', input: { body } });
const rejected = (promise, reason) => assert.rejects(promise, error => error instanceof OwnershipError && (!reason || error.reason === reason));
const proof = (worker, epoch = 1) => ({ worker_id: worker.worker_id, worker_token: worker.worker_token, epoch });
async function fixture(t) {
  const root = { ...environment(), DOT_ROUTING_ENABLED: 'true', OWNERSHIP_ENABLED: 'true', OWNERSHIP_NAMESPACE: 'capy_org_fixture',
    CHATGPT_CAPY_KEY: 'chatgpt_fixture_key', TUNDRA_CAPY_KEY: 'tundra_fixture_key',
    BRIDGE_IDENTITIES_JSON: JSON.stringify({
      chatgpt: { name: 'ChatGPT', credential_binding: 'CHATGPT_CAPY_KEY', actor_id: 'actor_chatgpt', target: 'tundra', project_ids: ['project_shared'], enabled: true },
      tundra: { name: 'Tundra', credential_binding: 'TUNDRA_CAPY_KEY', actor_id: 'actor_tundra', target: 'tundra', project_ids: ['project_shared'], enabled: true },
    }) };
  root.DB.raw.exec(readFileSync(new URL('../ownership-schema.sql', import.meta.url), 'utf8'));
  root.DB.raw.exec(readFileSync(new URL('../owned-creation-schema.sql', import.meta.url), 'utf8'));
  t.after(() => root.DB.raw.close());
  const at = Date.now();
  for (const id of ['chatgpt', 'tundra']) {
    root.DB.raw.prepare('INSERT INTO oauth_clients VALUES(?,?,?)').run('client_' + id, '["https://chatgpt.com/connector_platform_oauth_redirect"]', at);
    root.DB.raw.prepare('INSERT INTO oauth_tokens VALUES(?,?,?,?,?,?)').run('hash_' + id, 'access', 'client_' + id, 'grant_' + id, at, at + 86400000);
    root.DB.raw.prepare('INSERT INTO oauth_grant_identities VALUES(?,?,?)').run('grant_' + id, id, at);
  }
  const a = await resolveIdentityEnvironment(root, 'grant_chatgpt'), b = await resolveIdentityEnvironment(root, 'grant_tundra');
  const wa = await registerCrewWorker(a, 'grant_chatgpt', { name: 'Orchestrator' });
  const wb = await registerCrewWorker(b, 'grant_tundra', { name: 'Tundra' });
  return { root, a, b, wa, wb, pa: proof(wa), pb: proof(wb), ga: 'grant_chatgpt', gb: 'grant_tundra' };
}
const own = f => claimOwnership(f.a, f.ga, f.pa, ITEM);
const offer = (f, request_id = 'handoff_one') => offerOwnershipHandoff(f.a, f.ga, f.pa, ITEM,
  { request_id, target_identity_id: 'tundra', target_worker_id: f.wb.worker_id });

test('a shared canonical item has one owner even when two approved profiles claim concurrently', async t => {
  const f = await fixture(t);
  const replies = await Promise.allSettled([own(f), claimOwnership(f.b, f.gb, f.pb, ITEM)]);
  assert.equal(replies.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(f.root.DB.raw.prepare('SELECT COUNT(*) AS n FROM ownership_resources').get().n, 1);
  const row = await ownershipRecord(f.a, ITEM);
  assert.equal(row.epoch, 1);
  assert.equal(row.resource_ref, 'BASE-50');
});

test('owner persists through worker expiry, revocation and OAuth expiry without adoption', async t => {
  const f = await fixture(t); await own(f);
  f.root.DB.raw.prepare('UPDATE crew_workers SET expires_at=1,revoked_at=? WHERE id=?').run(Date.now(), f.wa.worker_id);
  f.root.DB.raw.prepare('UPDATE oauth_tokens SET expires_at=1 WHERE grant_id=?').run(f.ga);
  await rejected(claimOwnership(f.b, f.gb, f.pb, ITEM), 'ownership_claim_refused');
  await rejected(reserveOwnedMutation(f.a, f.ga, f.pa, ITEM, descriptor()), 'ownership_mutation_refused');
  const row = await ownershipRecord(f.b, ITEM);
  assert.equal(row.owner_identity_id, 'chatgpt');
  assert.equal(row.owner_worker_id, f.wa.worker_id);
});

test('worker capability, exact grant, verified identity and configured project access are all required', async t => {
  const f = await fixture(t); await own(f);
  await rejected(reserveOwnedMutation(f.a, f.ga, { ...f.pa, worker_token: f.wb.worker_token }, ITEM, descriptor()));
  await rejected(reserveOwnedMutation(f.a, f.gb, f.pa, ITEM, descriptor()));
  await rejected(reserveOwnedMutation(f.b, f.ga, f.pa, ITEM, descriptor()));
  await rejected(claimOwnership({ ...f.a }, f.ga, f.pa, OTHER), 'ownership_identity_disabled');
  await rejected(claimOwnership(f.a, f.ga, f.pa, { ...OTHER, project_id: 'project_forbidden' }), 'ownership_project_not_permitted');
  assert.equal(f.root.DB.raw.prepare('SELECT COUNT(*) AS n FROM ownership_operations').get().n, 0);
});

test('read visibility reports public owner status but cannot authorize a mutation or reveal capability/grant', async t => {
  const f = await fixture(t); await own(f);
  const status = await ownershipStatus(f.b, f.gb, ITEM), text = JSON.stringify(status);
  assert.equal(status.owner.identity_id, 'chatgpt');
  for (const secret of [f.ga, f.wa.worker_token, 'token_hash', 'request_hash']) assert.equal(text.includes(secret), false);
  await rejected(reserveOwnedMutation(f.b, f.gb, f.pb, ITEM, descriptor()), 'ownership_mutation_refused');
});

test('no mutation auto-claims a never-owned item and epoch is mandatory', async t => {
  const f = await fixture(t);
  await rejected(reserveOwnedMutation(f.a, f.ga, f.pa, ITEM, descriptor()), 'ownership_mutation_refused');
  await own(f);
  await rejected(reserveOwnedMutation(f.a, f.ga, { worker_id: f.wa.worker_id, worker_token: f.wa.worker_token }, ITEM, descriptor()), 'ownership_epoch_required');
  await rejected(reserveOwnedMutation(f.a, f.ga, Object.create(f.pa), ITEM, descriptor()), 'ownership_invalid_arguments');
});

test('one durable reservation wins concurrent different writes; exact repeats are receipts and body conflicts fail', async t => {
  const f = await fixture(t); await own(f);
  const replies = await Promise.allSettled([
    reserveOwnedMutation(f.a, f.ga, f.pa, ITEM, descriptor('one')),
    reserveOwnedMutation(f.a, f.ga, f.pa, ITEM, descriptor('two')),
  ]);
  assert.equal(replies.filter(r => r.status === 'fulfilled').length, 1);
  const admitted = replies.find(r => r.status === 'fulfilled').value;
  const key = f.root.DB.raw.prepare('SELECT request_id FROM ownership_operations WHERE id=?').get(admitted.operation_id).request_id;
  const duplicate = await reserveOwnedMutation(f.a, f.ga, f.pa, ITEM, descriptor(key));
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.operation_id, admitted.operation_id);
  assert.equal(Object.hasOwn(duplicate, 'operation_token'), false);
  await rejected(reserveOwnedMutation(f.a, f.ga, f.pa, ITEM, descriptor(key, 'different')), 'ownership_idempotency_conflict');
});

test('an in-flight mutation blocks handoff and competing writes until its definitive response settles', async t => {
  const f = await fixture(t); await own(f);
  let started, finish;
  const entered = new Promise(resolve => { started = resolve; });
  const wait = new Promise(resolve => { finish = resolve; });
  let executions = 0;
  const running = runOwnedMutation(f.a, f.ga, f.pa, ITEM, descriptor(), async () => {
    executions++; started(); await wait; return { http_status: 200 };
  }, value => ({ outcome: 'applied', receipt: value.http_status }));
  await entered;
  await rejected(offer(f), 'ownership_handoff_refused');
  await rejected(reserveOwnedMutation(f.a, f.ga, f.pa, ITEM, descriptor('other')), 'ownership_mutation_refused');
  finish();
  const result = await running;
  assert.equal(result.ownership.state, 'applied');
  const duplicate = await runOwnedMutation(f.a, f.ga, f.pa, ITEM, descriptor(), async () => { executions++; }, () => ({ outcome: 'applied' }));
  assert.equal(duplicate.duplicate, true); assert.equal(executions, 1);
  assert.equal((await offer(f)).state, 'offered');
});

test('an uncertain operation stays blocking after time passes; missing provider state cannot release it', async t => {
  const f = await fixture(t); await own(f);
  await rejected(runOwnedMutation(f.a, f.ga, f.pa, ITEM, descriptor(), async () => { throw new Error('private provider error'); }, () => ({ outcome: 'applied' })), 'ownership_operation_uncertain');
  const row = f.root.DB.raw.prepare('SELECT id,state FROM ownership_operations').get();
  assert.equal(row.state, 'uncertain');
  f.root.DB.raw.prepare('UPDATE ownership_operations SET created_at=1,updated_at=1').run();
  await rejected(offer(f), 'ownership_handoff_refused');
  await rejected(reconcileOwnedMutation(f.a, f.ga, f.pa, ITEM, row.id, async () => ({ outcome: 'not_applied', evidence_id: 'not_found' })), 'ownership_finality_not_established');
  assert.equal(f.root.DB.raw.prepare('SELECT state FROM ownership_operations').get().state, 'uncertain');
  await reconcileOwnedMutation(f.a, f.ga, f.pa, ITEM, row.id, async () => ({ provider_terminal: true, outcome: 'applied', evidence_id: 'provider_final_receipt' }));
  assert.equal((await offer(f)).state, 'offered');
});

test('only never-dispatched admissions may be cancelled; cancellation fences a stale executor', async t => {
  const f = await fixture(t); await own(f);
  const reserved = await reserveOwnedMutation(f.a, f.ga, f.pa, ITEM, descriptor());
  await cancelAdmittedMutation(f.a, f.ga, f.pa, ITEM, reserved.operation_id);
  await rejected(dispatchOwnedMutation(f.a, f.ga, f.pa, reserved), 'ownership_dispatch_refused');
  const next = await reserveOwnedMutation(f.a, f.ga, f.pa, ITEM, descriptor('next'));
  await dispatchOwnedMutation(f.a, f.ga, f.pa, next);
  await rejected(cancelAdmittedMutation(f.a, f.ga, f.pa, ITEM, next.operation_id), 'ownership_operation_not_cancellable');
});

test('grant revocation after reservation prevents dispatch and cannot silently release its hold', async t => {
  const f = await fixture(t); await own(f);
  const reserved = await reserveOwnedMutation(f.a, f.ga, f.pa, ITEM, descriptor());
  f.root.DB.raw.prepare('DELETE FROM oauth_tokens WHERE grant_id=?').run(f.ga);
  await rejected(dispatchOwnedMutation(f.a, f.ga, f.pa, reserved), 'ownership_dispatch_refused');
  await rejected(claimOwnership(f.b, f.gb, f.pb, ITEM), 'ownership_claim_refused');
  assert.equal(f.root.DB.raw.prepare('SELECT state FROM ownership_operations').get().state, 'admitted');
});

test('a delayed dispatch response cannot start an upstream write after worker authority expires', async t => {
  const f = await fixture(t); await own(f);
  const expiry = Date.now() + 100;
  f.root.DB.raw.prepare('UPDATE crew_workers SET expires_at=? WHERE id=?').run(expiry, f.wa.worker_id);
  const prepare = f.root.DB.prepare;
  f.root.DB.prepare = query => {
    const statement = prepare(query);
    if (!query.startsWith('UPDATE ownership_operations AS o SET')) return statement;
    return { bind(...values) {
      const bound = statement.bind(...values);
      return { ...bound, first: async () => {
        const result = await bound.first();
        assert.ok(result?.valid_until <= expiry);
        await new Promise(resolve => setTimeout(resolve, Math.max(0, expiry - Date.now()) + 10));
        return result;
      } };
    } };
  };
  let requests = 0;
  await rejected(runOwnedMutation(f.a, f.ga, f.pa, ITEM, descriptor(), async () => { requests++; return {}; },
    () => ({ outcome: 'applied' })), 'ownership_authority_expired');
  assert.equal(requests, 0);
  assert.equal(f.root.DB.raw.prepare('SELECT state FROM ownership_operations').get().state, 'not_applied');
});

test('execution-time worker and grant expiry fences apply after asynchronous admission delay', async t => {
  const f = await fixture(t); await own(f);
  const prepare = f.root.DB.prepare;
  f.root.DB.prepare = query => {
    if (query.startsWith('INSERT OR IGNORE INTO ownership_operations'))
      f.root.DB.raw.prepare('UPDATE crew_workers SET expires_at=1 WHERE id=?').run(f.wa.worker_id);
    return prepare(query);
  };
  await rejected(reserveOwnedMutation(f.a, f.ga, f.pa, ITEM, descriptor()), 'ownership_mutation_refused');
  assert.equal(f.root.DB.raw.prepare('SELECT COUNT(*) AS n FROM ownership_operations').get().n, 0);
});

test('handoff requires the exact recipient, live profile mapping, fresh access and explicit acceptance', async t => {
  const f = await fixture(t); await own(f);
  await rejected(offerOwnershipHandoff(f.a, f.ga, f.pa, ITEM, { request_id: 'bad', target_identity_id: 'chatgpt', target_worker_id: f.wb.worker_id }), 'ownership_handoff_refused');
  const handoff = await offer(f);
  await rejected(reserveOwnedMutation(f.a, f.ga, f.pa, ITEM, descriptor()), 'ownership_mutation_refused');
  await rejected(acceptOwnershipHandoff(f.a, f.ga, f.pa, handoff.handoff_id, resolve), 'ownership_handoff_unavailable');
  await assert.rejects(acceptOwnershipHandoff(f.b, f.gb, f.pb, handoff.handoff_id, async () => { throw new Error('access denied'); }));
  assert.equal((await ownershipRecord(f.a, ITEM)).owner_identity_id, 'chatgpt');
  const accepted = await acceptOwnershipHandoff(f.b, f.gb, f.pb, handoff.handoff_id, resolve);
  assert.equal(accepted.ownership.owner.identity_id, 'tundra'); assert.equal(accepted.ownership.owner.epoch, 2);
  assert.equal((await acceptOwnershipHandoff(f.b, f.gb, f.pb, handoff.handoff_id, resolve)).duplicate, true);
  await rejected(reserveOwnedMutation(f.a, f.ga, f.pa, ITEM, descriptor('stale')), 'ownership_mutation_refused');
  await rejected(reserveOwnedMutation(f.b, f.gb, f.pb, ITEM, descriptor('old_epoch')), 'ownership_mutation_refused');
  assert.equal((await reserveOwnedMutation(f.b, f.gb, proof(f.wb, 2), ITEM, descriptor('new_epoch'))).state, 'admitted');
});

test('concurrent handoff and mutation admission cannot both win', async t => {
  const f = await fixture(t); await own(f);
  const replies = await Promise.allSettled([offer(f), reserveOwnedMutation(f.a, f.ga, f.pa, ITEM, descriptor())]);
  assert.equal(replies.filter(r => r.status === 'fulfilled').length, 1);
  const counts = f.root.DB.raw.prepare("SELECT (SELECT COUNT(*) FROM ownership_handoffs WHERE state='offered')+(SELECT COUNT(*) FROM ownership_operations WHERE state='admitted') AS n").get();
  assert.equal(counts.n, 1);
});

test('a handoff transaction failure rolls the ownership epoch back', async t => {
  const f = await fixture(t); await own(f); const handoff = await offer(f);
  f.root.DB.raw.exec("CREATE TRIGGER reject_handoff BEFORE UPDATE OF state ON ownership_handoffs WHEN NEW.state='accepted' BEGIN SELECT RAISE(ABORT,'fixture failure'); END");
  await assert.rejects(acceptOwnershipHandoff(f.b, f.gb, f.pb, handoff.handoff_id, resolve));
  const row = await ownershipRecord(f.a, ITEM);
  assert.equal(row.owner_identity_id, 'chatgpt'); assert.equal(row.epoch, 1);
  assert.equal(f.root.DB.raw.prepare('SELECT state FROM ownership_handoffs').get().state, 'offered');
});

test('cancelled and expired offers never transfer ownership', async t => {
  const f = await fixture(t); await own(f); const cancelled = await offer(f);
  await cancelOwnershipHandoff(f.a, f.ga, f.pa, ITEM, cancelled.handoff_id);
  await rejected(acceptOwnershipHandoff(f.b, f.gb, f.pb, cancelled.handoff_id, resolve), 'ownership_handoff_refused');
  const expired = await offer(f, 'second_offer');
  f.root.DB.raw.prepare('UPDATE ownership_handoffs SET expires_at=1 WHERE id=?').run(expired.handoff_id);
  await rejected(acceptOwnershipHandoff(f.b, f.gb, f.pb, expired.handoff_id, resolve), 'ownership_handoff_refused');
  assert.equal((await ownershipRecord(f.a, ITEM)).owner_identity_id, 'chatgpt');
});

test('cancellation cannot use an unrelated item as its project/ownership proof', async t => {
  const f = await fixture(t); await own(f); await claimOwnership(f.a, f.ga, f.pa, OTHER);
  const reserved = await reserveOwnedMutation(f.a, f.ga, f.pa, ITEM, descriptor());
  await rejected(cancelAdmittedMutation(f.a, f.ga, f.pa, OTHER, reserved.operation_id), 'ownership_operation_not_cancellable');
  await cancelAdmittedMutation(f.a, f.ga, f.pa, ITEM, reserved.operation_id);
  const handoff = await offer(f);
  await rejected(cancelOwnershipHandoff(f.a, f.ga, f.pa, OTHER, handoff.handoff_id), 'ownership_handoff_refused');
});

test('stored operations and tool results contain no prompt, capability or execution token', async t => {
  const f = await fixture(t); await own(f);
  const reserved = await reserveOwnedMutation(f.a, f.ga, f.pa, ITEM, descriptor('sensitive', 'PRIVATE TASK BODY'));
  const dump = JSON.stringify(f.root.DB.raw.prepare('SELECT * FROM ownership_operations').all());
  for (const secret of ['PRIVATE TASK BODY', f.wa.worker_token, reserved.operation_token]) assert.equal(dump.includes(secret), false);
  const tools = ownershipTools(f.a, resolve), result = await tools.find(tool => tool.name === 'bridge_owner_status').run(f.a, { resource_kind: 'issue', resource_id: 'BASE-50' }, f.ga);
  assert.equal(result.isError, undefined);
  const view = JSON.stringify(result);
  for (const secret of [f.wa.worker_token, reserved.operation_token, f.ga, 'request_hash']) assert.equal(view.includes(secret), false);
});

test('a database failure cannot turn a dispatch into a successful unblocked result', async t => {
  const f = await fixture(t); await own(f);
  const actual = f.root.DB.prepare;
  const running = runOwnedMutation(f.a, f.ga, f.pa, ITEM, descriptor(), async () => {
    f.root.DB.prepare = query => {
      if (query.startsWith('UPDATE ownership_operations SET state=')) throw new Error('database unavailable');
      return actual(query);
    };
    return { status: 200 };
  }, () => ({ outcome: 'applied' }));
  await rejected(running, 'ownership_settlement_pending');
  f.root.DB.prepare = actual;
  assert.equal(f.root.DB.raw.prepare('SELECT state FROM ownership_operations').get().state, 'dispatched');
  await rejected(offer(f), 'ownership_handoff_refused');
});

test('schema fragment is additive and can be applied twice without changing ownership', async t => {
  const f = await fixture(t); await own(f);
  const before = f.root.DB.raw.prepare('SELECT * FROM ownership_resources').all();
  const migration = readFileSync(new URL('../migrations/0002-ownership.sql', import.meta.url), 'utf8');
  assert.equal(migration, readFileSync(new URL('../ownership-schema.sql', import.meta.url), 'utf8'));
  f.root.DB.raw.exec(migration); f.root.DB.raw.exec(migration);
  assert.deepEqual(f.root.DB.raw.prepare('SELECT * FROM ownership_resources').all(), before);
});
