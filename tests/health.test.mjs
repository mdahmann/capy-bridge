import test from 'node:test';
import assert from 'node:assert/strict';
import { environment } from './d1.mjs';
import { call, CALLBACK, fakeCapy, rpc, SECRET, tokens } from './helpers.mjs';
import { tick } from '../src/events.mjs';
import { queue } from '../src/deliveries.mjs';

const MINUTE = 60_000, ISSUES = 'capy.issue.activity', THREADS = 'capy.thread.mention';
const SCOPE = { [ISSUES]: 'capy:accessible-projects', [THREADS]: 'capy:managed-threads' };

// A bridge whose clock the test moves. Each run() is the scheduled run one minute later.
async function bridge(t, respond) {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const lines = [];
  t.mock.method(console, 'log', line => lines.push(JSON.parse(line)));
  const env = environment(), { seen, capy } = fakeCapy(t, respond);
  let session;
  const w = { env, capy, seen,
    signIn: async () => { session = await tokens(env, crypto.randomUUID().repeat(2)); w.access = session.body.access_token; w.grant = session.request; },
    refresh: async () => {
      const response = await call(env, '/token', { method: 'POST', body: new URLSearchParams({
        grant_type: 'refresh_token', client_id: session.clientId, refresh_token: session.body.refresh_token,
      }) });
      assert.equal(response.status, 200);
      session.body = await response.json();
      w.access = session.body.access_token;
    },
    wait: minutes => { now += minutes * MINUTE; },
    run: async (minutes = 1) => { for (let n = 0; n < minutes; n++) { now += MINUTE; await tick(env, now); } },
    subscribe: (name = ISSUES, ttlMs, url = CALLBACK) => rpc(env, w.access, 'events/subscribe', { name, ttlMs, arguments: { target: 'kiwi', scope: [SCOPE[name]] }, delivery: { mode: 'webhook', url, secret: SECRET } }),
    health: async () => { const response = await call(env, '/health'), body = await response.json(); return [response.status, body.status, body.problems]; },
    signals: () => lines.filter(l => ['degraded', 'recovered'].includes(l.event)).map(l => [l.event, ...l.problems]),
    tool: async (name, args = {}) => (await rpc(env, w.access, 'tools/call', { name, arguments: args })).body.result.structuredContent,
    // Queues an event as a scan holding the lease would.
    queued: (sub, id) => env.DB.batch([
      env.DB.prepare("INSERT OR REPLACE INTO state (key, value) VALUES ('scan_lease', 'held-by-test')"),
      ...queue(env, { eventId: id, name: ISSUES, timestamp: new Date(now).toISOString(), data: { projectId: 'project_fixture' }, cursor: null }, 'issue_' + id, [sub], now, 'held-by-test'),
      env.DB.prepare("UPDATE state SET value = '0' WHERE key = 'scan_lease'")]),
  };
  await w.signIn();
  return w;
}
const OK = [200, 'ok', []], degraded = (...problems) => [503, 'degraded', problems];

test('health is ok before any task subscribes and while a subscribed bridge scans, and bridge_status shows the same', async t => {
  const w = await bridge(t);
  assert.deepEqual(await w.health(), OK);
  await w.run();
  assert.deepEqual(await w.health(), OK);
  await w.subscribe();
  await w.run(3);
  assert.deepEqual(await w.health(), OK);
  assert.deepEqual((await w.tool('bridge_status')).health, { status: 'ok', problems: [] });
  assert.deepEqual(w.signals(), []);
});

test('a subscription that runs out unrenewed is reported once, until it is renewed; unsubscribing is not a lapse', async t => {
  const w = await bridge(t);
  await w.subscribe();
  await w.subscribe(THREADS);
  await w.run(30);
  await w.subscribe(THREADS);
  await w.run(31);
  assert.deepEqual(await w.health(), degraded('subscription_lapsed'), 'one of the two events is no longer subscribed to');
  await w.run(5);
  await w.signIn();
  await w.subscribe();
  await w.run();
  assert.deepEqual(await w.health(), OK);
  assert.deepEqual(w.signals(), [['degraded', 'subscription_lapsed'], ['recovered']]);
  const { id } = (await w.subscribe()).body.result;
  await rpc(w.env, w.access, 'events/unsubscribe', { id });
  await w.run(61);
  assert.deepEqual(await w.health(), degraded('subscription_lapsed'), 'the other event, never unsubscribed, has now run out too');
  await w.signIn();
  const again = (await w.subscribe(THREADS)).body.result;
  await rpc(w.env, w.access, 'events/unsubscribe', { id: again.id });
  await w.run();
  assert.deepEqual(await w.health(), OK, 'a task that unsubscribed from everything leaves nothing missing');
});

test('health clears a cleaned-up expectation only when its own grant unsubscribes', async t => {
  const w = await bridge(t);
  const { id } = (await w.subscribe(ISSUES, MINUTE)).body.result;
  await w.run();
  assert.deepEqual(await w.health(), degraded('subscription_lapsed'));
  const other = (await tokens(w.env, 'q'.repeat(50))).body.access_token;
  assert.equal((await rpc(w.env, other, 'events/unsubscribe', { id })).body.result.resultType, 'complete');
  assert.deepEqual(await w.health(), degraded('subscription_lapsed'));
  assert.equal((await rpc(w.env, w.access, 'events/unsubscribe', { id })).body.result.resultType, 'complete');
  assert.deepEqual(await w.health(), OK);
});

test('unsubscribing a live event cannot hide another event’s lapse', async t => {
  const w = await bridge(t);
  await w.subscribe(ISSUES, MINUTE);
  const { id } = (await w.subscribe(THREADS)).body.result;
  await w.run();
  assert.deepEqual(await w.health(), degraded('subscription_lapsed'));
  await rpc(w.env, w.access, 'events/unsubscribe', { id });
  assert.deepEqual(await w.health(), degraded('subscription_lapsed'));
});

test('another live subscription for the same event cannot hide a lapse', async t => {
  const w = await bridge(t);
  const url = CALLBACK + '/short';
  await w.subscribe(ISSUES, MINUTE, url);
  await w.subscribe(ISSUES);
  await w.run();
  assert.deepEqual(await w.health(), degraded('subscription_lapsed'));
  await rpc(w.env, w.access, 'events/unsubscribe', {
    name: ISSUES, arguments: { target: 'kiwi', scope: [SCOPE[ISSUES]] }, delivery: { mode: 'webhook', url },
  });
  assert.deepEqual(await w.health(), OK);
});

test('a new sign-in only supersedes the same task when the old grant is still live', async t => {
  const w = await bridge(t);
  await w.subscribe(ISSUES, MINUTE);
  await w.run();
  await w.signIn();
  assert.ok((await w.subscribe(ISSUES, undefined, CALLBACK + '/other')).body.result.id);
  assert.deepEqual(await w.health(), degraded('subscription_lapsed'));
  assert.ok((await w.subscribe(ISSUES)).body.result.id);
  assert.deepEqual(await w.health(), OK);
});

for (const kind of ['tokens removed', 'grant mapping removed']) {
  test('only a verified replacement for the same event recovers a lapse with ' + kind, async t => {
    let verify = true;
    const w = await bridge(t, ({ json }) => verify ? Response.json({ challenge: json.challenge }) : new Response(null, { status: 403 }));
    const old = w.grant;
    await w.subscribe();
    await w.run();
    const table = kind === 'tokens removed' ? 'oauth_tokens' : 'oauth_grant_identities';
    w.env.DB.raw.prepare(`DELETE FROM ${table} WHERE grant_id = ?`).run(old);
    assert.deepEqual(await w.health(), degraded('subscription_lapsed'));
    await w.signIn();
    assert.ok((await w.subscribe(THREADS)).body.result.id);
    assert.deepEqual(await w.health(), degraded('subscription_lapsed'), 'a different event cannot retire the lapse');
    verify = false;
    assert.equal((await w.subscribe(ISSUES, undefined, CALLBACK + '/replacement')).body.error.data.reason, 'challenge_failed');
    assert.deepEqual(await w.health(), degraded('subscription_lapsed'), 'failed verification cannot retire the lapse');
    verify = true;
    assert.ok((await w.subscribe(ISSUES, undefined, CALLBACK + '/replacement')).body.result.id);
    assert.deepEqual(await w.health(), OK);
  });
}

test('callback verification without a stored subscription cannot retire a lapse', async t => {
  let revoke;
  const w = await bridge(t, ({ json }) => { revoke?.(); return Response.json({ challenge: json.challenge }); });
  await w.subscribe(ISSUES, MINUTE);
  await w.run();
  await w.signIn();
  revoke = () => w.env.DB.raw.prepare('DELETE FROM oauth_tokens WHERE grant_id = ?').run(w.grant);
  assert.ok((await w.subscribe(ISSUES)).body.error);
  assert.deepEqual(await w.health(), degraded('subscription_lapsed'));
});

test('dead subscriptions do not fill the cap before replacement verification', async t => {
  const w = await bridge(t);
  const old = w.grant;
  await w.run();
  for (const [i, name] of [ISSUES, THREADS, ISSUES, THREADS].entries()) {
    assert.ok((await w.subscribe(name, undefined, CALLBACK + '/' + i)).body.result.id);
  }
  w.env.DB.raw.prepare('DELETE FROM oauth_tokens WHERE grant_id = ?').run(old);
  await w.signIn();
  const before = w.seen.length;
  const replacement = await w.subscribe(ISSUES, undefined, CALLBACK + '/0');
  assert.equal(replacement.body.error?.data.reason, undefined);
  assert.ok(replacement.body.result.id);
  assert.equal(w.seen.length, before + 1);
  assert.equal(w.env.DB.raw.prepare('SELECT count(*) n FROM subscriptions').get().n, 1);
  assert.deepEqual(await w.health(), degraded('subscription_lapsed'), 'the unrelated event is still missing');
});

test('a same-task replacement recovers when the old subscription expires during verification', async t => {
  let advance;
  const w = await bridge(t, ({ json }) => { advance?.(); return Response.json({ challenge: json.challenge }); });
  await w.run();
  const old = (await w.subscribe(ISSUES, MINUTE)).body.result.id;
  await w.signIn();
  advance = () => w.wait(1);
  const replacement = (await w.subscribe()).body.result.id;
  assert.notEqual(replacement, old);
  await w.run();
  assert.deepEqual(await w.health(), OK, 'no second subscription is needed after cron resumes');
});

for (const sibling of [false, true]) {
  test('upgrade reports a retained expired subscription before and after cron resumes' + (sibling ? ' with a live sibling' : ''), async t => {
    const w = await bridge(t);
    await w.run();
    const early = (await w.subscribe(ISSUES, MINUTE, CALLBACK + '/early')).body.result;
    const last = sibling ? (await w.subscribe(ISSUES)).body.result : early;
    w.env.DB.raw.prepare("DELETE FROM state WHERE key GLOB 'renew_sub:*'").run();
    w.env.DB.raw.prepare('INSERT INTO state (key,value) VALUES (?,?)').run('renew_by:' + ISSUES, String(Date.parse(last.refreshBefore)));
    w.wait(sibling ? 2 : 63);
    const readState = () => w.env.DB.raw.prepare('SELECT * FROM state ORDER BY key').all();
    const before = readState();
    assert.deepEqual(await w.health(), sibling ? degraded('subscription_lapsed') : degraded('subscription_lapsed', 'schedule_stopped'));
    assert.deepEqual(readState(), before, 'the health read cannot backfill or mutate state');
    await w.run();
    assert.deepEqual(await w.health(), degraded('subscription_lapsed'), 'cron recovers the schedule, not the subscription');
  });
}

test('upgrade preserves attributable renewals and bounds orphaned legacy warnings', async t => {
  const w = await bridge(t);
  const { id, refreshBefore } = (await w.subscribe(ISSUES, MINUTE)).body.result;
  w.env.DB.raw.prepare("DELETE FROM state WHERE key != 'last_tick'").run();
  const old = w.env.DB.raw.prepare('INSERT INTO state (key,value) VALUES (?,?)');
  old.run('renew_by:' + ISSUES, String(Date.parse(refreshBefore)));
  await w.run();
  assert.deepEqual(await w.health(), degraded('subscription_lapsed'));
  await w.run(61);
  assert.deepEqual(await w.health(), degraded('subscription_lapsed'), 'the attributable lapse survives the upgrade grace period');
  await w.refresh();
  old.run('renew_by:' + THREADS, String(Date.now() - MINUTE));
  await rpc(w.env, w.access, 'events/unsubscribe', { id });
  assert.deepEqual(await w.health(), degraded('subscription_lapsed'), 'unattributable old state is not cleared by a different unsubscribe');
  await w.run(61);
  assert.deepEqual(await w.health(), OK, 'unattributable old state is not a permanent false alarm');
});

async function legacyOrphan(t, minutes) {
  const w = await bridge(t);
  const { id, refreshBefore } = (await w.subscribe(ISSUES, MINUTE)).body.result;
  w.wait(minutes);
  w.env.DB.raw.prepare('DELETE FROM subscriptions WHERE id = ?').run(id);
  w.env.DB.raw.prepare("DELETE FROM state WHERE key GLOB 'renew_sub:*'").run();
  w.env.DB.raw.prepare('INSERT INTO state (key,value) VALUES (?,?)').run('renew_by:' + ISSUES, String(Date.parse(refreshBefore)));
  await w.run();
  return w;
}

test('an aged-out legacy orphan does not return on subscribe, tick, or renewal', async t => {
  const w = await legacyOrphan(t, 62);
  assert.deepEqual(await w.health(), OK, 'the legacy warning has already aged out');
  await w.refresh();
  const { id } = (await w.subscribe(ISSUES)).body.result;
  assert.deepEqual(await w.health(), OK, 'the replacement must not revive the warning');
  await w.run();
  assert.deepEqual(await w.health(), OK);
  await w.run(58);
  assert.deepEqual(await w.health(), OK);
  assert.equal((await w.subscribe(ISSUES)).body.result.id, id);
  assert.deepEqual(await w.health(), OK);
});

test('re-subscribing cannot attribute a legacy orphan within its grace period', async t => {
  const w = await legacyOrphan(t, 2);
  assert.deepEqual(await w.health(), degraded('subscription_lapsed'));
  assert.ok((await w.subscribe(ISSUES)).body.result.id);
  assert.deepEqual(await w.health(), degraded('subscription_lapsed'), 'the old marker alone cannot identify a task or grant');
  await w.run(58);
  assert.deepEqual(await w.health(), OK, 'the warning ends at the grace cutoff while the new subscription is live');
});

test('a schedule that has stopped is reported, and clears when it runs again', async t => {
  const w = await bridge(t);
  await w.subscribe();
  await w.run();
  w.wait(4);
  assert.deepEqual(await w.health(), OK);
  w.wait(2);
  assert.deepEqual(await w.health(), degraded('schedule_stopped'));
  await w.run();
  assert.deepEqual(await w.health(), OK);
});

test('Capy refusing the key is reported by name after ten minutes, once, and clears when a scan succeeds', async t => {
  const w = await bridge(t);
  await w.subscribe();
  await w.run(2);
  w.capy.fail = () => new Response(null, { status: 401 });
  await w.run(8);
  assert.deepEqual(await w.health(), OK, 'a few failed minutes are not yet a problem');
  await w.run(12);
  assert.deepEqual(await w.health(), degraded('capy_unauthorized'));
  w.capy.fail = null;
  await w.run(12);
  assert.deepEqual(await w.health(), OK);
  assert.deepEqual(w.signals(), [['degraded', 'capy_unauthorized'], ['recovered']]);
});

test('scans that fail in a way nobody expected are reported after ten minutes, and clear with the next good scan', async t => {
  const w = await bridge(t);
  t.mock.method(console, 'error', () => {});
  await w.subscribe();
  await w.run(2);
  // Capy answers, but not with anything a scan can read.
  w.capy.fail = () => Response.json(null);
  await w.run(8);
  assert.deepEqual(await w.health(), OK, 'a few failed minutes are not yet a problem');
  await w.run(4);
  assert.deepEqual(await w.health(), degraded('scan_failed'));
  assert.equal((await w.tool('bridge_status')).last_scan.result, 'scan_failed');
  w.capy.fail = null;
  await w.run();
  assert.deepEqual(await w.health(), OK);
  assert.deepEqual(w.signals(), [['degraded', 'scan_failed'], ['recovered']]);
});

test('a wake that keeps getting no answer is reported from its third attempt, and clears when it lands', async t => {
  let answer = 500;
  const w = await bridge(t, record => record.json.type === 'verification' ? Response.json({ challenge: record.json.challenge }) : new Response(null, { status: answer }));
  const { id } = (await w.subscribe()).body.result;
  await w.queued(id, 'evt_1');
  await w.run(2);
  assert.deepEqual(await w.health(), OK, 'two attempts are ordinary retrying');
  await w.run(2);
  assert.deepEqual(await w.health(), degraded('deliveries_failing'));
  answer = 202;
  await w.run(6);
  assert.deepEqual(await w.health(), OK);
  assert.deepEqual(w.signals(), [['degraded', 'deliveries_failing'], ['recovered']]);
});

test('a wake the callback refuses outright is reported until a later wake is accepted', async t => {
  let answer = 410;
  const w = await bridge(t, record => record.json.type === 'verification' ? Response.json({ challenge: record.json.challenge }) : new Response(null, { status: answer }));
  const { id } = (await w.subscribe()).body.result;
  await w.queued(id, 'evt_1');
  await w.run();
  assert.deepEqual(await w.health(), degraded('deliveries_failing'));
  answer = 202;
  await w.queued(id, 'evt_2');
  await w.run(2);
  assert.deepEqual(await w.health(), OK);
});

test('a new sign-in cannot release old pending wakes; expired connection receipts are eventually dropped', async t => {
  let answer = 500;
  const w = await bridge(t, record => record.json.type === 'verification' ? Response.json({ challenge: record.json.challenge }) : new Response(null, { status: answer }));
  const state = id => ({ ...w.env.DB.raw.prepare('SELECT state, attempts FROM deliveries WHERE event_id = ?').get(id) });
  const posts = () => w.seen.filter(s => s.json.type !== 'verification').length;
  const { id } = (await w.subscribe()).body.result;
  await w.run(58);
  await w.queued(id, 'evt_kept');
  await w.run();
  assert.deepEqual([state('evt_kept'), posts()], [{ state: 'pending', attempts: 1 }, 1]);
  await w.run(10);
  assert.deepEqual([state('evt_kept'), posts()], [{ state: 'pending', attempts: 1 }, 1], 'held without calling out or using attempts while nobody is subscribed');
  answer = 202;
  await w.signIn();
  const replacement = (await w.subscribe()).body.result.id;
  assert.notEqual(replacement, id);
  await w.run();
  assert.deepEqual([state('evt_kept'), posts()], [{ state: 'pending', attempts: 1 }, 1], 'a new OAuth grant cannot inherit the old wake');
  await w.queued(replacement, 'evt_new');
  await w.run();
  assert.deepEqual([state('evt_new'), posts()], [{ state: 'delivered', attempts: 1 }, 2]);
  assert.equal(state('evt_kept').state, 'pending');
  await w.queued(replacement, 'evt_dropped');
  w.env.DB.raw.prepare("UPDATE deliveries SET next_at = next_at + 3600000 WHERE event_id = 'evt_dropped'").run();
  await w.run(61);
  w.wait(22 * 60);
  await w.run();
  assert.equal(state('evt_dropped').state, 'pending', 'not yet a day');
  await w.run(60);
  assert.deepEqual([state('evt_dropped'), posts()], [{ state: 'cancelled', attempts: 0 }, 2]);
});

test('a watched thread that has gone is reported until the watch is removed', async t => {
  const w = await bridge(t);
  w.capy.threads.jam_gone = { projectId: 'project_1', messages: [] };
  await w.subscribe(THREADS);
  await w.tool('bridge_thread_watch_add', { thread_id: 'jam_gone' });
  await w.run();
  delete w.capy.threads.jam_gone;
  await w.run();
  assert.deepEqual(await w.health(), degraded('watch_unreadable'));
  await w.tool('bridge_thread_watch_remove', { thread_id: 'jam_gone' });
  assert.deepEqual(await w.health(), OK);
});
