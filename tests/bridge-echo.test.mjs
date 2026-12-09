import test from 'node:test';
import assert from 'node:assert/strict';
import { connection, fakeIdentityCapy, identityEnvironment, HOME, HARBOR } from './identity-fixtures.mjs';
import { CALLBACK, fakeCapy, rpc, SECRET } from './helpers.mjs';
import { tick } from '../src/events.mjs';
import { position } from '../src/threads.mjs';
import { CREW_EVENT, subscribeCrew, tickCrew } from '../src/crew-events.mjs';
import { tickWorkFeedback } from '../src/work-feedback.mjs';

const ISSUE = 'capy.issue.activity', THREAD = 'capy.thread.mention';
const TUNDRA = 'user_tundra', CREW = 'user_tundra_crew', KIWI = 'user_kiwi_crew', HUMAN = 'user_person';
const user = id => ({ kind: 'user', id });
const proof = worker => ({ worker_id: worker.worker_id, worker_token: worker.worker_token });
const issue = (n, extra = {}) => ({ id: 'issue_' + n, code: 'HBR-' + n, projectId: HARBOR,
  title: 'Issue ' + n, assignees: [], mentions: [], closedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...extra });

async function watching(t, identity = 'legacy', implicit = false) {
  const env = identityEnvironment(false);
  env.CAPY_API_KEY = env.TUNDRA_CREW_KEY = env.KIWI_CREW_KEY = 'capy_test';
  if (implicit) delete env.BRIDGE_IDENTITIES_JSON;
  const { capy, seen } = fakeCapy(t), conn = await connection(env, identity);
  let now = Date.now(), message = 0;
  const w = { env, conn, capy,
    time: () => new Date(now + 1000).toISOString(),
    run: () => tick(conn.resolved, now += 60_000),
    wakes: name => seen.filter(s => s.json.name === name).map(s => s.json),
    async subscribe(name) {
      const response = await rpc(env, conn.access, 'events/subscribe', { name,
        arguments: { target: conn.resolved.TARGET, scope: [name === ISSUE ? 'capy:accessible-projects' : 'capy:managed-threads'] },
        delivery: { mode: 'webhook', url: CALLBACK + '/echo/' + identity + '/' + name, secret: SECRET } });
      assert.equal(response.body.error, undefined);
    },
    comment(code, id, author, body = 'An update', extra = {}) {
      const item = { id, author, body, createdAt: w.time(), editedAt: null, ...extra };
      (capy.comments[code] ??= []).push(item);
      capy.issues.find(i => i.code === code).updatedAt = w.time();
      return item;
    },
    say(text, extra = {}, thread = 'thread_harbor') {
      const item = { id: 'msg' + String(++message).padStart(23, '0'), source: 'user', text,
        createdAt: w.time(), ...extra };
      capy.threads[thread].messages.push(item);
      return item;
    },
  };
  return w;
}

function disableKiwiAndRemoveCrewKey(env) {
  const registry = JSON.parse(env.BRIDGE_IDENTITIES_JSON);
  registry.kiwi_crew.enabled = false;
  env.BRIDGE_IDENTITIES_JSON = JSON.stringify(registry);
  delete env.TUNDRA_CREW_KEY;
}

test('issue comments from every configured bridge actor stay quiet, including disabled and unprovisioned identities', async t => {
  const w = await watching(t);
  w.capy.issues = [issue(1, { assignees: [user(TUNDRA)] })];
  await w.subscribe(ISSUE); await w.run();
  disableKiwiAndRemoveCrewKey(w.env);
  for (const [n, actor] of [TUNDRA, CREW, KIWI].entries()) w.comment('HBR-1', 'bridge_' + n, user(actor), '<@' + TUNDRA + '> bridge note');
  await w.run();
  assert.equal(w.wakes(ISSUE).length, 0);
  const remembered = JSON.parse((await w.env.DB.prepare("SELECT comments FROM issues WHERE identity_id='legacy' AND code='HBR-1'").first()).comments);
  assert.deepEqual(Object.keys(remembered).sort(), ['bridge_0', 'bridge_1', 'bridge_2']);
  w.comment('HBR-1', 'human', user(HUMAN), '[Tundra · assistant]\nA human quoted this label.');
  w.comment('HBR-1', 'native', { kind: 'thread', id: 'captain_one' }, 'The Capy captain finished.');
  w.comment('HBR-1', 'unknown', undefined, '[Tundra Crew · assistant]\nThe author is unavailable.', { authorName: 'Tundra Crew' });
  await w.run(); await w.run();
  assert.deepEqual(w.wakes(ISSUE).flatMap(wake => wake.data.changes.map(c => c.sourceId)).sort(), ['human', 'native', 'unknown']);
});

test('a bridge-authored tag does not become an issue-membership fallback wake, but a human tag still does', async t => {
  const w = await watching(t), tag = '<@' + TUNDRA + '>';
  await w.subscribe(ISSUE); await w.run();
  w.capy.issues = [issue(1, { mentions: [TUNDRA] }), issue(2, { mentions: [TUNDRA] })];
  w.comment('HBR-1', 'bridge_tag', user(CREW), tag + ' forwarding a bridge note');
  w.comment('HBR-2', 'human_tag', user(HUMAN), '[Tundra · assistant]\n' + tag + ' please review');
  await w.run();
  assert.deepEqual(w.wakes(ISSUE).flatMap(wake => wake.data.changes.map(c => [wake.data.issueCode, c.sourceId])), [['HBR-2', 'human_tag']]);
  w.comment('HBR-1', 'human_followup', user(HUMAN), tag + ' a new request');
  await w.run();
  assert.deepEqual(w.wakes(ISSUE).flatMap(wake => wake.data.changes.map(c => c.sourceId)).sort(), ['human_followup', 'human_tag']);
});

test('issue assignments suppress known bridge authors without suppressing human or native Capy assignments', async t => {
  const w = await watching(t);
  await w.subscribe(ISSUE); await w.run();
  w.capy.issues = Array.from({ length: 6 }, (_, n) => issue(n + 1, { assignees: [user(TUNDRA)] }));
  const assigned = (n, actor, added = TUNDRA, extra = {}) => ({ id: 'assignment_' + n, kind: 'assignee_changed', actor,
    added: [user(added)], removed: [], createdAt: w.time(), ...extra });
  w.capy.timeline['HBR-1'] = [assigned(1, user(CREW))];
  w.capy.timeline['HBR-2'] = [assigned(2, user(HUMAN))];
  w.capy.timeline['HBR-3'] = [assigned(3, { kind: 'thread', id: 'captain_one' })];
  w.capy.timeline['HBR-4'] = [{ id: 'created_4', kind: 'created', actor: user(KIWI), createdAt: w.time() }];
  w.capy.timeline['HBR-5'] = [{ id: 'created_5', kind: 'created', actor: user(HUMAN), createdAt: w.time() }];
  w.capy.timeline['HBR-6'] = [assigned(6, user(HUMAN)), assigned('other', user(CREW), KIWI,
    { createdAt: new Date(Date.parse(w.time()) + 1).toISOString() })];
  await w.run();
  const changes = w.wakes(ISSUE).flatMap(wake => wake.data.changes.map(c => [wake.data.issueCode, c.name, c.sourceId]));
  assert.deepEqual(changes.sort(), [
    ['HBR-2', 'capy.issue.assigned', 'assignment_2'], ['HBR-3', 'capy.issue.assigned', 'assignment_3'],
    ['HBR-5', 'capy.issue.assigned', 'issue_5'], ['HBR-6', 'capy.issue.assigned', 'assignment_6'],
  ]);
});

test('recognizing other bridge authors never makes their assignments belong to the current identity', async t => {
  const w = await watching(t);
  w.capy.issues = [issue(1, { assignees: [user(CREW)], mentions: [TUNDRA] })];
  w.capy.comments['HBR-1'] = [{ id: 'old_tag', author: user(HUMAN), body: '<@' + TUNDRA + '> old request', createdAt: '2026-01-01T00:00:00Z' }];
  await w.subscribe(ISSUE); await w.run();
  w.comment('HBR-1', 'plain_for_crew', user(HUMAN), 'For the assignee, without a tag');
  await w.run();
  assert.equal(w.wakes(ISSUE).length, 0);
  assert.equal((await w.env.DB.prepare("SELECT assigned FROM issues WHERE identity_id='legacy' AND code='HBR-1'").first()).assigned, 0);
});

test('thread mentions require trustworthy bridge-user provenance for suppression and preserve ambiguous or native replies', async t => {
  const w = await watching(t), tag = '<@' + TUNDRA + '>';
  w.capy.threads.thread_harbor = { projectId: HARBOR, messages: [] };
  await w.subscribe(THREAD);
  assert.equal((await w.conn.tool('bridge_thread_watch_add', { thread_id: 'thread_harbor' })).isError, undefined);
  await w.run();
  disableKiwiAndRemoveCrewKey(w.env);
  const suppressed = [
    w.say(tag, { author: user(TUNDRA) }), w.say(tag, { author: user(CREW) }), w.say(tag, { author: user(KIWI) }),
    w.say(tag, { authorId: CREW }), w.say(tag, { userId: TUNDRA }), w.say(tag, { authorId: CREW, userId: CREW }),
  ];
  const visible = [
    w.say('[Tundra · assistant]\n' + tag, { author: user(HUMAN) }),
    w.say('[Tundra · assistant]\n' + tag, { authorName: 'Tundra', clientKey: TUNDRA, sender: { id: TUNDRA } }),
    w.say(tag, { source: 'assistant' }),
    w.say(tag, { source: 'assistant', userId: TUNDRA }),
    w.say(tag, { author: { kind: 'thread', id: TUNDRA } }),
    w.say(tag, { author: user(HUMAN), authorId: CREW }),
    w.say(tag, { authorId: CREW, userId: HUMAN }),
    w.say(tag, { author: { id: CREW } }),
    w.say(tag, { author: user('user_external_bot'), authorName: 'Tundra Crew' }),
  ];
  await w.run();
  assert.deepEqual(w.wakes(THREAD).flatMap(wake => wake.data.mentions.map(m => m.messageId)).sort(), visible.map(m => m.id).sort());
  w.say(tag + ' revised bridge note', { author: user(CREW), editOf: suppressed[1].id });
  await w.run(); await w.run();
  assert.equal(w.wakes(THREAD).length, 1);
  assert.ok(!JSON.stringify(w.wakes(THREAD)).includes('Tundra · assistant'), 'callbacks contain references, not untrusted message text');
});

test('implicit legacy configuration still suppresses its own author and keeps a native assistant response', async t => {
  const w = await watching(t, 'legacy', true), tag = '<@' + TUNDRA + '>';
  w.capy.threads.thread_harbor = { projectId: HARBOR, messages: [] };
  await w.subscribe(THREAD);
  await w.conn.tool('bridge_thread_watch_add', { thread_id: 'thread_harbor' });
  await w.run();
  w.say(tag, { author: user(TUNDRA) });
  const native = w.say('[Tundra · assistant]\n' + tag, { source: 'assistant' });
  await w.run();
  assert.deepEqual(w.wakes(THREAD).flatMap(wake => wake.data.mentions.map(m => m.messageId)), [native.id]);
});

test('Kiwi retains its project scope while bridge-authored echoes are suppressed', async t => {
  const w = await watching(t, 'kiwi_crew');
  w.capy.issues = [issue(1, { assignees: [user(KIWI)] }), issue(2, { assignees: [user(KIWI)], projectId: HOME })];
  await w.subscribe(ISSUE); await w.run();
  w.comment('HBR-1', 'bridge_cross_identity', user(TUNDRA));
  w.comment('HBR-1', 'harbor_feedback', user(HUMAN));
  w.comment('HBR-2', 'home_feedback', user(HUMAN));
  await w.run();
  assert.deepEqual(w.wakes(ISSUE).flatMap(wake => wake.data.changes.map(c => c.sourceId)), ['harbor_feedback']);
  assert.equal(w.capy.calls.some(path => path.startsWith('/issues/HBR-2/')), false);
});

async function owned(t, kind = 'thread') {
  const env = identityEnvironment(), f = fakeIdentityCapy(t), conn = await connection(env, 'tundra_crew');
  const worker = await conn.worker('Lead');
  const items = [];
  if (kind === 'thread') f.threads.set('thread_harbor', { projectId: HARBOR, messages: items });
  else f.comments.set('HBR-1', { id: 'issue_one', projectId: HARBOR, comments: items });
  const resource = { resource_kind: kind, resource_id: kind === 'thread' ? 'thread_harbor' : 'HBR-1' };
  assert.equal((await conn.tool('bridge_owner_claim', { ...resource, ...proof(worker) })).isError, undefined);
  const subscribe = async (who, suffix) => subscribeCrew(conn.resolved, conn.grant, { name: CREW_EVENT, arguments: proof(who),
    delivery: { mode: 'webhook', url: CALLBACK + '/echo/' + suffix, secret: SECRET } });
  await subscribe(worker, 'owner');
  const owner = await env.DB.prepare('SELECT updated_at FROM ownership_resources').first();
  const add = (body, extra = {}) => {
    const at = owner.updated_at + items.length + 1;
    const item = { id: kind === 'thread' ? position(at) : 'comment_' + items.length,
      ...(kind === 'thread' ? { source: 'user', text: body } : { body }), createdAt: new Date(at).toISOString(), ...extra };
    items.push(item); return item;
  };
  return { env, f, conn, worker, add, subscribe, wakes: () => f.callbacks.filter(c => c.body.name === CREW_EVENT) };
}

test('owned thread feedback suppresses cross-identity authors and never trusts an assistant display prefix', async t => {
  const w = await owned(t);
  for (const actor of [TUNDRA, CREW, KIWI]) w.add('Bridge update', { author: user(actor) });
  const registry = JSON.parse(w.env.BRIDGE_IDENTITIES_JSON);
  registry.kiwi_crew.enabled = false; w.env.BRIDGE_IDENTITIES_JSON = JSON.stringify(registry);
  const visible = [
    w.add('[Tundra Crew · assistant]\nA human response', { author: user(HUMAN) }),
    w.add('[Tundra Crew · assistant]\nUnknown author', { authorName: 'Tundra Crew' }),
    w.add('Native result', { source: 'assistant', userId: CREW }),
    w.add('Captain result', { author: { kind: 'thread', id: 'captain_one' } }),
    w.add('Conflicting identity fields', { author: user(HUMAN), authorId: CREW }),
  ];
  await tickWorkFeedback(w.conn.resolved);
  assert.equal(w.wakes().length, 1);
  const notification = w.wakes()[0].body.data.notification_id;
  const result = await w.conn.tool('bridge_feedback_get', { ...proof(w.worker), notification_id: notification });
  assert.deepEqual(result.structuredContent.changes.map(c => c.message_id).sort(), visible.map(m => m.id).sort());
  assert.ok(!JSON.stringify(w.wakes()).includes(w.worker.worker_token));
  assert.ok(!JSON.stringify(w.wakes()).includes('human response'));
  await tickWorkFeedback(w.conn.resolved);
  assert.equal(w.wakes().length, 1);
});

test('owned issue feedback keeps human, native thread, and authorless comments while filtering known bridge users', async t => {
  const w = await owned(t, 'issue');
  for (const actor of [TUNDRA, CREW, KIWI]) w.add('Bridge comment', { author: user(actor) });
  const visible = [
    w.add('[Tundra Crew · assistant]\nQuoted label', { author: user(HUMAN) }),
    w.add('Native comment', { author: { kind: 'thread', id: 'captain_one' } }),
    w.add('[Tundra Crew · assistant]\nUnknown comment'),
    w.add('Untyped ambiguous author', { author: { id: CREW } }),
  ];
  await tickWorkFeedback(w.conn.resolved);
  assert.equal(w.wakes().length, 1);
  const result = await w.conn.tool('bridge_feedback_get', { ...proof(w.worker), notification_id: w.wakes()[0].body.data.notification_id });
  assert.deepEqual(result.structuredContent.changes.map(c => c.message_id).sort(), visible.map(m => m.id).sort());
  await tickWorkFeedback(w.conn.resolved);
  assert.equal(w.wakes().length, 1);
});

test('explicit queued work and its result still wake their chosen workers when automatic bridge echoes are quiet', async t => {
  const w = await owned(t), requester = await w.conn.worker('Requester');
  await w.subscribe(requester, 'requester');
  w.add('[Tundra Crew · assistant]\nAutomatic echo', { author: user(CREW) });
  await tickWorkFeedback(w.conn.resolved);
  assert.equal(w.wakes().length, 0);
  const queued = await w.conn.tool('bridge_task_enqueue', { ...proof(requester), target_worker_id: w.worker.worker_id,
    request_id: 'intentional-bridge-request', prompt: '[Tundra Crew · assistant]\nExplicitly queued work.' });
  assert.equal(queued.isError, undefined);
  await tickCrew(w.conn.resolved);
  assert.equal(w.wakes().length, 1);
  assert.equal(w.wakes()[0].body.data.worker_id, w.worker.worker_id);
  assert.equal(w.wakes()[0].body.data.kind, 'task_available');
  const claimed = await w.conn.tool('bridge_task_claim', { ...proof(w.worker), job_id: queued.structuredContent.job_id });
  assert.equal(claimed.isError, undefined);
  assert.equal((await w.conn.tool('bridge_task_complete', { ...proof(w.worker), job_id: queued.structuredContent.job_id,
    lease_token: claimed.structuredContent.lease_token, result: 'Explicit request completed.' })).isError, undefined);
  await tickCrew(w.conn.resolved);
  assert.equal(w.wakes().length, 2);
  assert.equal(w.wakes()[1].body.data.worker_id, requester.worker_id);
  assert.equal(w.wakes()[1].body.data.kind, 'task_result');
  assert.ok(w.f.calls.every(call => call.method === 'GET'), 'queue delivery introduces no Capy writes');
});
