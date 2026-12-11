import test from 'node:test';
import assert from 'node:assert/strict';
import { connection, fakeIdentityCapy, identityEnvironment, HARBOR } from './identity-fixtures.mjs';
import { subscribeCrew, unsubscribeCrew, CREW_EVENT } from '../src/crew-events.mjs';
import { deliverWorkFeedback, tickWorkFeedback } from '../src/work-feedback.mjs';
import { SECRET, expectedSignature } from './helpers.mjs';
import { position } from '../src/threads.mjs';
import { identityEnabled } from '../src/identities.mjs';

const proof = worker => ({ worker_id: worker.worker_id, worker_token: worker.worker_token });
const subscribe = (conn, worker, suffix) => subscribeCrew(conn.resolved, conn.grant, { name: CREW_EVENT, arguments: proof(worker),
  delivery: { mode: 'webhook', url: 'https://connectors.api.openai.com/callbacks/' + suffix, secret: SECRET } });
async function setup(t) {
  const env = identityEnvironment(), f = fakeIdentityCapy(t);
  f.threads.set('thread_harbor', { projectId: HARBOR, messages: [] });
  const conn = await connection(env, 'tundra_crew'), a = await conn.worker('Research'), b = await conn.worker('Build');
  const resource = { resource_kind: 'thread', resource_id: 'thread_harbor' };
  const claimed = await conn.tool('bridge_owner_claim', { ...resource, ...proof(a) });
  assert.equal(claimed.isError, undefined);
  const sa = await subscribe(conn, a, 'research');
  await subscribe(conn, b, 'build');
  const owner = await env.DB.prepare('SELECT * FROM ownership_resources WHERE resource_id=?').bind('thread_harbor').first();
  const when = owner.updated_at + 1;
  f.threads.get('thread_harbor').messages.push({ id: position(when), source: 'assistant', text: 'The change passed its test.', createdAt: new Date(when).toISOString() });
  return { env, f, conn, a, b, resource, sa };
}

test('ordinary Capy feedback reaches only its exact owner, is signed, and never completes a queue task', async t => {
  const { env, f, conn, a, b } = await setup(t);
  await tickWorkFeedback(conn.resolved);
  const delivered = f.callbacks.filter(x => x.body.name === CREW_EVENT);
  assert.equal(delivered.length, 1);
  assert.match(delivered[0].url, /research$/);
  assert.equal(delivered[0].body.data.worker_id, a.worker_id);
  assert.equal(delivered[0].body.data.kind, 'work_feedback');
  assert.equal(delivered[0].headers['webhook-signature'], expectedSignature(SECRET, delivered[0].body.eventId,
    delivered[0].headers['webhook-timestamp'], JSON.stringify(delivered[0].body)));
  const json = JSON.stringify(delivered);
  assert.ok(!json.includes('The change passed'));
  assert.ok(!json.includes(a.worker_token));
  assert.ok(!json.includes(b.worker_id));
  const notification = delivered[0].body.data.notification_id;
  const allowed = await conn.tool('bridge_feedback_get', { ...proof(a), notification_id: notification });
  assert.equal(allowed.structuredContent.resource.id, 'thread_harbor');
  assert.equal(allowed.structuredContent.changes.length, 1);
  assert.equal((await conn.tool('bridge_feedback_get', { ...proof(b), notification_id: notification })).isError, true);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM crew_jobs').first()).n, 0);
  await tickWorkFeedback(conn.resolved);
  assert.equal(f.callbacks.filter(x => x.body.name === CREW_EVENT).length, 1);
});

test('subscription lapse holds feedback for its owner and explicit unsubscribe cancels pending delivery', async t => {
  const { env, f, conn, a, sa } = await setup(t);
  // Record feedback without successfully sending it.
  f.intercept(call => call.path.endsWith('/threads/thread_harbor') &&
    f.calls.filter(c => c.path.endsWith('/threads/thread_harbor')).length >= 3 ? Response.json({}, { status: 503 }) : null);
  await tickWorkFeedback(conn.resolved);
  // A failed access recheck must send no private content or fallback callback.
  const row = await env.DB.prepare('SELECT id FROM work_feedback_notifications').first();
  assert.ok(row);
  await env.DB.prepare("UPDATE work_feedback_deliveries SET state='pending',next_at=0").run();
  await unsubscribeCrew(conn.resolved, conn.grant, { id: sa.id });
  assert.equal((await env.DB.prepare('SELECT state FROM work_feedback_deliveries').first()).state, 'cancelled');
  f.intercept(null);
  await subscribe(conn, a, 'research');
  const before = f.callbacks.filter(x => x.body.name === CREW_EVENT).length;
  await deliverWorkFeedback(conn.resolved);
  assert.equal(f.callbacks.filter(x => x.body.name === CREW_EVENT).length, before);
});

for (const flag of ['false', undefined]) for (const state of ['pending', 'sending']) {
  test(`unsubscribe cancels ${state} owner feedback with ownership flag ${flag ?? 'absent'}`, async t => {
    const { env, f, conn, a, sa } = await setup(t);
    await tickWorkFeedback(conn.resolved);
    const before = f.callbacks.filter(c => c.body.name === CREW_EVENT).length;
    assert.equal(before, 1);
    await env.DB.prepare('UPDATE work_feedback_deliveries SET state=?,next_at=0,lease=?,lease_until=?')
      .bind(state, state === 'sending' ? 'old-dispatch-lease' : null, Date.now() + 60_000).run();
    if (flag === undefined) delete conn.resolved.OWNERSHIP_ENABLED;
    else conn.resolved.OWNERSHIP_ENABLED = flag;

    // An unrelated grant cannot turn a known subscription ID into cancellation authority.
    await unsubscribeCrew(conn.resolved, 'unrelated-grant', { id: sa.id });
    assert.equal((await env.DB.prepare('SELECT state FROM work_feedback_deliveries').first()).state, state);
    await unsubscribeCrew(conn.resolved, conn.grant, { id: sa.id });
    const cancelled = await env.DB.prepare('SELECT state,lease FROM work_feedback_deliveries').first();
    assert.equal(cancelled.state, 'cancelled');
    assert.equal(cancelled.lease, null);
    assert.equal(await env.DB.prepare('SELECT id FROM crew_subscriptions WHERE id=?').bind(sa.id).first(), null);

    conn.resolved.OWNERSHIP_ENABLED = 'true';
    const renewed = await subscribe(conn, a, 'research');
    assert.equal(renewed.id, sa.id);
    await deliverWorkFeedback(conn.resolved);
    assert.equal(f.callbacks.filter(c => c.body.name === CREW_EVENT).length, before);
    assert.equal((await env.DB.prepare('SELECT state FROM work_feedback_deliveries').first()).state, 'cancelled');
  });
}

test('handoff makes an old feedback receipt unreadable and prevents a queued old-owner wake', async t => {
  const { env, f, conn, a, b, resource } = await setup(t);
  await tickWorkFeedback(conn.resolved);
  const n = await env.DB.prepare('SELECT id FROM work_feedback_notifications').first();
  await env.DB.prepare("UPDATE work_feedback_deliveries SET state='pending',next_at=0").run();
  const offer = await conn.tool('bridge_owner_offer_handoff', { ...resource, ...proof(a), epoch: 1,
    target_identity_id: 'tundra_crew', target_worker_id: b.worker_id, request_id: 'handoff-feedback' });
  assert.equal(offer.isError, undefined);
  assert.equal((await conn.tool('bridge_owner_accept_handoff', { ...proof(b), handoff_id: offer.structuredContent.handoff_id })).isError, undefined);
  const before = f.callbacks.filter(x => x.body.name === CREW_EVENT).length;
  await deliverWorkFeedback(conn.resolved);
  assert.equal(f.callbacks.filter(x => x.body.name === CREW_EVENT).length, before);
  assert.equal((await conn.tool('bridge_feedback_get', { ...proof(a), notification_id: n.id })).isError, true);
  assert.equal((await conn.tool('bridge_feedback_get', { ...proof(b), notification_id: n.id })).isError, true);
});

test('revocation during callback signing stops feedback before HTTP starts', async t => {
  const { env, f, conn } = await setup(t);
  const sign = crypto.subtle.sign.bind(crypto.subtle);
  t.mock.method(crypto.subtle, 'sign', async (...args) => {
    const value = await sign(...args);
    await env.DB.prepare('DELETE FROM oauth_tokens WHERE grant_id=?').bind(conn.grant).run();
    return value;
  });
  await tickWorkFeedback(conn.resolved);
  assert.equal(f.callbacks.filter(x => x.body.name === CREW_EVENT).length, 0);
});

test('other identities and messages older than the claim do not wake this owner', async t => {
  const { env, f, conn } = await setup(t);
  const owner = await env.DB.prepare('SELECT updated_at FROM ownership_resources').first();
  f.threads.get('thread_harbor').messages = [{ id: position(owner.updated_at - 10), source: 'assistant', text: 'Old result', createdAt: new Date(owner.updated_at - 10).toISOString() }];
  const kiwi = await connection(env, 'kiwi_crew');
  await tickWorkFeedback(kiwi.resolved);
  await tickWorkFeedback(conn.resolved);
  assert.equal(f.callbacks.filter(x => x.body.name === CREW_EVENT).length, 0);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM work_feedback_notifications').first()).n, 0);
});

test('feedback read rechecks authority after the asynchronous Capy lookup', async t => {
  const { env, f, conn, a } = await setup(t);
  await tickWorkFeedback(conn.resolved);
  const n = await env.DB.prepare('SELECT id FROM work_feedback_notifications').first();
  f.intercept(async call => {
    if (call.path.endsWith('/threads/thread_harbor')) await env.DB.prepare('DELETE FROM oauth_tokens WHERE grant_id=?').bind(conn.grant).run();
  });
  const response = await conn.tool('bridge_feedback_get', { ...proof(a), notification_id: n.id });
  assert.equal(response.isError, true);
  assert.ok(!JSON.stringify(response).includes('thread_harbor'));
});

test('a filled inbox keeps the unread feedback cursor until it can admit the notification', async t => {
  const { env, f, conn } = await setup(t);
  const now = Date.now();
  env.DB.raw.exec(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<4096)
    INSERT INTO work_feedback_notifications (id,namespace,resource_kind,resource_id,resource_ref,project_id,epoch,identity_id,grant_id,worker_id,changes,created_at)
    SELECT 'full_'||n,'quota-fixture','thread','thread_quota','thread_quota','project_harbor',1,'legacy','quota-grant','quota-worker','[]',${now} FROM seq`);
  await tickWorkFeedback(conn.resolved);
  const held = await env.DB.prepare('SELECT cursor,seen,problem FROM work_feedback_state').first();
  assert.equal(held.cursor, null);
  assert.equal(held.seen, '{}');
  assert.equal(held.problem, 'feedback_read_unavailable');
  assert.equal(f.callbacks.filter(x => x.body.name === CREW_EVENT).length, 0);
  await env.DB.prepare("DELETE FROM work_feedback_notifications WHERE namespace='quota-fixture'").run();
  await tickWorkFeedback(conn.resolved);
  assert.equal(f.callbacks.filter(x => x.body.name === CREW_EVENT).length, 1);
});

test('an attempt reserved before a delayed identity disable is unspent when no HTTP request starts', async t => {
  const { env, f, conn } = await setup(t);
  const original = env.DB.prepare, registry = env.BRIDGE_IDENTITIES_JSON;
  let injected = false;
  env.DB.prepare = query => {
    const wrap = stmt => ({ ...stmt, bind: (...values) => wrap(stmt.bind(...values)), first: async () => {
      const result = await stmt.first();
      if (!injected && query.includes('WITH eligible AS') && query.includes('UPDATE work_feedback_deliveries') && result) {
        injected = true; const disabled = JSON.parse(registry); disabled.tundra_crew.enabled = false; env.BRIDGE_IDENTITIES_JSON = JSON.stringify(disabled);
      }
      return result;
    } });
    return wrap(original(query));
  };
  await tickWorkFeedback(conn.resolved);
  assert.equal(injected, true);
  assert.equal(f.callbacks.filter(x => x.body.name === CREW_EVENT).length, 0);
  const d = await original('SELECT attempts,state FROM work_feedback_deliveries').first();
  assert.equal(d.attempts, 0); assert.equal(d.state, 'pending');
  env.DB.prepare = original; env.BRIDGE_IDENTITIES_JSON = registry;
});

test('ChatGPT client disable and namespace changes both stop a pending feedback delivery', async t => {
  const { env, f, conn, a } = await setup(t);
  await tickWorkFeedback(conn.resolved);
  const n = await env.DB.prepare('SELECT id FROM work_feedback_notifications').first();
  await env.DB.prepare("UPDATE work_feedback_deliveries SET state='pending',next_at=0").run();
  const before = f.callbacks.filter(x => x.body.name === CREW_EVENT).length;
  conn.resolved.OAUTH_CLIENTS = 'claude';
  assert.equal(identityEnabled(conn.resolved), true, 'the identity itself stays enabled');
  assert.equal(await deliverWorkFeedback(conn.resolved), 0);
  conn.resolved.OAUTH_CLIENTS = 'chatgpt';
  conn.resolved.OWNERSHIP_NAMESPACE = 'capy:another-org';
  assert.equal(await deliverWorkFeedback(conn.resolved), 0);
  env.OWNERSHIP_NAMESPACE = 'capy:another-org';
  assert.equal((await conn.tool('bridge_feedback_get', { ...proof(a), notification_id: n.id })).isError, true);
  assert.equal(f.callbacks.filter(x => x.body.name === CREW_EVENT).length, before);
});

test('new-thread feedback between provider creation and owner binding is retained', async t => {
  const { env, f, conn, a } = await setup(t), now = Date.now();
  await env.DB.prepare('UPDATE ownership_resources SET updated_at=?').bind(now).run();
  await env.DB.prepare(`INSERT INTO ownership_creations
    (id,namespace,project_id,identity_id,grant_id,worker_id,request_id,request_hash,operation,resource_kind,token_hash,state,
      resource_id,resource_ref,created_at,dispatched_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind('create_fixture', env.OWNERSHIP_NAMESPACE, HARBOR, 'tundra_crew', conn.grant,
    a.worker_id, 'create-fixture', 'fixture-hash', 'threads.create', 'thread', 'fixture-token-hash', 'applied',
    'thread_harbor', 'thread_harbor', now - 200, now - 100, now).run();
  f.threads.get('thread_harbor').messages = [{ id: position(now - 50), source: 'assistant', text: 'A very quick result.', createdAt: new Date(now - 50).toISOString() }];
  await tickWorkFeedback(conn.resolved);
  assert.equal(f.callbacks.filter(x => x.body.name === CREW_EVENT).length, 1);
});

test('a bounded issue history larger than 200 comments stays quiet after inbox retention cleanup', async t => {
  const env = identityEnvironment(), f = fakeIdentityCapy(t), conn = await connection(env, 'tundra_crew'), a = await conn.worker('Lead');
  f.comments.set('HBR-1', { id: 'issue_one', projectId: HARBOR, comments: [] });
  await conn.tool('bridge_owner_claim', { resource_kind: 'issue', resource_id: 'HBR-1', ...proof(a) });
  await subscribe(conn, a, 'issue-owner');
  const owner = await env.DB.prepare('SELECT updated_at FROM ownership_resources').first();
  f.comments.get('HBR-1').comments = Array.from({ length: 300 }, (_, i) => ({ id: 'comment_' + i, body: 'Feedback ' + i,
    author: { kind: 'thread', id: 'captain_one' }, createdAt: new Date(owner.updated_at + i + 1).toISOString() }));
  await tickWorkFeedback(conn.resolved);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM work_feedback_notifications').first()).n, 3);
  const before = f.callbacks.filter(x => x.body.name === CREW_EVENT).length;
  assert.equal(before, 3);
  await env.DB.prepare('DELETE FROM work_feedback_deliveries').run();
  await env.DB.prepare('DELETE FROM work_feedback_notifications').run();
  await tickWorkFeedback(conn.resolved);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM work_feedback_notifications').first()).n, 0);
  assert.equal(f.callbacks.filter(x => x.body.name === CREW_EVENT).length, before);
});
