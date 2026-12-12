import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { environment } from './d1.mjs';
import { canonical, open, seal, sha256hex } from '../src/crypto.mjs';
import { resolveIdentityEnvironment } from '../src/identities.mjs';
import { health, status, subscribe, tick, unsubscribe } from '../src/events.mjs';
import { deliver, queue } from '../src/deliveries.mjs';
import { addWatch, removeWatch, scanThreads, watches } from '../src/threads.mjs';
import { scanIssues } from '../src/issues.mjs';

const HOUR = 3_600_000, CALLBACK = 'https://connectors.api.openai.com/callbacks/identity-test';
const SECRET = 'whsec_' + Buffer.alloc(32, 7).toString('base64');
const ISSUE = 'capy.issue.activity', THREAD = 'capy.thread.mention';
const params = (env, name = ISSUE, url = CALLBACK) => ({ name,
  arguments: { target: env.TARGET, scope: [name === ISSUE ? 'capy:accessible-projects' : 'capy:managed-threads'] },
  delivery: { mode: 'webhook', url, secret: SECRET } });
const event = (id, name = ISSUE, project = 'project_harbor', resource = 'resource_shared') => ({
  eventId: id, name, timestamp: new Date(Date.now()).toISOString(), cursor: null,
  data: { projectId: project, [name === THREAD ? 'threadId' : 'issueId']: resource },
});
const profiles = () => ({
  legacy: { name: 'Tundra', credential_binding: 'CAPY_API_KEY', actor_id: 'user_tundra', target: 'tundra', project_ids: '*', enabled: true },
  kiwi: { name: 'Kiwi', credential_binding: 'KIWI_KEY', actor_id: 'user_kiwi', target: 'kiwi', project_ids: '*', enabled: true },
  kiwi_crew: { name: 'Kiwi Crew', credential_binding: 'KIWI_CREW_KEY', actor_id: 'user_kiwi_crew', target: 'kiwi',
    project_ids: ['project_harbor', 'project_lagoon'], enabled: true },
});

async function fixture(t, ownership = false) {
  const root = { ...environment(), KIWI_KEY: 'kiwi_fixture', KIWI_CREW_KEY: 'kiwi_crew_fixture',
    BRIDGE_IDENTITIES_JSON: JSON.stringify(profiles()), OWNERSHIP_ENABLED: ownership ? 'true' : 'false', OWNERSHIP_NAMESPACE: 'org_fixture' };
  const w = { root, now: Date.now(), calls: [], messages: [], issues: [], comments: {}, apiCalls: [] };
  t.mock.method(Date, 'now', () => w.now);
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  for (const id of Object.keys(profiles())) {
    root.DB.raw.prepare('INSERT INTO oauth_grant_identities(grant_id,identity_id,approved_at) VALUES(?,?,?)').run('grant_' + id, id, w.now);
    root.DB.raw.prepare('INSERT INTO oauth_clients(id,redirect_uris,created_at) VALUES(?,?,?)')
      .run('client_' + id, '["https://chatgpt.com/connector_platform_oauth_redirect"]', w.now);
    root.DB.raw.prepare('INSERT INTO oauth_tokens(hash,kind,client_id,grant_id,created_at,expires_at) VALUES(?,?,?,?,?,?)')
      .run('hash_' + id, 'refresh', 'client_' + id, 'grant_' + id, w.now, w.now + 3 * HOUR);
    w[id] = await resolveIdentityEnvironment(root, 'grant_' + id);
    assert.ok(w[id]);
  }
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const parsed = new URL(url);
    if (parsed.hostname !== 'api.capy.ai') {
      const body = JSON.parse(options.body);
      w.calls.push({ url: String(url), ...options, json: body });
      if (w.onCallback) return w.onCallback(body);
      return body.type === 'verification' ? Response.json({ challenge: body.challenge }) : new Response(null, { status: 202 });
    }
    w.apiCalls.push(parsed.pathname);
    if (w.api) return w.api(parsed, options);
    const thread = /^\/api\/v1\/threads\/([^/]+)(\/messages)?$/.exec(parsed.pathname);
    if (thread) return Response.json(thread[2] ? { items: w.messages, cursor: null }
      : { id: thread[1], projectId: thread[1] === 'jam_outside' ? 'project_outside' : 'project_harbor' });
    if (parsed.pathname === '/api/v1/issues') return Response.json({ items: parsed.searchParams.has('mentioned') ? [] : w.issues, cursor: null });
    const issue = /^\/api\/v1\/issues\/([^/]+)\/(comments|timeline)$/.exec(parsed.pathname);
    if (issue) return Response.json({ items: issue[2] === 'comments' ? w.comments[issue[1]] ?? [] : [] });
    return Response.json({}, { status: 404 });
  });
  w.subscribe = (id, name = ISSUE, url = CALLBACK) => subscribe(w[id], 'grant_' + id, params(w[id], name, url));
  w.arm = id => root.DB.raw.prepare("INSERT INTO state(identity_id,key,value) VALUES(?,'scan_lease','held') ON CONFLICT(identity_id,key) DO UPDATE SET value='held'").run(id);
  w.queue = async (id, sub, item, resource = 'resource_shared', watch = null) => {
    w.arm(id);
    await root.DB.batch(queue(w[id], item, resource, [sub], w.now, 'held', watch));
  };
  w.row = (id, identity = 'legacy') => root.DB.raw.prepare('SELECT state,attempts,claim FROM deliveries WHERE event_id=? AND identity_id=?').get(id, identity);
  w.sent = () => w.calls.filter(call => call.json.type !== 'verification');
  w.own = (kind = 'issue', resource = 'resource_shared') => root.DB.raw.prepare(`INSERT INTO ownership_resources
    (namespace,resource_kind,resource_id,resource_ref,project_id,owner_identity_id,owner_grant_id,owner_worker_id,epoch,created_at,updated_at)
    VALUES('org_fixture',?,?,?,'project_harbor','kiwi','expired_owner_grant','expired_owner_worker',1,?,?)`)
    .run(kind, resource, resource, w.now, w.now);
  return w;
}

function duringSigning(t, action) {
  const original = crypto.subtle.sign.bind(crypto.subtle);
  let once = false;
  t.mock.method(crypto.subtle, 'sign', async (...args) => {
    if (!once) { once = true; await action(); }
    return original(...args);
  });
}

test('migration preserves legacy data and ciphertext while allowing the same resource in another identity', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('./fixtures/schema-before-dot2.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../migrations/0001-dot2.sql', import.meta.url), 'utf8'));
  const key = Buffer.alloc(32, 8).toString('base64'), ciphertext = await seal(SECRET, key, 'sub_legacy');
  db.prepare("INSERT INTO subscriptions(id,grant_id,name,args,callback,secret,created_at,expires_at) VALUES('sub_legacy','old_grant',?,'{}',?,?,1,999)").run(ISSUE, CALLBACK, ciphertext);
  db.prepare("INSERT INTO deliveries(event_id,sub,source,watch,claim,body,state,attempts,next_at,created_at,updated_at) VALUES('evt_old','sub_legacy','jam_shared','enrollment_old','lease_old',?,'pending',2,3,1,2)")
    .run(JSON.stringify(event('evt_old', THREAD, 'project_harbor', 'jam_shared')));
  db.exec("INSERT INTO issues(id,code,project,assigned,mentioned,updated_at,closed,first_seen,seen_assigned,seen_mentioned,comments) VALUES('issue_shared','BASE-1','project_harbor',1,0,'old',0,1,1,0,'{\"comment_old\":\"seen\"}');");
  db.exec("INSERT INTO watches(thread,enrollment,project,added_at,cursor,seen,baselined) VALUES('jam_shared','enrollment_old','project_harbor',1,'cursor_old','{\"message_old\":1}',1);");
  db.exec("INSERT INTO state(key,value) VALUES('scan_lease','lease_old');");
  const tables = ['subscriptions', 'deliveries', 'issues', 'watches', 'state'];
  const before = Object.fromEntries(tables.map(table => [table, { ...db.prepare('SELECT * FROM ' + table).get() }]));
  db.exec(readFileSync(new URL('../migrations/0002-legacy-identities.sql', import.meta.url), 'utf8'));
  for (const table of tables) {
    const row = db.prepare('SELECT * FROM ' + table).get();
    assert.equal(row.identity_id, 'legacy', table);
    for (const [name, value] of Object.entries(before[table])) assert.equal(row[name], value, table + '.' + name);
  }
  assert.equal(await open(db.prepare('SELECT secret FROM subscriptions').get().secret, key, 'sub_legacy'), SECRET);
  db.exec("INSERT INTO watches(identity_id,thread,enrollment,project,added_at) VALUES('kiwi','jam_shared','enrollment_kiwi','project_harbor',2);");
  db.exec("INSERT INTO state(identity_id,key,value) VALUES('kiwi','scan_lease','other');");
  db.exec("INSERT INTO issues(identity_id,id,code,project,assigned,mentioned,updated_at,closed,first_seen,seen_assigned,seen_mentioned) VALUES('kiwi','issue_shared','BASE-1','project_harbor',0,1,'new',0,2,0,0);");
  for (const table of ['issues', 'watches', 'state']) assert.equal(db.prepare('SELECT COUNT(*) n FROM ' + table).get().n, 2);
  const fresh = environment().DB.raw;
  for (const table of tables) {
    const shape = database => database.prepare('PRAGMA table_info(' + table + ')').all()
      .map(({ name, type, notnull, dflt_value, pk }) => ({ name, type, notnull, dflt_value, pk })).sort((a, b) => a.name.localeCompare(b.name));
    assert.deepEqual(shape(db), shape(fresh), table);
  }
});

test('new subscription IDs bind their grant and separate identities sharing target and callback', async t => {
  const w = await fixture(t), legacy = await w.subscribe('legacy'), kiwi = await w.subscribe('kiwi'), crew = await w.subscribe('kiwi_crew');
  assert.equal(legacy.id, 'sub_' + (await sha256hex(canonical({ version: 2, grant: 'grant_legacy', identity: 'legacy',
    url: CALLBACK, name: ISSUE, arguments: params(w.legacy).arguments }))).slice(0, 40));
  assert.equal((await w.subscribe('legacy')).id, legacy.id);
  assert.notEqual(kiwi.id, crew.id);
  assert.equal(w.root.DB.raw.prepare('SELECT COUNT(*) n FROM subscriptions').get().n, 3);
});

test('subscription admission requires the selected identity mapping before verification and after awaited work', async t => {
  const w = await fixture(t);
  await assert.rejects(subscribe(w.kiwi, 'grant_legacy', params(w.kiwi)), { reason: 'unknown_target' });
  assert.equal(w.calls.length, 0);
  w.onCallback = body => {
    w.root.DB.raw.prepare('DELETE FROM oauth_tokens WHERE grant_id=?').run('grant_legacy');
    return Response.json({ challenge: body.challenge });
  };
  await assert.rejects(w.subscribe('legacy'));
  assert.equal(w.root.DB.raw.prepare('SELECT COUNT(*) n FROM subscriptions').get().n, 0);
});

test('each identity has its own subscription admission cap and expected-renewal state', async t => {
  const w = await fixture(t);
  const results = await Promise.allSettled(['legacy', 'kiwi'].flatMap(id => Array.from({ length: 5 }, (_, n) => w.subscribe(id, ISSUE, CALLBACK + '/' + n))));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 8);
  assert.deepEqual(w.root.DB.raw.prepare('SELECT identity_id,COUNT(*) n FROM subscriptions GROUP BY identity_id ORDER BY identity_id').all().map(r => ({ ...r })),
    [{ identity_id: 'kiwi', n: 4 }, { identity_id: 'legacy', n: 4 }]);
  assert.deepEqual(w.root.DB.raw.prepare(`SELECT s.identity_id, COUNT(*) n FROM subscriptions s
    JOIN state ON state.identity_id = s.identity_id AND state.key = 'renew_sub:' || s.grant_id || ':' || s.id
    GROUP BY s.identity_id ORDER BY s.identity_id`).all().map(r => ({ ...r })),
  [{ identity_id: 'kiwi', n: 4 }, { identity_id: 'legacy', n: 4 }]);
  assert.equal(w.root.DB.raw.prepare(`SELECT count(*) n FROM state JOIN subscriptions s
    ON state.identity_id != s.identity_id AND state.key = 'renew_sub:' || s.grant_id || ':' || s.id`).get().n, 0);
});

test('a different identity cannot retire another identity’s dead grant expectation', async t => {
  const w = await fixture(t);
  const { id } = await w.subscribe('kiwi');
  w.root.DB.raw.prepare('DELETE FROM oauth_tokens WHERE grant_id = ?').run('grant_kiwi');
  await tick(w.kiwi, w.now);
  await unsubscribe(w.kiwi_crew, 'grant_kiwi_crew', { id });
  await w.subscribe('kiwi_crew');
  assert.deepEqual((await health(w.kiwi, w.now)).problems, ['subscription_lapsed']);
});

test('unsubscribing and scanning one identity cannot cancel or deliver another identity\'s work', async t => {
  const w = await fixture(t), a = await w.subscribe('legacy'), b = await w.subscribe('kiwi');
  await w.queue('legacy', a.id, event('evt_a'));
  await w.queue('kiwi', b.id, event('evt_b'));
  await unsubscribe(w.kiwi, 'grant_kiwi', { id: a.id });
  assert.equal(w.row('evt_a').state, 'pending');
  await unsubscribe(w.legacy, 'grant_legacy', { id: a.id });
  assert.equal(w.row('evt_a').state, 'cancelled');
  assert.equal(w.row('evt_b', 'kiwi').state, 'pending');
  await deliver(w.legacy, () => w.now);
  assert.equal(w.sent().length, 0);
  await deliver(w.kiwi, () => w.now);
  assert.deepEqual(w.sent().map(r => r.json.eventId), ['evt_b']);
});

test('identities can watch one thread with independent cursors, seen sets, leases and removals', async t => {
  const w = await fixture(t), a = await w.subscribe('legacy', THREAD), b = await w.subscribe('kiwi', THREAD);
  await addWatch(w.legacy, 'jam_shared');
  await addWatch(w.kiwi, 'jam_shared');
  w.now += 1000;
  w.messages = [{ id: 'message_one', source: 'user', text: '<@user_tundra> <@user_kiwi>', createdAt: new Date(w.now).toISOString() }];
  const held = { lease: 'held', deadline: w.now + 40_000 };
  w.arm('legacy');
  w.arm('kiwi');
  await scanThreads(w.legacy, [a.id], w.now, held);
  const one = id => w.root.DB.raw.prepare('SELECT * FROM watches WHERE identity_id=?').get(id);
  assert.equal(JSON.parse(one('legacy').seen).message_one, 1);
  assert.deepEqual(JSON.parse(one('kiwi').seen), {});
  await scanThreads(w.kiwi, [b.id], w.now, held);
  assert.equal(JSON.parse(one('kiwi').seen).message_one, 1);
  await removeWatch(w.legacy, 'jam_shared');
  assert.equal((await watches(w.legacy)).watches.length, 0);
  assert.equal((await watches(w.kiwi)).watches.length, 1);
  await deliver(w.legacy, () => w.now);
  await deliver(w.kiwi, () => w.now);
  assert.equal(w.sent().length, 1);
  assert.equal(w.sent()[0].headers['X-MCP-Subscription-Id'], b.id);
});

test('one identity\'s lease cannot authorize another identity\'s scan writes or queue admission', async t => {
  const w = await fixture(t), a = await w.subscribe('legacy'), b = await w.subscribe('kiwi');
  w.arm('kiwi');
  await w.root.DB.batch(queue(w.legacy, event('evt_no_lease'), 'resource_shared', [a.id], w.now, 'held'));
  assert.equal(w.row('evt_no_lease'), undefined);
  w.arm('legacy');
  await w.root.DB.batch(queue(w.legacy, event('evt_wrong_sub'), 'resource_shared', [b.id], w.now, 'held'));
  assert.equal(w.row('evt_wrong_sub'), undefined);
});

test('the same issue has separate snapshots and baselines for two identities', async t => {
  const w = await fixture(t), a = await w.subscribe('legacy'), b = await w.subscribe('kiwi');
  w.issues = [{ id: 'issue_shared', code: 'BASE-1', projectId: 'project_harbor', updatedAt: new Date(w.now).toISOString(), closedAt: null,
    assignees: [{ kind: 'user', id: 'user_tundra' }, { kind: 'user', id: 'user_kiwi' }] }];
  w.arm('legacy'); w.arm('kiwi');
  const held = { lease: 'held', deadline: w.now + 40_000 };
  await scanIssues(w.legacy, [a.id], w.now, held);
  await scanIssues(w.kiwi, [b.id], w.now, held);
  assert.equal(w.root.DB.raw.prepare('SELECT COUNT(*) n FROM issues').get().n, 2);
  assert.equal(w.root.DB.raw.prepare("SELECT COUNT(*) n FROM state WHERE key='issues_baseline'").get().n, 2);
  w.now += 1000;
  w.issues[0].updatedAt = new Date(w.now).toISOString();
  w.comments['BASE-1'] = [{ id: 'comment_new', author: { kind: 'user', id: 'user_human' }, body: 'A fresh update', createdAt: new Date(w.now).toISOString() }];
  await scanIssues(w.legacy, [a.id], w.now, held);
  const comments = id => JSON.parse(w.root.DB.raw.prepare('SELECT comments FROM issues WHERE identity_id=?').get(id).comments);
  assert.ok(comments('legacy').comment_new);
  assert.equal(comments('kiwi').comment_new, undefined);
  await scanIssues(w.kiwi, [b.id], w.now, held);
  assert.ok(comments('kiwi').comment_new);
  assert.equal(w.root.DB.raw.prepare('SELECT COUNT(*) n FROM deliveries').get().n, 2);
});

test('health and status expose only the selected identity\'s watches, scans and deliveries', async t => {
  const w = await fixture(t), a = await w.subscribe('legacy'), b = await w.subscribe('kiwi');
  await addWatch(w.legacy, 'jam_shared');
  await w.queue('legacy', a.id, event('evt_failed'));
  w.root.DB.raw.prepare("UPDATE deliveries SET state='failed' WHERE identity_id='legacy'").run();
  const aState = await status(w.legacy, 'grant_legacy'), bState = await status(w.kiwi, 'grant_kiwi');
  assert.equal(aState.threads_watched, 1);
  assert.equal(bState.threads_watched, 0);
  assert.deepEqual(aState.deliveries_last_day, { failed: 1 });
  assert.deepEqual(bState.deliveries_last_day, {});
  assert.ok((await health(w.legacy)).problems.includes('deliveries_failing'));
  assert.equal((await health(w.kiwi)).problems.includes('deliveries_failing'), false);
  await tick(w.kiwi);
  assert.equal(w.root.DB.raw.prepare("SELECT COUNT(*) n FROM state WHERE identity_id='legacy' AND key='last_tick'").get().n, 0);
  assert.ok(b.id);
});

test('a mismatched subscription grant or a grant revoked during signing sends no callback', async t => {
  const w = await fixture(t), a = await w.subscribe('legacy');
  await w.queue('legacy', a.id, event('evt_mismatch'));
  w.root.DB.raw.prepare('UPDATE subscriptions SET grant_id=? WHERE id=?').run('grant_kiwi', a.id);
  await deliver(w.legacy, () => w.now);
  assert.equal(w.sent().length, 0);
  w.root.DB.raw.prepare('UPDATE subscriptions SET grant_id=? WHERE id=?').run('grant_legacy', a.id);
  duringSigning(t, () => w.root.DB.raw.prepare('DELETE FROM oauth_tokens WHERE grant_id=?').run('grant_legacy'));
  await deliver(w.legacy, () => w.now);
  assert.equal(w.sent().length, 0);
  assert.equal(w.row('evt_mismatch').attempts, 0);
});

test('disabling a principal while signing stops the callback without consuming an attempt', async t => {
  const w = await fixture(t), a = await w.subscribe('legacy');
  await w.queue('legacy', a.id, event('evt_disabled'));
  duringSigning(t, () => { const next = profiles(); next.legacy.enabled = false; w.root.BRIDGE_IDENTITIES_JSON = JSON.stringify(next); });
  await deliver(w.legacy, () => w.now);
  assert.equal(w.sent().length, 0);
  assert.equal(w.row('evt_disabled').attempts, 0);
});

test('Kiwi Crew project restrictions apply to watches, admission and historical queued deliveries', async t => {
  const w = await fixture(t), sub = await w.subscribe('kiwi_crew');
  await assert.rejects(addWatch(w.kiwi_crew, 'jam_outside'), { reason: 'capy_forbidden' });
  await w.queue('kiwi_crew', sub.id, event('evt_outside', ISSUE, 'project_outside'));
  assert.equal(w.row('evt_outside', 'kiwi_crew'), undefined);
  await w.queue('kiwi_crew', sub.id, event('evt_narrowed', ISSUE, 'project_lagoon'));
  duringSigning(t, () => { const next = profiles(); next.kiwi_crew.project_ids = ['project_harbor']; w.root.BRIDGE_IDENTITIES_JSON = JSON.stringify(next); });
  await deliver(w.kiwi_crew, () => w.now);
  assert.equal(w.sent().length, 0);
  assert.equal(w.row('evt_narrowed', 'kiwi_crew').attempts, 0);
  const narrowed = await resolveIdentityEnvironment(w.root, 'grant_kiwi_crew');
  await deliver(narrowed, () => w.now);
  assert.equal(w.sent().length, 0);
});

test('persistent ownership suppresses broadcasts across principals even when the owner grant is gone', async t => {
  const w = await fixture(t, true), a = await w.subscribe('legacy'), b = await w.subscribe('kiwi');
  await w.queue('legacy', a.id, event('evt_before_owner'));
  w.own();
  await w.queue('legacy', a.id, event('evt_owned_a'));
  await w.queue('kiwi', b.id, event('evt_owned_b'));
  assert.equal(w.row('evt_owned_a'), undefined);
  assert.equal(w.row('evt_owned_b', 'kiwi'), undefined);
  await deliver(w.legacy, () => w.now);
  await deliver(w.kiwi, () => w.now);
  assert.equal(w.sent().length, 0);
  assert.equal(w.row('evt_before_owner').state, 'pending');
  assert.equal(w.root.DB.raw.prepare('SELECT COUNT(*) n FROM ownership_resources').get().n, 1);
});

test('ownership claimed during signing fences an already selected legacy delivery', async t => {
  const w = await fixture(t, true), a = await w.subscribe('legacy');
  await w.queue('legacy', a.id, event('evt_raced_owner'));
  duringSigning(t, () => w.own());
  await deliver(w.legacy, () => w.now);
  assert.equal(w.sent().length, 0);
  assert.equal(w.row('evt_raced_owner').attempts, 0);
});

test('disabling or removing the ownership flag keeps owned work quiet while unowned callbacks still work', async t => {
  const w = await fixture(t, true), sub = await w.subscribe('legacy');
  await w.queue('legacy', sub.id, event('evt_owned_before_disable'));
  w.own();
  for (const [index, flag] of ['false', undefined].entries()) {
    if (flag === undefined) delete w.legacy.OWNERSHIP_ENABLED;
    else w.legacy.OWNERSHIP_ENABLED = flag;
    await w.queue('legacy', sub.id, event('evt_owned_after_disable_' + index));
    await deliver(w.legacy, () => w.now);
    assert.equal(w.row('evt_owned_after_disable_' + index), undefined);
    assert.equal(w.sent().length, 0);
    assert.equal(w.row('evt_owned_before_disable').attempts, 0);
  }
  await w.queue('legacy', sub.id, event('evt_unowned_after_disable', ISSUE, 'project_harbor', 'issue_unowned'), 'issue_unowned');
  await deliver(w.legacy, () => w.now);
  assert.deepEqual(w.sent().map(call => call.json.eventId), ['evt_unowned_after_disable']);
});

test('feature-off rollback with an absent or invalid namespace conservatively suppresses owners in every namespace', async t => {
  const w = await fixture(t, true), sub = await w.subscribe('legacy');
  await w.queue('legacy', sub.id, event('evt_owner_namespace_removed'));
  w.own();
  w.root.DB.raw.prepare("UPDATE ownership_resources SET namespace='another_org'").run();
  w.legacy.OWNERSHIP_ENABLED = 'false';
  for (const [index, namespace] of [undefined, '', 'invalid namespace'].entries()) {
    if (namespace === undefined) delete w.legacy.OWNERSHIP_NAMESPACE;
    else w.legacy.OWNERSHIP_NAMESPACE = namespace;
    await w.queue('legacy', sub.id, event('evt_owner_invalid_namespace_' + index));
    await deliver(w.legacy, () => w.now);
    assert.equal(w.row('evt_owner_invalid_namespace_' + index), undefined);
    assert.equal(w.sent().length, 0);
    assert.equal(w.row('evt_owner_namespace_removed').attempts, 0);
  }
});

test('historical deliveries without source_kind still respect persistent ownership', async t => {
  const w = await fixture(t, true), a = await w.subscribe('legacy', THREAD);
  await w.queue('legacy', a.id, event('evt_historical', THREAD, 'project_harbor', 'jam_shared'), 'jam_shared');
  w.root.DB.raw.prepare("UPDATE deliveries SET source_kind=NULL WHERE event_id='evt_historical'").run();
  w.own('thread', 'jam_shared');
  await deliver(w.legacy, () => w.now);
  assert.equal(w.sent().length, 0);
  assert.equal(w.row('evt_historical').attempts, 0);
});

test('missing ownership storage or malformed namespace holds delivery instead of broadcasting', async t => {
  const w = await fixture(t, true), a = await w.subscribe('legacy');
  await w.queue('legacy', a.id, event('evt_storage_failure'));
  w.root.DB.raw.exec('DROP TABLE ownership_resources');
  await assert.rejects(deliver(w.legacy, () => w.now));
  assert.equal(w.sent().length, 0);
  assert.equal(w.row('evt_storage_failure').attempts, 0);
  w.legacy.OWNERSHIP_NAMESPACE = '';
  await assert.rejects(deliver(w.legacy, () => w.now), /ownership_configuration_invalid/);
  assert.equal(w.sent().length, 0);
});
