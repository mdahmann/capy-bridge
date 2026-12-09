import test from 'node:test';
import assert from 'node:assert/strict';
import { environment } from './d1.mjs';
import { call, CALLBACK, expectedSignature, fakeChatGPT, rpc, SECRET, tokens } from './helpers.mjs';
import { tick } from '../src/events.mjs';
import { queue } from '../src/deliveries.mjs';

const NAME = 'capy.issue.activity', ARGS = { target: 'kiwi', scope: ['capy:accessible-projects'] };
const subscription = (overrides = {}) => ({ name: NAME, arguments: ARGS, delivery: { mode: 'webhook', url: CALLBACK, secret: SECRET }, ...overrides });
const at = url => subscription({ delivery: { mode: 'webhook', url, secret: SECRET } });
// These tests exercise subscriptions and sending with a valid principal. Pause only Capy scanning;
// removing its credential would now correctly refuse OAuth approval and authenticated requests.
async function connected() {
  const env = environment();
  env.DB.raw.prepare("INSERT INTO state (key,value) VALUES ('capy_pause_until',?)").run(String(Number.MAX_SAFE_INTEGER));
  return { env, access: (await tokens(env)).body.access_token };
}
const count = (env, table, where = '1') => env.DB.raw.prepare('SELECT count(*) AS n FROM ' + table + ' WHERE ' + where).get().n;
const events = seen => seen.filter(s => s.json.type !== 'verification');
// Queues an event as a scan holding the lease would.
const queued = (env, sub, id, now, source = 'issue_1') => env.DB.batch([
  env.DB.prepare("INSERT OR REPLACE INTO state (key, value) VALUES ('scan_lease', 'held-by-test')"),
  ...queue(env, { eventId: id, name: NAME, timestamp: new Date(now).toISOString(), data: { projectId: 'project_fixture' }, cursor: null }, source, [sub], now, 'held-by-test')]);
const delivery = (env, id) => ({ ...env.DB.raw.prepare('SELECT state, status, attempts FROM deliveries WHERE event_id = ?').get(id) });
// Stops the clock, for tests that count whole minutes between attempts: a retry waits from the moment the
// attempt ended, and the few real milliseconds a test takes would otherwise push it past the next minute.
const stopClock = t => { const at = Date.now(); t.mock.method(Date, 'now', () => at); return at; };
const verifying = respond => record => record.json.type === 'verification' ? Response.json({ challenge: record.json.challenge }) : respond(record);

test('lists two events and the bridge\'s own four tools first, and advertises events', async () => {
  const { env, access } = await connected();
  const discover = await rpc(env, access, 'server/discover');
  assert.deepEqual(discover.body.result.capabilities, { tools: { listChanged: false }, events: {} });
  const listed = (await rpc(env, access, 'events/list')).body.result.events;
  assert.deepEqual(listed.map(e => [e.name, e.delivery]), [[NAME, ['webhook']], ['capy.thread.mention', ['webhook']]]);
  assert.equal(listed[0].payloadSchema.properties.changes.items.properties.name.enum.includes('capy.issue.mentioned'), true);
  assert.deepEqual((await rpc(env, access, 'tools/list')).body.result.tools.map(t => t.name).slice(0, 4),
    ['bridge_status', 'bridge_thread_watch_list', 'bridge_thread_watch_add', 'bridge_thread_watch_remove']);
});

test('subscribing verifies the callback with a signed challenge before storing anything', async t => {
  const { env, access } = await connected();
  const seen = fakeChatGPT(t);
  const { body } = await rpc(env, access, 'events/subscribe', subscription());
  assert.match(body.result.id, /^sub_[0-9a-f]{40}$/);
  assert.deepEqual([body.result.cursor, body.result.truncated], [null, false]);
  assert.ok(Date.parse(body.result.refreshBefore) > Date.now());
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, CALLBACK);
  assert.equal(seen[0].headers['webhook-signature'], expectedSignature(SECRET, seen[0].headers['webhook-id'], seen[0].headers['webhook-timestamp'], seen[0].body));
  assert.equal(seen[0].headers['X-MCP-Subscription-Id'], body.result.id);
  const stored = env.DB.raw.prepare('SELECT * FROM subscriptions').all();
  assert.equal(stored.length, 1);
  assert.equal(JSON.stringify(stored).includes(SECRET), false);
});

test('a failed challenge stores nothing and names the reason', async t => {
  const { env, access } = await connected();
  fakeChatGPT(t, () => Response.json({ challenge: 'wrong' }));
  const { body } = await rpc(env, access, 'events/subscribe', subscription());
  assert.deepEqual([body.error.code, body.error.data.reason], [-32015, 'challenge_failed']);
  assert.equal(count(env, 'subscriptions'), 0);
});

test('an oversized challenge reply is rejected even when its prefix echoes the challenge', async t => {
  const { env, access } = await connected();
  fakeChatGPT(t, record => new Response(JSON.stringify({ challenge: record.json.challenge }) + ' '.repeat(4096)));
  const { body } = await rpc(env, access, 'events/subscribe', subscription());
  assert.deepEqual([body.error.code, body.error.data.reason], [-32015, 'challenge_failed']);
  assert.equal(count(env, 'subscriptions'), 0);
});

test('refuses callbacks outside ChatGPT, bad secrets, other events, other agents and other scopes without calling out', async t => {
  const { env, access } = await connected();
  const seen = fakeChatGPT(t);
  const cases = [
    [at('https://evil.example/cb'), 'callback_destination_blocked'],
    [at('https://connectors.api.openai.com.evil.example/cb'), 'callback_destination_blocked'],
    [at('http://connectors.api.openai.com/cb'), 'callback_destination_blocked'],
    [subscription({ delivery: { mode: 'webhook', url: CALLBACK, secret: 'whsec_c2hvcnQ=' } }), 'invalid_signing_secret'],
    [subscription({ name: 'capy.proof.tick' }), 'unknown_event'],
    [subscription({ arguments: { target: 'kiwi' } }), 'invalid_subscription_arguments'],
    [subscription({ arguments: { target: 'tundra', scope: ARGS.scope } }), 'unknown_target'],
    [subscription({ arguments: { target: 'kiwi', scope: ['project_1'] } }), 'unsupported_scope'],
    [subscription({ arguments: { target: 'kiwi', scope: ['capy:managed-threads'] } }), 'unsupported_scope'],
    [subscription({ name: 'capy.thread.mention' }), 'unsupported_scope'],
    [subscription({ name: 'constructor' }), 'unknown_event'],
    [subscription({ arguments: { target: 'kiwi', scope: [ARGS.scope[0], 'project_1'] } }), 'unsupported_scope'],
  ];
  for (const [params, reason] of cases) assert.equal((await rpc(env, access, 'events/subscribe', params)).body.error.data.reason, reason);
  assert.equal(seen.length, 0);
});

test('a repeat of the same request renews the subscription; a fifth different one is refused', async t => {
  const { env, access } = await connected();
  fakeChatGPT(t);
  const first = (await rpc(env, access, 'events/subscribe', subscription())).body.result;
  await env.DB.prepare('UPDATE subscriptions SET expires_at = expires_at - 1000').run();
  const renewed = (await rpc(env, access, 'events/subscribe', subscription())).body.result;
  assert.equal(renewed.id, first.id);
  assert.ok(Date.parse(renewed.refreshBefore) > env.DB.raw.prepare('SELECT expires_at FROM subscriptions').get().expires_at - 1);
  assert.equal(count(env, 'subscriptions'), 1);
  for (const n of [2, 3, 4]) assert.ok((await rpc(env, access, 'events/subscribe', at(CALLBACK + n))).body.result);
  assert.equal((await rpc(env, access, 'events/subscribe', at(CALLBACK + 5))).body.error.data.reason, 'admission_cap_reached');
  assert.ok((await rpc(env, access, 'events/subscribe', subscription())).body.result, 'one already held can still renew');
  assert.equal(count(env, 'subscriptions'), 4);
});

test('different subscriptions racing each other never exceed the cap', async t => {
  const { env, access } = await connected();
  fakeChatGPT(t);
  const results = await Promise.all([1, 2, 3, 4, 5, 6, 7].map(n => rpc(env, access, 'events/subscribe', at(CALLBACK + n))));
  assert.equal(results.filter(r => r.body.result).length, 4);
  assert.equal(count(env, 'subscriptions'), 4);
});

test('a second approved sign-in cannot see, remove, or inherit the first one\'s subscription', async t => {
  const { env, access } = await connected();
  fakeChatGPT(t);
  const { id } = (await rpc(env, access, 'events/subscribe', subscription())).body.result;
  const other = (await tokens(env, 'q'.repeat(50))).body.access_token;
  await rpc(env, other, 'events/unsubscribe', { id });
  assert.equal(count(env, 'subscriptions'), 1);
  const seenByOther = async () => (await rpc(env, other, 'tools/call', { name: 'bridge_status', arguments: {} })).body.result.structuredContent.active_subscriptions;
  assert.equal(await seenByOther(), 0);
  assert.notEqual((await rpc(env, other, 'events/subscribe', subscription())).body.result.id, id);
  assert.deepEqual([count(env, 'subscriptions'), await seenByOther()], [2, 1]);
});

test('unsubscribing by id or by the original request removes the subscription', async t => {
  const { env, access } = await connected();
  fakeChatGPT(t);
  const { id } = (await rpc(env, access, 'events/subscribe', subscription())).body.result;
  assert.deepEqual((await rpc(env, access, 'events/unsubscribe', { id })).body.result.resultType, 'complete');
  assert.equal(count(env, 'subscriptions'), 0);
  await rpc(env, access, 'events/subscribe', subscription());
  await rpc(env, access, 'events/unsubscribe', { name: NAME, arguments: ARGS, delivery: { mode: 'webhook', url: CALLBACK } });
  assert.equal(count(env, 'subscriptions'), 0);
});

test('a queued event is posted once, signed, and not again', async t => {
  const { env, access } = await connected();
  const seen = fakeChatGPT(t);
  const { id } = (await rpc(env, access, 'events/subscribe', subscription())).body.result;
  const start = Date.now();
  await queued(env, id, 'evt_one', start);
  await queued(env, id, 'evt_one', start);
  for (let minute = 1; minute <= 5; minute++) await tick(env, start + minute * 60_000);
  const [sent, ...more] = events(seen);
  assert.equal(more.length, 0);
  assert.deepEqual(Object.keys(sent.json).sort(), ['cursor', 'data', 'eventId', 'name', 'timestamp']);
  assert.deepEqual([sent.url, sent.headers['webhook-id'], sent.headers['X-MCP-Subscription-Id']], [CALLBACK, 'evt_one', id]);
  assert.equal(sent.headers['webhook-signature'], expectedSignature(SECRET, 'evt_one', sent.headers['webhook-timestamp'], sent.body));
  assert.deepEqual(delivery(env, 'evt_one'), { state: 'delivered', status: 202, attempts: 1 });
});

test('a delivery that gets no answer or a server error is retried with growing waits until it lands', async t => {
  const { env, access } = await connected();
  const answers = [() => new Response(null, { status: 503 }), () => { throw new Error('connection reset'); }, () => new Response(null, { status: 429 }), () => new Response(null, { status: 200 })];
  const seen = fakeChatGPT(t, verifying(() => answers.shift()()));
  const { id } = (await rpc(env, access, 'events/subscribe', subscription())).body.result;
  const start = stopClock(t), attemptsAt = [];
  await queued(env, id, 'evt_retry', start);
  for (let minute = 1; minute <= 12; minute++) {
    await tick(env, start + minute * 60_000);
    attemptsAt.push(events(seen).length);
  }
  // Sent at minute 1, again 1 minute later, then 2 minutes later, then 5 minutes later.
  assert.deepEqual(attemptsAt, [1, 2, 2, 3, 3, 3, 3, 3, 4, 4, 4, 4]);
  assert.deepEqual(delivery(env, 'evt_retry'), { state: 'delivered', status: 200, attempts: 4 });
});

test('gives up after six attempts; a plain refusal is final at once', async t => {
  for (const [code, state, attempts] of [[503, 'failed', 6], [410, 'refused', 1], [302, 'refused', 1]]) {
    const { env, access } = await connected();
    const seen = fakeChatGPT(t, verifying(() => new Response(null, { status: code })));
    const { id } = (await rpc(env, access, 'events/subscribe', subscription())).body.result;
    const start = stopClock(t);
    // The last retry comes 84 minutes in, so the subscription is kept alive as ChatGPT's renewals would keep it.
    await env.DB.prepare('UPDATE subscriptions SET expires_at = ?').bind(start + 3 * 60 * 60_000).run();
    await queued(env, id, 'evt_x', start);
    for (let minute = 1; minute <= 120; minute++) await tick(env, start + minute * 60_000);
    assert.equal(events(seen).length, attempts, String(code));
    assert.deepEqual(delivery(env, 'evt_x'), { state, status: code, attempts });
    t.mock.restoreAll();
  }
});

test('a row another run deferred while this run was busy is not sent early, and waits by its current attempt count', async t => {
  const { env, access } = await connected();
  const start = stopClock(t), raw = sql => env.DB.raw.prepare(sql);
  const seen = fakeChatGPT(t, verifying(record => {
    // While evt_1 is being posted, another run fails evt_2 and defers it, and counts two failed attempts on evt_3.
    if (record.json.eventId === 'evt_1') {
      raw("UPDATE deliveries SET attempts = 1, next_at = ? WHERE event_id = 'evt_2'").run(start + 30 * 60_000);
      raw("UPDATE deliveries SET attempts = 2 WHERE event_id = 'evt_3'").run();
    }
    return new Response(null, { status: record.json.eventId === 'evt_3' ? 503 : 202 });
  }));
  const { id } = (await rpc(env, access, 'events/subscribe', subscription())).body.result;
  for (const n of [1, 2, 3]) await queued(env, id, 'evt_' + n, start + n);
  await tick(env, start + 60_000);
  assert.deepEqual(events(seen).map(s => s.json.eventId), ['evt_1', 'evt_3']);
  assert.deepEqual(delivery(env, 'evt_2'), { state: 'pending', status: null, attempts: 1 });
  assert.deepEqual(delivery(env, 'evt_3'), { state: 'pending', status: 503, attempts: 3 });
  assert.equal(raw("SELECT next_at FROM deliveries WHERE event_id = 'evt_3'").get().next_at, start + 60_000 + 5 * 60_000, 'third failure waits five minutes');
});

test('a long run stamps each send with the time it happens, so a later run does not resend one still in flight', async t => {
  const { env, access } = await connected();
  const base = Date.now(), start = base + 60_000;
  let passed = 0;
  t.mock.method(Date, 'now', () => base + passed);
  // Every callback takes ten seconds. Two and a half minutes into the first run, while its fifteenth post is
  // still in flight, a second run starts and finishes.
  const seen = fakeChatGPT(t, verifying(async record => {
    passed += 10_000;
    if (passed === 150_000) await tick(env, start + passed);
    return new Response(null, { status: record.json.eventId === 'evt_18' ? 503 : 202 });
  }));
  const { id } = (await rpc(env, access, 'events/subscribe', subscription())).body.result;
  for (let n = 1; n <= 18; n++) await queued(env, id, 'evt_' + n, start - 1000 + n, 'issue_' + n);
  await tick(env, start);
  const sent = events(seen).map(s => s.json.eventId);
  assert.equal(sent.length, 18);
  assert.equal(new Set(sent).size, 18, 'each event is posted once');
  assert.equal(count(env, 'deliveries', "state = 'delivered'"), 17);
  const last = env.DB.raw.prepare("SELECT state, next_at, updated_at FROM deliveries WHERE event_id = 'evt_18'").get();
  assert.deepEqual({ ...last }, { state: 'pending', next_at: start + 180_000 + 60_000, updated_at: start + 180_000 }, 'the retry wait runs from when the attempt ended, three minutes in');
  assert.equal(Number(events(seen)[17].headers['webhook-timestamp']) > Math.floor(start / 1000) + 100, true, 'signed with the time of sending');
});

test('a run that died while sending is picked up again after two minutes', async t => {
  const { env, access } = await connected();
  const seen = fakeChatGPT(t);
  const { id } = (await rpc(env, access, 'events/subscribe', subscription())).body.result;
  const start = Date.now();
  await queued(env, id, 'evt_stuck', start);
  await env.DB.prepare("UPDATE deliveries SET state = 'sending', attempts = 1, updated_at = ?").bind(start).run();
  await tick(env, start + 60_000);
  assert.equal(events(seen).length, 0, 'still within the two-minute allowance');
  await tick(env, start + 3 * 60_000);
  assert.equal(events(seen).length, 1);
  assert.deepEqual(delivery(env, 'evt_stuck'), { state: 'delivered', status: 202, attempts: 2 });
});

test('an event whose subscription is gone is cancelled without calling out', async t => {
  const { env, access } = await connected();
  const seen = fakeChatGPT(t);
  const { id } = (await rpc(env, access, 'events/subscribe', subscription())).body.result;
  const start = Date.now();
  await queued(env, id, 'evt_gone', start);
  await rpc(env, access, 'events/unsubscribe', { id });
  await tick(env, start + 60_000);
  assert.equal(events(seen).length, 0);
  assert.equal(delivery(env, 'evt_gone').state, 'cancelled');
});

test('one issue can cause twelve wakes an hour; the rest are dropped until the hour has passed', async t => {
  const { env, access } = await connected();
  fakeChatGPT(t);
  const { id } = (await rpc(env, access, 'events/subscribe', subscription())).body.result;
  const start = Date.now();
  for (let n = 1; n <= 15; n++) await queued(env, id, 'evt_a' + n, start + n * 1000, 'issue_1');
  assert.equal(count(env, 'deliveries'), 12);
  await queued(env, id, 'evt_b', start + 20_000, 'issue_2');
  assert.equal(count(env, 'deliveries', "source = 'issue_2'"), 1, 'another issue is not affected');
  await queued(env, id, 'evt_later', start + 62 * 60_000, 'issue_1');
  assert.equal(count(env, 'deliveries', "event_id = 'evt_later'"), 1);
});

test('the schedule clears expired subscriptions, sign-ins, tokens and old delivery records', async t => {
  const { env, access } = await connected();
  fakeChatGPT(t);
  const { id } = (await rpc(env, access, 'events/subscribe', subscription())).body.result;
  const now = Date.now();
  await queued(env, id, 'evt_old', now);
  await tick(env, now + 60_000);
  assert.equal(count(env, 'deliveries', "state = 'delivered'"), 1);
  await tick(env, now + 31 * 24 * 60 * 60_000);
  for (const table of ['subscriptions', 'oauth_tokens', 'oauth_requests', 'deliveries']) assert.equal(count(env, table), 0, table);
});

test('logs how each MCP request was answered, using only fixed labels, numbers and fingerprints', async t => {
  const { env, access } = await connected();
  fakeChatGPT(t);
  const lines = [];
  t.mock.method(console, 'log', line => lines.push(line));
  await rpc(env, access, 'tools/list');
  await rpc(env, access, 'events/subscribe', subscription({ name: 'capy.proof.tick' }));
  await rpc(env, access, 'events/subscribe', subscription());
  const leak = 'whsec_' + 'S'.repeat(40);
  await call(env, '/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + access, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2026-07-28', 'mcp-method': leak },
    body: JSON.stringify({ jsonrpc: '2.0', id: leak, method: leak, params: {} }) });
  const rows = lines.map(l => JSON.parse(l)).filter(r => r.event === 'mcp');
  assert.deepEqual(rows.slice(0, 3).map(r => [r.method, r.content_type, r.answered, r.error_code ?? null, r.error_reason ?? null]), [
    ['tools/list', 'json', 'result', null, null],
    ['events/subscribe', 'json', 'error', -32602, 'unknown_event'],
    ['events/subscribe', 'json', 'result', null, null],
  ]);
  for (const r of rows.slice(0, 3)) { assert.match(r.request_id, /^[0-9a-f]{12}$/); assert.equal(r.request_id, r.response_id); }
  assert.equal(rows[3].method, 'other');
  for (const secret of [access, SECRET, CALLBACK, leak]) assert.equal(lines.join('\n').includes(secret), false);
});
