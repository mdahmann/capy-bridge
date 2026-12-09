import test from 'node:test';
import assert from 'node:assert/strict';
import { connection, fakeIdentityCapy, identityEnvironment, HARBOR } from './identity-fixtures.mjs';
import { subscribeCrew, unsubscribeCrew, CREW_EVENT } from '../src/crew-events.mjs';
import { deliverWorkFeedback, tickWorkFeedback } from '../src/work-feedback.mjs';
import { SECRET } from './helpers.mjs';
import { position } from '../src/threads.mjs';

for (const flag of ['false', undefined]) for (const state of ['pending', 'sending']) {
  test(`unsubscribe cancels ${state} owner feedback with ownership flag ${flag ?? 'absent'}`, async t => {
    const env = identityEnvironment(), f = fakeIdentityCapy(t), conn = await connection(env, 'tundra_crew');
    const worker = await conn.worker('Research');
    const proof = { worker_id: worker.worker_id, worker_token: worker.worker_token };
    f.threads.set('thread_harbor', { projectId: HARBOR, messages: [] });
    const claimed = await conn.tool('bridge_owner_claim', { resource_kind: 'thread', resource_id: 'thread_harbor', ...proof });
    assert.equal(claimed.isError, undefined);
    const params = { name: CREW_EVENT, arguments: proof,
      delivery: { mode: 'webhook', url: 'https://connectors.api.openai.com/callbacks/research', secret: SECRET } };
    const subscription = await subscribeCrew(conn.resolved, conn.grant, params);
    const owner = await env.DB.prepare('SELECT updated_at FROM ownership_resources').first();
    const at = owner.updated_at + 1;
    f.threads.get('thread_harbor').messages.push({ id: position(at), source: 'assistant', text: 'Result', createdAt: new Date(at).toISOString() });
    await tickWorkFeedback(conn.resolved);
    const before = f.callbacks.filter(c => c.body.name === CREW_EVENT).length;
    assert.equal(before, 1);
    await env.DB.prepare('UPDATE work_feedback_deliveries SET state=?,next_at=0,lease=?,lease_until=?')
      .bind(state, state === 'sending' ? 'old-dispatch-lease' : null, Date.now() + 60_000).run();
    if (flag === undefined) delete conn.resolved.OWNERSHIP_ENABLED;
    else conn.resolved.OWNERSHIP_ENABLED = flag;

    // An unrelated grant cannot turn a known subscription ID into cancellation authority.
    await unsubscribeCrew(conn.resolved, 'unrelated-grant', { id: subscription.id });
    assert.equal((await env.DB.prepare('SELECT state FROM work_feedback_deliveries').first()).state, state);
    await unsubscribeCrew(conn.resolved, conn.grant, { id: subscription.id });
    const cancelled = await env.DB.prepare('SELECT state,lease FROM work_feedback_deliveries').first();
    assert.equal(cancelled.state, 'cancelled');
    assert.equal(cancelled.lease, null);
    assert.equal(await env.DB.prepare('SELECT id FROM crew_subscriptions WHERE id=?').bind(subscription.id).first(), null);

    conn.resolved.OWNERSHIP_ENABLED = 'true';
    const renewed = await subscribeCrew(conn.resolved, conn.grant, params);
    assert.equal(renewed.id, subscription.id);
    await deliverWorkFeedback(conn.resolved);
    assert.equal(f.callbacks.filter(c => c.body.name === CREW_EVENT).length, before);
    assert.equal((await env.DB.prepare('SELECT state FROM work_feedback_deliveries').first()).state, 'cancelled');
  });
}
