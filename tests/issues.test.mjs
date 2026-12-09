import test from 'node:test';
import assert from 'node:assert/strict';
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/server/validators/cf-worker';
import { environment } from './d1.mjs';
import { CALLBACK, fakeCapy, rpc, SECRET, tokens } from './helpers.mjs';
import { tick } from '../src/events.mjs';
import { definition } from '../src/issues.mjs';

const AGENT = 'user_agent', PERSON = 'user_person', TAG = '<@user_agent>';
const user = id => ({ kind: 'user', id, code: null });
const issue = (n, extra = {}) => ({ id: 'issue_' + n, code: 'TST-' + n, number: n, projectId: 'project_1', title: 'Issue ' + n, assignees: [], mentions: [],
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', closedAt: null, ...extra });
const mine = (n, extra = {}) => issue(n, { assignees: [user(AGENT)], ...extra });
const validPayload = new CfWorkerJsonSchemaValidator().getValidator(definition.payloadSchema);

// A bridge with one subscribed task and a stand-in Capy. Each run() is the next minute's scheduled run;
// whatever a test changes in Capy happens between two runs.
async function watching(t, respond) {
  const env = environment(), access = (await tokens(env)).body.access_token, { seen, capy } = fakeCapy(t, respond);
  const start = Date.now();
  let minute = 0;
  const world = { env, access, capy,
    run: () => tick(env, start + ++minute * 60_000),
    time: () => new Date(start + minute * 60_000 + 30_000).toISOString(),
    wakes: () => seen.filter(s => s.json.type !== 'verification').map(s => s.json),
    changes: () => world.wakes().flatMap(w => w.data.changes.map(c => [w.data.issueCode, c.name, c.sourceKind, c.sourceId, c.actor?.id ?? null])),
    touch(code) { capy.issues.find(i => i.code === code).updatedAt = world.time(); },
    comment(code, id, author, body, extra = {}) {
      (capy.comments[code] ??= []).push({ id, parentCommentId: null, replyToCommentId: null, author: user(author), body, createdAt: world.time(), editedAt: null, ...extra });
      world.touch(code);
    },
    assign(code, id, by) {
      (capy.timeline[code] ??= []).push({ id, kind: 'assignee_changed', actor: user(by), issueCode: null, added: [user(AGENT)], removed: [], createdAt: world.time() });
    },
    subscribe: () => rpc(env, access, 'events/subscribe', { name: 'capy.issue.activity', arguments: { target: 'kiwi', scope: ['capy:accessible-projects'] }, delivery: { mode: 'webhook', url: CALLBACK, secret: SECRET } }),
    status: async () => (await rpc(env, access, 'tools/call', { name: 'bridge_status', arguments: {} })).body.result.structuredContent,
  };
  return world;
}

test('reads nothing from Capy without a subscribed task, and nothing without a key', async t => {
  const w = await watching(t);
  w.capy.issues = [mine(1)];
  await w.run(); await w.run();
  assert.equal(w.capy.calls.length, 0);
  await w.subscribe();
  w.env.CAPY_API_KEY = '';
  await w.run();
  assert.equal(w.capy.calls.length, 0);
  w.env.CAPY_API_KEY = 'capy_test';
  await w.run();
  assert.ok(w.capy.calls.length > 0);
});

test('what exists at the first scan wakes nobody, and a quiet minute costs two list calls', async t => {
  const w = await watching(t);
  w.capy.issues = [mine(1), issue(2, { mentions: [AGENT] }), issue(3)];
  w.capy.comments['TST-1'] = [{ id: 'icm_old', author: user(PERSON), body: TAG + ' an old request', createdAt: '2026-02-01T00:00:00.000Z', editedAt: null }];
  await w.subscribe();
  await w.run();
  assert.deepEqual(w.capy.calls.sort(), ['/issues/TST-1/comments', '/issues/TST-2/comments', '/issues?assignee=user_agent&status=all&limit=50', '/issues?mentioned=user_agent&status=all&limit=50']);
  w.capy.calls.length = 0;
  await w.run(); await w.run();
  assert.equal(w.capy.calls.length, 4);
  assert.equal(w.wakes().length, 0);
  assert.deepEqual([(await w.status()).issues_watched, (await w.status()).issues_waiting, (await w.status()).last_scan.result], [2, 0, 'ok']);
});

test('a tag in a new comment wakes the task once, naming the issue, the comment and who wrote it', async t => {
  const w = await watching(t);
  w.capy.issues = [mine(1)];
  await w.subscribe();
  await w.run();
  w.comment('TST-1', 'icm_1', PERSON, TAG + ' please reply with the word received');
  const written = w.capy.comments['TST-1'][0].createdAt;
  for (let n = 0; n < 4; n++) await w.run();
  const [wake, ...more] = w.wakes();
  assert.equal(more.length, 0);
  assert.equal(validPayload(wake.data).valid, true);
  assert.match(wake.eventId, /^evt_[0-9a-f]{64}$/);
  assert.deepEqual([wake.name, wake.data.target, wake.data.projectId, wake.data.issueId, wake.data.issueCode], ['capy.issue.activity', 'kiwi', 'project_1', 'issue_1', 'TST-1']);
  const [change] = wake.data.changes;
  assert.deepEqual([change.name, change.sourceKind, change.sourceId, change.actor, change.occurredAt, change.timestampBasis, change.evidence],
    ['capy.issue.mentioned', 'comment', 'icm_1', { kind: 'user', id: PERSON }, written, 'source', 'comment_tags_agent']);
  assert.equal(JSON.stringify(wake).includes('please reply'), false, 'the comment text is not sent, only where to find it');
});

test('a listing project change is stored quietly and used in the next wake', async t => {
  const w = await watching(t);
  w.capy.issues = [mine(1)];
  await w.subscribe();
  await w.run();

  w.capy.issues[0].projectId = 'project_2';
  await w.run();
  assert.equal(w.env.DB.raw.prepare('SELECT project FROM issues WHERE id = ?').get('issue_1').project, 'project_2');
  assert.equal(w.wakes().length, 0);

  w.comment('TST-1', 'icm_1', PERSON, 'comment in the new project');
  await w.run();
  assert.deepEqual(w.wakes().map(wake => wake.data.projectId), ['project_2']);
});

test('a comment by someone else on an involved issue wakes; the agent\'s own comment does not', async t => {
  const w = await watching(t);
  w.capy.issues = [mine(1)];
  await w.subscribe();
  await w.run();
  w.comment('TST-1', 'icm_own', AGENT, 'my own note ' + TAG);
  await w.run();
  assert.equal(w.wakes().length, 0);
  w.comment('TST-1', 'icm_2', PERSON, 'a plain comment');
  w.comment('TST-1', 'icm_3', PERSON, 'and another');
  await w.run();
  assert.deepEqual(w.changes(), [['TST-1', 'capy.issue.comment.created', 'comment', 'icm_2', PERSON], ['TST-1', 'capy.issue.comment.created', 'comment', 'icm_3', PERSON]]);
  assert.equal(w.wakes().length, 1, 'changes on one issue in one scan are one wake');
});

test('on an issue the agent is tagged in but not assigned to, only a comment that tags it wakes', async t => {
  const w = await watching(t);
  w.capy.issues = [mine(1), issue(2, { mentions: [AGENT] })];
  w.capy.comments['TST-2'] = [
    { id: 'icm_old_tag', author: user(PERSON), body: TAG + ' an old request', createdAt: '2026-02-01T00:00:00.000Z', editedAt: null },
    { id: 'icm_old_plain', author: user(PERSON), body: 'old talk', createdAt: '2026-02-02T00:00:00.000Z', editedAt: null }];
  await w.subscribe();
  await w.run();
  w.comment('TST-2', 'icm_later', PERSON, 'later talk between other people');
  w.comment('TST-2', 'icm_agent', AGENT, 'my own note');
  await w.run(); await w.run();
  Object.assign(w.capy.comments['TST-2'][1], { body: 'old talk, reworded', editedAt: w.time() });
  w.touch('TST-2');
  await w.run(); await w.run();
  assert.deepEqual(w.changes(), [], 'comments that do not tag the agent wake nobody, however many follow the old tag');
  w.comment('TST-2', 'icm_fresh', PERSON, 'one for you ' + TAG);
  w.comment('TST-2', 'icm_after', PERSON, 'and a remark that is not');
  await w.run(); await w.run();
  assert.deepEqual(w.changes(), [['TST-2', 'capy.issue.mentioned', 'comment', 'icm_fresh', PERSON]]);
  assert.equal(validPayload(w.wakes()[0].data).valid, true);
  w.comment('TST-1', 'icm_assigned', PERSON, 'a plain comment on an assigned issue');
  await w.run();
  assert.deepEqual(w.changes().slice(1), [['TST-1', 'capy.issue.comment.created', 'comment', 'icm_assigned', PERSON]], 'an assigned issue still wakes on any comment');
  Object.assign(w.capy.comments['TST-2'].find(c => c.id === 'icm_fresh'), { body: 'one for you, changed ' + TAG, editedAt: w.time() });
  w.touch('TST-2');
  await w.run(); await w.run();
  assert.deepEqual(w.changes().slice(2), [['TST-2', 'capy.issue.comment.updated', 'comment', 'icm_fresh', PERSON]], 'a changed comment that tags the agent is news');
  assert.equal(w.wakes().at(-1).data.changes[0].evidence, 'comment_tags_agent');
});

test('comments made while the agent was only tagged stay quiet when it is assigned, and plain comments wake from then on', async t => {
  const w = await watching(t);
  w.capy.issues = [issue(2, { mentions: [AGENT] })];
  await w.subscribe();
  await w.run();
  w.comment('TST-2', 'icm_before', PERSON, 'said before the assignment');
  await w.run(); await w.run();
  w.capy.issues[0].assignees = [user(AGENT)];
  w.assign('TST-2', 'itl_1', PERSON);
  w.touch('TST-2');
  await w.run(); await w.run();
  assert.deepEqual(w.changes(), [['TST-2', 'capy.issue.assigned', 'timeline', 'itl_1', PERSON]]);
  w.comment('TST-2', 'icm_now', PERSON, 'said after the assignment');
  await w.run(); await w.run();
  assert.deepEqual(w.changes().slice(1), [['TST-2', 'capy.issue.comment.created', 'comment', 'icm_now', PERSON]]);
  w.capy.issues[0].assignees = [];
  w.touch('TST-2');
  await w.run();
  w.comment('TST-2', 'icm_unassigned', PERSON, 'said after the agent was taken off');
  await w.run(); await w.run();
  assert.equal(w.changes().length, 2, 'taken off the issue but still tagged in it, plain comments stop waking');
});

test('an edited comment wakes as an update', async t => {
  const w = await watching(t);
  w.capy.issues = [mine(1)];
  w.capy.comments['TST-1'] = [{ id: 'icm_1', author: user(PERSON), body: 'first wording', createdAt: '2026-02-01T00:00:00.000Z', editedAt: null }];
  await w.subscribe();
  await w.run();
  Object.assign(w.capy.comments['TST-1'][0], { body: 'second wording', editedAt: w.time() });
  w.touch('TST-1');
  await w.run(); await w.run();
  assert.deepEqual(w.changes(), [['TST-1', 'capy.issue.comment.updated', 'comment', 'icm_1', PERSON]]);
  assert.equal(w.wakes()[0].data.changes[0].occurredAt, w.capy.comments['TST-1'][0].editedAt);
});

test('being assigned wakes with who assigned it; an assignment the agent made itself does not', async t => {
  const w = await watching(t);
  w.capy.issues = [mine(1)];
  await w.subscribe();
  await w.run();
  w.capy.issues.push(mine(2, { updatedAt: w.time() }), mine(3, { updatedAt: w.time() }), mine(4, { updatedAt: w.time() }), mine(5, { updatedAt: w.time() }));
  w.assign('TST-2', 'itl_2', PERSON);
  w.assign('TST-3', 'itl_3', AGENT);
  w.capy.timeline['TST-4'] = [{ id: 'itl_4', kind: 'created', actor: user(PERSON), issueCode: null, createdAt: w.time() }];
  w.capy.timeline['TST-5'] = [{ id: 'itl_5', kind: 'created', actor: user(AGENT), issueCode: null, createdAt: w.time() }];
  await w.run(); await w.run();
  assert.deepEqual(w.changes().sort(), [
    ['TST-2', 'capy.issue.assigned', 'timeline', 'itl_2', PERSON],
    ['TST-4', 'capy.issue.assigned', 'issue_membership', 'issue_4', null],
  ]);
  for (const wake of w.wakes()) assert.equal(validPayload(wake.data).valid, true);
  assert.equal(w.wakes().find(x => x.data.issueCode === 'TST-4').data.changes[0].timestampBasis, 'observed');
});

test('being tagged on an issue not seen before wakes with the tagging comment, or without one for a tag in the description', async t => {
  const w = await watching(t);
  w.capy.issues = [mine(1)];
  await w.subscribe();
  await w.run();
  w.capy.issues.push(issue(2, { mentions: [AGENT] }), issue(3, { mentions: [AGENT] }), issue(4, { mentions: [AGENT] }));
  w.comment('TST-2', 'icm_a', PERSON, 'earlier, no tag');
  w.comment('TST-2', 'icm_b', PERSON, 'can you take this ' + TAG);
  w.comment('TST-4', 'icm_self', AGENT, 'note to self ' + TAG);
  await w.run(); await w.run();
  assert.deepEqual(w.changes().sort(), [
    ['TST-2', 'capy.issue.mentioned', 'comment', 'icm_b', PERSON],
    ['TST-3', 'capy.issue.mentioned', 'issue_membership', 'issue_3', null],
  ]);
});

test('a changed issue is read first, and open issues are read again within ten minutes even if their listing did not change', async t => {
  const w = await watching(t);
  w.capy.issues = Array.from({ length: 20 }, (_, n) => mine(n + 1));
  await w.subscribe();
  for (let n = 0; n < 3; n++) await w.run();
  assert.equal((await w.status()).issues_waiting, 0, 'twenty issues are baselined eight at a time');
  w.capy.calls.length = 0;
  w.comment('TST-20', 'icm_1', PERSON, 'noticed at once');
  await w.run();
  assert.deepEqual(w.capy.calls.filter(c => c.endsWith('/comments')), ['/issues/TST-20/comments']);
  assert.equal(w.wakes().length, 1);
  w.capy.comments['TST-7'] = [{ id: 'icm_quiet', author: user(PERSON), body: 'the listing did not change', createdAt: w.time(), editedAt: null }];
  let most = 0;
  for (let n = 0; n < 12; n++) { w.capy.calls.length = 0; await w.run(); most = Math.max(most, w.capy.calls.length); }
  assert.deepEqual(w.changes().at(-1), ['TST-7', 'capy.issue.comment.created', 'comment', 'icm_quiet', PERSON]);
  assert.ok(most <= 10, 'never more than two list calls and eight reads in a run');
});

test('a closed issue is read only when its listing changes', async t => {
  const w = await watching(t);
  w.capy.issues = [mine(1, { closedAt: '2026-03-01T00:00:00.000Z' })];
  await w.subscribe();
  await w.run();
  w.capy.calls.length = 0;
  for (let n = 0; n < 15; n++) await w.run();
  assert.equal(w.capy.calls.filter(c => c.endsWith('/comments')).length, 0);
  w.comment('TST-1', 'icm_1', PERSON, TAG + ' reopening this');
  await w.run();
  assert.equal(w.wakes().length, 1);
});

test('rate limiting and a refused key pause the scans, show in bridge_status, and lose nothing', async t => {
  const w = await watching(t);
  w.capy.issues = [mine(1)];
  await w.subscribe();
  await w.run();
  w.comment('TST-1', 'icm_1', PERSON, 'while Capy is unavailable');
  w.capy.calls.length = 0;
  w.capy.fail = () => new Response(null, { status: 429, headers: { 'Retry-After': '150' } });
  await w.run(); await w.run(); await w.run();
  assert.equal(w.capy.calls.length, 1, 'asked once, then waited as told');
  assert.equal((await w.status()).last_scan.result, 'capy_rate_limited');
  w.capy.fail = () => new Response(null, { status: 401 });
  await w.run();
  assert.equal((await w.status()).last_scan.result, 'capy_unauthorized');
  w.capy.calls.length = 0;
  for (let n = 0; n < 9; n++) await w.run();
  assert.equal(w.capy.calls.length, 0, 'a refused key is not retried every minute');
  w.capy.fail = null;
  await w.run(); await w.run();
  assert.deepEqual(w.changes(), [['TST-1', 'capy.issue.comment.created', 'comment', 'icm_1', PERSON]]);
  assert.equal((await w.status()).last_scan.result, 'ok');
});

test('an issue that cannot be read or has gone does not hold up the others', async t => {
  const w = await watching(t);
  w.capy.issues = [mine(1), mine(2), mine(3)];
  await w.subscribe();
  await w.run();
  w.capy.fail = url => url.pathname.endsWith('/TST-1/comments') ? new Response(null, { status: 403 }) : url.pathname.endsWith('/TST-2/comments') ? new Response(null, { status: 404 }) : null;
  for (const code of ['TST-1', 'TST-2']) w.touch(code);
  w.comment('TST-3', 'icm_1', PERSON, 'still delivered');
  await w.run();
  assert.deepEqual(w.changes(), [['TST-3', 'capy.issue.comment.created', 'comment', 'icm_1', PERSON]]);
  assert.equal((await w.status()).last_scan.result, 'ok');
});

test('a slow Capy cannot keep a scan running: the forty-second allowance covers the listing too', async t => {
  const w = await watching(t);
  w.capy.issues = Array.from({ length: 300 }, (_, n) => mine(n + 1));
  await w.subscribe();
  const clock = Date.now;
  let slow = 0;
  t.mock.method(Date, 'now', () => clock() + slow);
  w.capy.fail = () => { slow += 15_000; return null; };
  await w.run();
  assert.equal(w.capy.calls.length, 3, 'calls start at 0, 15 and 30 seconds; none after 40');
  assert.equal((await w.status()).last_scan.result, 'scan_out_of_time');
  assert.equal(w.env.DB.raw.prepare("SELECT value FROM state WHERE key = 'scan_lease'").get().value, '0');
});

test('a scan whose lease was taken by a newer one writes nothing and leaves the newer lease alone', async t => {
  const w = await watching(t);
  w.capy.issues = [mine(1)];
  await w.subscribe();
  await w.run();
  const before = (await w.status()).last_scan.at, lease = () => w.env.DB.raw.prepare("SELECT value FROM state WHERE key = 'scan_lease'").get().value;
  w.comment('TST-1', 'icm_1', PERSON, TAG);
  // While this scan reads the issue, its lease passes to another scan, as if it had overrun.
  w.capy.fail = url => { if (url.pathname.endsWith('/comments')) w.env.DB.raw.prepare("UPDATE state SET value = '9999999999999' WHERE key = 'scan_lease'").run(); return null; };
  await w.run();
  assert.deepEqual([w.wakes().length, lease(), (await w.status()).issues_waiting, (await w.status()).last_scan.at], [0, '9999999999999', 1, before]);
  w.capy.fail = null;
  w.env.DB.raw.prepare("UPDATE state SET value = '0' WHERE key = 'scan_lease'").run();
  await w.run();
  assert.deepEqual(w.changes(), [['TST-1', 'capy.issue.mentioned', 'comment', 'icm_1', PERSON]]);
});

test('overlapping scheduled runs scan once and wake once', async t => {
  const w = await watching(t);
  w.capy.issues = [mine(1)];
  await w.subscribe();
  await w.run();
  w.comment('TST-1', 'icm_1', PERSON, TAG);
  w.capy.calls.length = 0;
  const now = Date.now() + 2 * 60_000;
  await Promise.all([tick(w.env, now), tick(w.env, now), tick(w.env, now + 1), tick(w.env, now + 2)]);
  assert.equal(w.capy.calls.length, 3);
  assert.equal(w.wakes().length, 1);
});

test('activity while no task was subscribed wakes the task once when it subscribes again', async t => {
  const w = await watching(t);
  w.capy.issues = [mine(1)];
  await w.subscribe();
  await w.run();
  await w.env.DB.prepare('DELETE FROM subscriptions').run();
  w.comment('TST-1', 'icm_1', PERSON, TAG + ' while nobody was listening');
  w.capy.calls.length = 0;
  for (let n = 0; n < 5; n++) await w.run();
  assert.deepEqual([w.capy.calls.length, w.wakes().length], [0, 0]);
  await w.subscribe();
  await w.run(); await w.run();
  assert.deepEqual(w.changes(), [['TST-1', 'capy.issue.mentioned', 'comment', 'icm_1', PERSON]]);
});

test('an issue the agent is no longer on is forgotten, and coming back to it counts as new', async t => {
  const w = await watching(t);
  w.capy.issues = [mine(1)];
  await w.subscribe();
  await w.run();
  w.capy.issues[0].assignees = [];
  w.touch('TST-1');
  await w.run();
  assert.deepEqual([(await w.status()).issues_watched, w.wakes().length], [0, 0]);
  w.capy.issues[0].assignees = [user(AGENT)];
  w.assign('TST-1', 'itl_1', PERSON);
  w.touch('TST-1');
  await w.run();
  assert.deepEqual(w.changes(), [['TST-1', 'capy.issue.assigned', 'timeline', 'itl_1', PERSON]]);
});

test('a listing longer than the bridge will page through stops the scan with a named reason', async t => {
  const w = await watching(t);
  w.capy.issues = Array.from({ length: 501 }, (_, n) => mine(n + 1));
  await w.subscribe();
  await w.run();
  assert.equal((await w.status()).last_scan.result, 'capy_listing_too_long');
  assert.equal((await w.status()).issues_watched, 0);
});
