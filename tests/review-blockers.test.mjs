import test from 'node:test';
import assert from 'node:assert/strict';
import { environment } from './d1.mjs';
import { connection, fakeIdentityCapy, identityEnvironment, HARBOR, HOME } from './identity-fixtures.mjs';
import { seal } from '../src/crypto.mjs';
import { deliver, queue } from '../src/deliveries.mjs';
import { deliverWorkFeedback } from '../src/work-feedback.mjs';

const issue = (code, projectId, title, extra = {}) => ({ id: 'issue_' + code.toLowerCase().replace('-', '_'), code, number: 1, projectId, title,
  state: { id: 'state_open', name: 'Open', type: 'started' }, parentId: null, assignees: [], labels: [],
  subIssueCount: 0, closedSubIssueCount: 0, openBlockerCount: 0, closedAt: null, ...extra });

function mixedIssue(f) {
  f.comments.set('HBR-1', { id: 'issue_seq_1', projectId: HARBOR, comments: [] });
  f.comments.set('HBR-2', { id: 'issue_seq_2', projectId: HARBOR, comments: [] });
  f.comments.set('BASE-9', { id: 'issue_home_9', projectId: HOME, comments: [] });
  f.comments.set('BASE-10', { id: 'issue_home_10', projectId: HOME, comments: [] });
  f.threads.set('thread_home_private', { projectId: HOME, messages: [] });
  f.threads.set('thread_harbor_linked', { projectId: HARBOR, messages: [] });
  const detail = { ...issue('HBR-1', HARBOR, 'Permitted issue'), description: 'Permitted description', parentId: 'issue_home_9',
    parent: issue('BASE-9', HOME, 'Private Home parent'),
    subIssues: [issue('HBR-2', HARBOR, 'Permitted child', { closedAt: '2026-12-01T00:00:00Z' }), issue('BASE-10', HOME, 'Private Home child')],
    subIssueCount: 2, closedSubIssueCount: 1, openBlockerCount: 4,
    threads: [{ id: 'thread_home_private', code: 'BASE-77' }, { id: 'thread_harbor_linked', code: 'HBR-70' }, { id: 'thread_unknown', code: 'X-70' }], pullRequests: [{ repoFullName: 'private/home-repo', number: 4, state: 'open' }], files: [] };
  const relations = { total: 3, items: [
    { relation: 'blocks', issue: issue('HBR-3', HARBOR, 'Permitted relation') },
    { relation: 'blocked_by', issue: issue('BASE-11', HOME, 'Private Home relation') },
    { relation: 'related', issue: { id: 'issue_unknown', code: 'X-1', title: 'Unverifiable relation' } }] };
  f.detail = detail;
  f.intercept(call => call.path.endsWith('/issues/HBR-1/relations') ? Response.json(relations)
    : call.path.endsWith('/issues/HBR-1/timeline') ? Response.json(timeline)
    : call.path.endsWith('/issues/HBR-1') ? Response.json(detail) : null);
}
const event = (id, kind, extra = {}) => ({ id, kind, actor: { kind: 'user', id: 'user_a', code: null }, issueCode: null, createdAt: '2026-12-01T00:00:00Z', ...extra });
const timeline = { items: [
  event('e1', 'title_changed', { from: 'Old own title', to: 'Permitted issue' }),
  event('e2', 'linked', { issue: 'BASE-9', relation: 'blocked_by' }),
  event('e3', 'linked', { issue: 'HBR-2', relation: 'blocks' }),
  event('e4', 'linked', { thread: { id: 'thread_home_private', code: 'BASE-77' } }),
  event('e5', 'linked', { thread: { id: 'thread_harbor_linked', code: 'HBR-70' } }),
  event('e6', 'linked', { pullRequest: 'private/home-repo#4' }),
  event('e7', 'parent_set', { from: 'HBR-2', to: 'BASE-9' }),
  event('e8', 'title_changed', { issueCode: 'BASE-10', from: 'Private Home child', to: 'Private Home child renamed' }),
  event('e9', 'state_changed', { issueCode: 'HBR-2', from: 'Open', to: 'Done' }),
  event('e10', 'future_kind', { from: 'BASE-9', to: 'Private Home value' })] };

test('a restricted profile gets no nested issue, thread or pull request from outside its projects', async t => {
  const env = identityEnvironment(false), f = fakeIdentityCapy(t), kiwi = await connection(env, 'kiwi_crew');
  mixedIssue(f);
  const got = await kiwi.tool('capy_issue_get', { code: 'HBR-1' });
  assert.equal(got.isError, undefined);
  const data = got.structuredContent;
  assert.equal(data.title, 'Permitted issue');
  assert.equal(data.description, 'Permitted description');
  assert.equal(data.parent, null);
  assert.equal(data.parentId, null);
  assert.deepEqual(data.subIssues.map(x => x.code), ['HBR-2']);
  assert.equal(data.subIssueCount, 1);
  assert.equal(data.closedSubIssueCount, 1);
  assert.ok(!('openBlockerCount' in data));
  assert.ok(!('openBlockerCount' in data.subIssues[0]) && !('subIssueCount' in data.subIssues[0]));
  assert.deepEqual(data.threads, [{ id: 'thread_harbor_linked', code: 'HBR-70' }]);
  assert.deepEqual(data.pullRequests, []);
  assert.deepEqual([...data.bridge_withheld].sort(), ['closedSubIssueCount', 'openBlockerCount', 'parent', 'pullRequests', 'subIssueCount', 'subIssues', 'threads']);
  assert.ok(f.calls.every(call => call.auth === 'Bearer test_kiwi_crew'));
  for (const hidden of ['Private Home', 'HOME-', 'issue_home', 'thread_home_private', 'private/home-repo', HOME]) {
    assert.ok(!JSON.stringify(got).includes(hidden), hidden);
  }
  assert.equal(f.calls.at(-1).auth, 'Bearer test_kiwi_crew');
});

test('a restricted profile sees only permitted relations and no upstream total', async t => {
  const env = identityEnvironment(false), f = fakeIdentityCapy(t), kiwi = await connection(env, 'kiwi_crew');
  mixedIssue(f);
  const got = await kiwi.tool('capy_issue_relations', { code: 'HBR-1' });
  assert.equal(got.isError, undefined);
  assert.deepEqual(got.structuredContent.items.map(x => x.issue.code), ['HBR-3']);
  assert.ok(!('total' in got.structuredContent));
  assert.ok(!('openBlockerCount' in got.structuredContent.items[0].issue));
  for (const hidden of ['Private Home', 'BASE-11', 'Unverifiable relation', HOME]) assert.ok(!JSON.stringify(got).includes(hidden), hidden);
  f.intercept(call => call.path.endsWith('/relations') ? Response.json({ total: 1 }) : null);
  assert.equal((await kiwi.tool('capy_issue_relations', { code: 'HBR-1' })).structuredContent.error.code, 'unverifiable_project_response');
});

test('a successful restricted write is shaped the same way, and an unverifiable answer says the write may have happened', async t => {
  const env = identityEnvironment(false), f = fakeIdentityCapy(t), kiwi = await connection(env, 'kiwi_crew');
  mixedIssue(f);
  const updated = await kiwi.tool('capy_issue_update', { code: 'HBR-1', title: 'Permitted issue' });
  assert.equal(updated.isError, undefined);
  assert.ok(f.calls.some(call => call.method === 'PATCH'));
  assert.equal(updated.structuredContent.parent, null);
  assert.deepEqual(updated.structuredContent.threads.map(x => x.id), ['thread_harbor_linked']);
  assert.ok(!JSON.stringify(updated).includes('Private Home'));
  f.intercept(call => call.method === 'PATCH' ? Response.json({ id: 'issue_seq_1', code: 'HBR-1', title: 'No project' }) : null);
  const unverifiable = await kiwi.tool('capy_issue_update', { code: 'HBR-1', title: 'Permitted issue' });
  assert.equal(unverifiable.structuredContent.error.code, 'project_not_permitted');
  assert.equal(unverifiable.structuredContent.error.writeMayHaveSucceeded, true);
});

test('an all-project profile still receives the full issue and relation responses', async t => {
  const env = identityEnvironment(false), f = fakeIdentityCapy(t), tundra = await connection(env, 'tundra_crew');
  mixedIssue(f);
  const got = (await tundra.tool('capy_issue_get', { code: 'HBR-1' })).structuredContent;
  assert.equal(got.parent.code, 'BASE-9');
  assert.equal(got.subIssues.length, 2);
  assert.equal(got.threads.length, 3);
  assert.equal(got.pullRequests.length, 1);
  assert.equal(got.openBlockerCount, 4);
  assert.ok(!('bridge_withheld' in got));
  assert.deepEqual((await tundra.tool('capy_issue_timeline', { code: 'HBR-1' })).structuredContent, timeline);
  const relations = (await tundra.tool('capy_issue_relations', { code: 'HBR-1' })).structuredContent;
  assert.equal(relations.items.length, 3);
  assert.equal(relations.total, 3);
});

test('a restricted timeline keeps the issue\'s own history and only verified references', async t => {
  const env = identityEnvironment(false), f = fakeIdentityCapy(t), kiwi = await connection(env, 'kiwi_crew');
  mixedIssue(f);
  const got = await kiwi.tool('capy_issue_timeline', { code: 'HBR-1' });
  assert.equal(got.isError, undefined);
  const by = Object.fromEntries(got.structuredContent.items.map(x => [x.id, x]));
  assert.deepEqual(Object.keys(by), ['e1', 'e2', 'e3', 'e4', 'e5', 'e6', 'e7', 'e9', 'e10']);
  assert.equal(got.structuredContent.bridge_withheld_events, 1);
  assert.deepEqual(by.e1, timeline.items[0]);
  assert.ok(!('issue' in by.e2));
  assert.deepEqual(by.e2.bridge_withheld, ['issue']);
  assert.equal(by.e3.issue, 'HBR-2');
  assert.deepEqual(by.e4.bridge_withheld, ['thread']);
  assert.equal(by.e5.thread.id, 'thread_harbor_linked');
  assert.deepEqual(by.e6.bridge_withheld, ['pullRequest']);
  assert.equal(by.e7.from, 'HBR-2');
  assert.deepEqual(by.e7.bridge_withheld, ['to']);
  assert.deepEqual(by.e9, timeline.items[8]);
  assert.deepEqual(by.e10.bridge_withheld, ['from', 'to']);
  for (const hidden of ['Private Home', 'HOME-', 'thread_home_private', 'private/home-repo']) assert.ok(!JSON.stringify(got).includes(hidden), hidden);
});

test('a restricted issue list withholds aggregate counts and unverified parents, and reference checks are bounded', async t => {
  const env = identityEnvironment(false), f = fakeIdentityCapy(t), kiwi = await connection(env, 'kiwi_crew');
  mixedIssue(f);
  const rows = [issue('HBR-1', HARBOR, 'One', { parentId: 'issue_home_9', subIssueCount: 3, openBlockerCount: 2 }),
    issue('HBR-2', HARBOR, 'Two', { parentId: 'HBR-1' }), issue('BASE-9', HOME, 'Private Home row')];
  for (let n = 0; n < 30; n++) rows.push(issue('HBR-' + (100 + n), HARBOR, 'Row', { parentId: 'issue_missing_' + n }));
  f.intercept(call => call.path.endsWith('/issues') ? Response.json({ items: rows, cursor: 'next' }) : null);
  const got = (await kiwi.tool('capy_issues_list', {})).structuredContent;
  assert.equal(got.cursor, 'next');
  assert.equal(got.items.length, 32);
  assert.deepEqual(got.items.slice(0, 2).map(x => x.parentId), [null, 'HBR-1']);
  assert.ok(got.items.every(x => !('subIssueCount' in x) && !('closedSubIssueCount' in x) && !('openBlockerCount' in x)));
  assert.ok(got.items.slice(2).every(x => x.parentId === null));
  assert.deepEqual([...got.bridge_withheld].sort(), ['closedSubIssueCount', 'openBlockerCount', 'parentId', 'subIssueCount']);
  assert.ok(!JSON.stringify(got).includes('Private Home'));
  assert.equal(f.calls.filter(call => /\/issues\/[^/]+$/.test(call.path)).length, 20);
});

test('a grant revoked while nested references are being verified receives no shaped answer', async t => {
  const env = identityEnvironment(false), f = fakeIdentityCapy(t), kiwi = await connection(env, 'kiwi_crew');
  mixedIssue(f);
  const live = env.DB.raw.prepare('SELECT * FROM oauth_tokens WHERE grant_id = ?').all(kiwi.grant);
  const revoke = () => env.DB.raw.prepare('DELETE FROM oauth_tokens WHERE grant_id = ?').run(kiwi.grant);
  const restore = () => { for (const row of live) env.DB.raw.prepare('INSERT INTO oauth_tokens (hash,kind,client_id,grant_id,created_at,expires_at) VALUES (?,?,?,?,?,?)')
    .run(row.hash, row.kind, row.client_id, row.grant_id, row.created_at, row.expires_at); };
  const base = call => call.path.endsWith('/issues/HBR-1/timeline') ? Response.json(timeline) : call.path.endsWith('/issues/HBR-1') ? Response.json(f.detail) : null;
  f.intercept(call => { if (call.path.endsWith('/threads/thread_harbor_linked')) revoke(); return base(call); });
  const read = await kiwi.tool('capy_issue_get', { code: 'HBR-1' });
  assert.equal(read.structuredContent.error.code, 'identity_unavailable');
  assert.ok(!('writeMayHaveSucceeded' in read.structuredContent.error));
  assert.ok(!JSON.stringify(read).includes('Permitted'));
  restore();
  const written = await kiwi.tool('capy_issue_update', { code: 'HBR-1', title: 'Permitted issue' });
  assert.ok(f.calls.some(call => call.method === 'PATCH'));
  assert.equal(written.structuredContent.error.code, 'identity_unavailable');
  assert.equal(written.structuredContent.error.writeMayHaveSucceeded, true);
  assert.ok(!JSON.stringify(written).includes('Permitted'));
  restore();
  f.intercept(base);
  assert.equal((await kiwi.tool('capy_issue_get', { code: 'HBR-1' })).structuredContent.title, 'Permitted issue');
});

test('reference checks stop at a fixed total time and the primary answer is still returned', async t => {
  const env = identityEnvironment(false), f = fakeIdentityCapy(t), kiwi = await connection(env, 'kiwi_crew');
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  f.comments.set('HBR-1', { id: 'issue_seq_1', projectId: HARBOR, comments: [] });
  const threads = [];
  for (let n = 0; n < 8; n++) { f.threads.set('thread_seq_' + n, { projectId: HARBOR, messages: [] }); threads.push({ id: 'thread_seq_' + n, code: 'HBR-9' + n }); }
  const detail = { ...issue('HBR-1', HARBOR, 'Permitted issue'), description: 'Permitted description', threads, pullRequests: [], subIssues: [] };
  const timeouts = [];
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', ms => { timeouts.push(ms); return timeout(ms); });
  f.intercept(call => {
    if (call.path.includes('/threads/')) { now += 2000; return null; }
    return call.path.endsWith('/issues/HBR-1') ? Response.json(detail) : null;
  });
  const got = (await kiwi.tool('capy_issue_get', { code: 'HBR-1' })).structuredContent;
  assert.equal(got.title, 'Permitted issue');
  assert.equal(got.description, 'Permitted description');
  assert.deepEqual(got.threads.map(x => x.id), ['thread_seq_0', 'thread_seq_1', 'thread_seq_2']);
  assert.deepEqual(got.bridge_withheld, ['openBlockerCount', 'threads']);
  assert.equal(f.calls.filter(call => call.path.includes('/threads/')).length, 3);
  assert.deepEqual(timeouts.slice(-3), [5000, 3000, 1000], 'each read may run only for the time left');
});

const USER = { kind: 'user', id: 'user_person', code: null };
const HOME_THREAD = { kind: 'thread', id: 'thread_home_private', code: 'BASE-77' }, SEQ_THREAD = { kind: 'thread', id: 'thread_harbor_linked', code: 'HBR-70' };
const HIDDEN_THREAD = { kind: 'thread', id: null, code: null };
test('thread actors are kept only when their thread is verified; user actors and prose are untouched', async t => {
  const env = identityEnvironment(false), f = fakeIdentityCapy(t), kiwi = await connection(env, 'kiwi_crew');
  mixedIssue(f);
  const detail = { ...f.detail, creator: HOME_THREAD, assignees: [USER, HOME_THREAD, SEQ_THREAD, { kind: 'future', id: 'x_1', code: 'BASE-1' }] };
  detail.subIssues = [{ ...detail.subIssues[0], assignees: [HOME_THREAD, USER] }];
  const events = { items: [event('a1', 'assignee_changed', { actor: HOME_THREAD, added: [SEQ_THREAD, HOME_THREAD], removed: [USER] }),
    event('a2', 'title_changed', { actor: SEQ_THREAD, from: 'Mentions BASE-77 in prose', to: 'Permitted issue' })] };
  const comments = { items: [
    { id: 'c1', parentCommentId: null, replyToCommentId: null, author: HOME_THREAD, body: 'Prose that names BASE-77 stays.', createdAt: 'x', editedAt: null },
    { id: 'c2', parentCommentId: null, replyToCommentId: null, author: USER, body: 'By a person.', createdAt: 'x', editedAt: null },
    { id: 'c3', parentCommentId: null, replyToCommentId: null, author: SEQ_THREAD, body: 'By a permitted thread.', createdAt: 'x', editedAt: null }] };
  const rows = { items: [issue('HBR-1', HARBOR, 'One', { assignees: [HOME_THREAD, SEQ_THREAD] })], cursor: null };
  f.intercept(call => call.path.endsWith('/issues/HBR-1/timeline') ? Response.json(events)
    : call.path.endsWith('/issues/HBR-1/comments') ? Response.json(comments)
    : call.path.endsWith('/issues/HBR-1') ? Response.json(detail) : call.path.endsWith('/issues') ? Response.json(rows) : null);
  const got = (await kiwi.tool('capy_issue_get', { code: 'HBR-1' })).structuredContent;
  assert.deepEqual(got.creator, HIDDEN_THREAD);
  assert.deepEqual(got.assignees, [USER, HIDDEN_THREAD, SEQ_THREAD, { kind: 'future', id: null, code: null }]);
  assert.deepEqual(got.subIssues[0].assignees, [HIDDEN_THREAD, USER]);
  assert.ok(['assignees', 'creator'].every(field => got.bridge_withheld.includes(field)));
  const line = (await kiwi.tool('capy_issue_timeline', { code: 'HBR-1' })).structuredContent.items;
  assert.deepEqual(line[0].actor, HIDDEN_THREAD);
  assert.deepEqual(line[0].added, [SEQ_THREAD, HIDDEN_THREAD]);
  assert.deepEqual(line[0].removed, [USER]);
  assert.deepEqual(line[0].bridge_withheld, ['actor', 'added']);
  assert.deepEqual(line[1], events.items[1]);
  const said = (await kiwi.tool('capy_issue_comments', { code: 'HBR-1' })).structuredContent;
  assert.deepEqual(said.items.map(x => x.author), [HIDDEN_THREAD, USER, SEQ_THREAD]);
  assert.deepEqual(said.items.map(x => x.body), comments.items.map(x => x.body));
  assert.deepEqual(said.bridge_withheld, ['author']);
  const listed = (await kiwi.tool('capy_issues_list', {})).structuredContent;
  assert.deepEqual(listed.items[0].assignees, [HIDDEN_THREAD, SEQ_THREAD]);
  for (const answer of [got, listed]) assert.ok(!JSON.stringify(answer).includes('thread_home_private') && !JSON.stringify(answer).includes('BASE-77'));
  for (const answer of [line, said]) assert.ok(!JSON.stringify(answer).includes('thread_home_private'));
  assert.ok(!JSON.stringify(line[0]).includes('BASE-77'));
  const tundra = await connection(env, 'tundra_crew');
  assert.deepEqual((await tundra.tool('capy_issue_comments', { code: 'HBR-1' })).structuredContent, comments);
  assert.deepEqual((await tundra.tool('capy_issue_get', { code: 'HBR-1' })).structuredContent.creator, HOME_THREAD);
});

const SUB = 'sub_policy', EVENT = 'evt_policy', GRANT = 'grant_policy';
const CALLBACK = 'https://connectors.api.openai.com/callbacks/policy';
const SECRET = 'whsec_' + Buffer.alloc(32, 7).toString('base64');
const CHATGPT = 'https://chatgpt.com/connector_platform_oauth_redirect', CLAUDE = 'https://claude.ai/api/mcp/auth_callback';
async function legacy(t, redirect = CHATGPT) {
  const env = environment(), start = Date.now(), w = { env, now: start, calls: [] };
  if (redirect) env.DB.raw.prepare('INSERT INTO oauth_clients (id,redirect_uris,created_at) VALUES (?,?,?)').run('policy-client', JSON.stringify([redirect]), start);
  w.run = () => deliver(env, () => w.now);
  w.row = () => ({ ...env.DB.raw.prepare('SELECT state,status,attempts,claim FROM deliveries WHERE event_id=?').get(EVENT) });
  env.DB.raw.prepare("INSERT INTO oauth_tokens (hash,kind,client_id,grant_id,created_at,expires_at) VALUES('policy-token','refresh','policy-client',?,?,?)")
    .run(GRANT, start, start + 3_600_000);
  env.DB.raw.prepare("INSERT INTO oauth_grant_identities (grant_id,identity_id,approved_at) VALUES (?,'legacy',?)").run(GRANT, start);
  env.DB.raw.prepare("INSERT INTO subscriptions (id,grant_id,name,args,callback,secret,created_at,expires_at) VALUES(?,?,'capy.issue.activity','{}',?,?,?,?)")
    .run(SUB, GRANT, CALLBACK, await seal(SECRET, env.SUBSCRIPTION_ENCRYPTION_KEY, SUB), start, start + 3_600_000);
  env.DB.raw.prepare("INSERT INTO state(key,value) VALUES('scan_lease','policy-lease')").run();
  await env.DB.batch(queue(env, { eventId: EVENT, name: 'capy.issue.activity', timestamp: new Date(start).toISOString(), data: { projectId: 'project_fixture' }, cursor: null },
    'policy-source', [SUB], start, 'policy-lease', null));
  t.mock.method(globalThis, 'fetch', async (url, options) => { w.calls.push({ url, ...options }); return new Response(null, { status: 202 }); });
  t.mock.method(console, 'log', () => {});
  return w;
}
const held = { state: 'pending', status: null, attempts: 0, claim: null };

test('a callback host removed after enrollment receives no pending legacy wake and spends no attempt', async t => {
  const w = await legacy(t);
  w.env.CALLBACK_HOSTS = 'hooks.example.com';
  await w.run();
  assert.equal(w.calls.length, 0);
  assert.deepEqual(w.row(), held);
  w.env.CALLBACK_HOSTS = '';
  await w.run();
  assert.equal(w.calls.length, 0);
  assert.deepEqual(w.row(), held);
  w.env.CALLBACK_HOSTS = 'hooks.example.com, connectors.api.openai.com';
  await w.run();
  assert.equal(w.calls.length, 1);
  assert.equal(w.calls[0].url, CALLBACK);
  assert.deepEqual(w.row(), { state: 'delivered', status: 202, attempts: 1, claim: null });
});

test('a look-alike host does not satisfy the current callback allowlist', async t => {
  const w = await legacy(t);
  w.env.CALLBACK_HOSTS = 'connectors.api.openai.com.example.net,api.openai.com';
  await w.run();
  assert.equal(w.calls.length, 0);
  assert.deepEqual(w.row(), held);
});

test('legacy wakes stop while ChatGPT is not an enabled client and resume when it is', async t => {
  const w = await legacy(t);
  w.env.OAUTH_CLIENTS = 'claude';
  await w.run();
  assert.equal(w.calls.length, 0);
  assert.deepEqual(w.row(), held);
  w.env.OAUTH_CLIENTS = 'chatgpt,not-a-client';
  await w.run();
  assert.equal(w.calls.length, 0);
  assert.deepEqual(w.row(), held);
  w.env.OAUTH_CLIENTS = 'claude,chatgpt';
  await w.run();
  assert.equal(w.calls.length, 1);
  assert.equal(w.row().state, 'delivered');
});

test('a live grant whose client is no longer an enabled ChatGPT client receives no legacy wake', async t => {
  const w = await legacy(t, CLAUDE);
  w.env.OAUTH_CLIENTS = 'chatgpt,claude';
  await w.run();
  assert.equal(w.calls.length, 0, 'a Claude sign-in holds no ChatGPT wake even while both clients are enabled');
  assert.deepEqual(w.row(), held);
  w.env.OAUTH_CLIENTS = 'chatgpt';
  await w.run();
  assert.equal(w.calls.length, 0, 'its client was removed from policy while its grant is still live');
  assert.deepEqual(w.row(), held);
  assert.equal(w.env.DB.raw.prepare("SELECT COUNT(*) AS n FROM oauth_tokens WHERE grant_id = ? AND expires_at > ?").get(GRANT, w.now).n, 1);
});

test('a live grant with no client record, or a mixed-client record, receives no legacy wake', async t => {
  const w = await legacy(t, null);
  await w.run();
  assert.equal(w.calls.length, 0);
  assert.deepEqual(w.row(), held);
  w.env.DB.raw.prepare('INSERT INTO oauth_clients (id,redirect_uris,created_at) VALUES (?,?,?)').run('policy-client', JSON.stringify([CHATGPT, CLAUDE]), w.now);
  w.env.OAUTH_CLIENTS = 'chatgpt,claude';
  await w.run();
  assert.equal(w.calls.length, 0);
  assert.deepEqual(w.row(), held);
  w.env.DB.raw.prepare('UPDATE oauth_clients SET redirect_uris = ?').run(JSON.stringify([CHATGPT]));
  await w.run();
  assert.equal(w.calls.length, 1);
  assert.equal(w.row().state, 'delivered');
});

test('wakes held for an ineligible client do not crowd out a later wake that may be sent', async t => {
  const w = await legacy(t), env = w.env, start = w.now;
  env.DB.raw.prepare('INSERT INTO oauth_clients (id,redirect_uris,created_at) VALUES (?,?,?)').run('claude-client', JSON.stringify([CLAUDE]), start);
  env.DB.raw.prepare("INSERT INTO oauth_tokens (hash,kind,client_id,grant_id,created_at,expires_at) VALUES('claude-token','refresh','claude-client','grant_claude',?,?)")
    .run(start, start + 3_600_000);
  env.DB.raw.prepare("INSERT INTO oauth_grant_identities (grant_id,identity_id,approved_at) VALUES ('grant_claude','legacy',?)").run(start);
  env.DB.raw.prepare("INSERT INTO subscriptions (id,grant_id,name,args,callback,secret,created_at,expires_at) VALUES('sub_blocked','grant_claude','capy.issue.activity','{}',?,?,?,?)")
    .run('https://connectors.api.openai.com/callbacks/blocked', await seal(SECRET, env.SUBSCRIPTION_ENCRYPTION_KEY, 'sub_blocked'), start, start + 3_600_000);
  for (let n = 0; n < 45; n++) {
    await env.DB.batch(queue(env, { eventId: 'evt_blocked_' + n, name: 'capy.issue.activity', timestamp: new Date(start).toISOString(), data: { projectId: 'project_fixture' }, cursor: null },
      'blocked-source-' + n, ['sub_blocked'], start, 'policy-lease', null));
  }
  env.DB.raw.prepare("UPDATE deliveries SET created_at = ? WHERE sub = 'sub_blocked'").run(start - 60_000);
  env.OAUTH_CLIENTS = 'chatgpt,claude';
  await w.run();
  assert.deepEqual(w.calls.map(call => call.url), [CALLBACK]);
  assert.deepEqual(w.row(), { state: 'delivered', status: 202, attempts: 1, claim: null });
  const blocked = env.DB.raw.prepare("SELECT state, attempts, claim, COUNT(*) AS n FROM deliveries WHERE sub = 'sub_blocked' GROUP BY state, attempts, claim").all().map(row => ({ ...row }));
  assert.deepEqual(blocked, [{ state: 'pending', attempts: 0, claim: null, n: 45 }]);
});

test('a callback host removed while the wake is being signed is not posted to', async t => {
  const w = await legacy(t), sign = crypto.subtle.sign.bind(crypto.subtle);
  let changed = false;
  t.mock.method(crypto.subtle, 'sign', async (...args) => {
    if (!changed) { changed = true; w.env.CALLBACK_HOSTS = 'hooks.example.com'; }
    return sign(...args);
  });
  await w.run();
  assert.equal(w.calls.length, 0);
  assert.deepEqual(w.row(), held);
});

test('owner feedback beyond the first 64 pending pairs is queued by the next sweeps', async t => {
  const env = identityEnvironment(), f = fakeIdentityCapy(t);
  const conn = await connection(env, 'tundra_crew'), worker = await conn.worker('Research'), at = Date.now();
  await env.DB.prepare("INSERT INTO crew_subscriptions (id,grant_id,worker_id,callback,secret,revision,created_at,expires_at) VALUES ('csub_many',?,?,?,?,?,?,?)")
    .bind(conn.grant, worker.worker_id, 'https://connectors.api.openai.com/callbacks/many', 'unused', 'rev', at, at + 3_600_000).run();
  for (let n = 0; n < 150; n++) {
    await env.DB.prepare(`INSERT INTO work_feedback_notifications
      (id,namespace,resource_kind,resource_id,resource_ref,project_id,epoch,identity_id,grant_id,worker_id,changes,created_at)
      VALUES (?,?,'thread',?,?,?,1,'tundra_crew',?,?,'[]',?)`)
      .bind('wfn_' + String(n).padStart(3, '0'), env.OWNERSHIP_NAMESPACE, 'thread_' + n, 'thread_' + n, HARBOR, conn.grant, worker.worker_id, at - 1000 + n).run();
  }
  const total = async () => (await env.DB.prepare('SELECT COUNT(*) AS n FROM work_feedback_deliveries').first()).n;
  const counts = [];
  for (let sweep = 0; sweep < 3; sweep++) { await deliverWorkFeedback(conn.resolved); counts.push(await total()); }
  assert.deepEqual(counts, [64, 128, 150]);
  assert.equal(f.callbacks.length, 0);
});
