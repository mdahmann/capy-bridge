import test from 'node:test';
import assert from 'node:assert/strict';
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/server/validators/cf-worker';
import { environment } from './d1.mjs';
import { CALLBACK, fakeCapy, rpc, SECRET, tokens } from './helpers.mjs';
import { tick } from '../src/events.mjs';
import { definition, position } from '../src/threads.mjs';

const TAG = '<@user_agent>', THREAD = 'jam_thread1', EARLIER = { createdAt: '2026-01-01T00:00:00.000Z' };
const validPayload = new CfWorkerJsonSchemaValidator().getValidator(definition.payloadSchema);
const subscription = (name, scope) => ({ name, arguments: { target: 'kiwi', scope: [scope] }, delivery: { mode: 'webhook', url: CALLBACK + '/' + name, secret: SECRET } });

// A bridge with a stand-in Capy holding one thread. Each run() is the next minute's scheduled run.
async function bridge(t, paging = 'latest', respond) {
  const env = environment(), access = (await tokens(env)).body.access_token, { seen, capy } = fakeCapy(t, respond);
  const start = Date.now();
  let minute = 0, n = 0;
  capy.paging = paging;
  capy.threads[THREAD] = { projectId: 'project_1', messages: [] };
  const w = { env, capy, access,
    run: () => tick(env, start + ++minute * 60_000),
    wakes: () => seen.filter(s => s.json.type !== 'verification').map(s => s.json),
    tool: async (name, args = {}) => (await rpc(env, access, 'tools/call', { name: 'bridge_thread_watch_' + name, arguments: args })).body.result,
    subscribe: (name = 'capy.thread.mention', scope = 'capy:managed-threads') => rpc(env, access, 'events/subscribe', subscription(name, scope)),
    say(text, extra = {}, thread = THREAD) {
      const message = { id: 'msg' + String(++n).padStart(23, '0'), source: 'user', text, authorName: 'Morgan', createdAt: new Date(start + minute * 60_000 + 30_000).toISOString(), ...extra };
      capy.threads[thread].messages.push(message);
      return message;
    },
  };
  return w;
}

test('the watch tools add a thread the agent can read, list it and remove it', async t => {
  const w = await bridge(t);
  assert.deepEqual((await w.tool('list')).structuredContent, { limit: 16, watches: [] });
  const added = await w.tool('add', { thread_id: THREAD });
  assert.deepEqual(added.structuredContent.watches.map(x => [x.thread_id, x.project_id, x.status]), [[THREAD, 'project_1', 'starting']]);
  assert.deepEqual(w.capy.calls, ['/threads/' + THREAD], 'the thread and its project come from Capy');
  assert.equal((await w.tool('add', { thread_id: THREAD })).structuredContent.watches.length, 1, 'adding twice keeps one');
  const missing = await w.tool('add', { thread_id: 'jam_missing' });
  assert.deepEqual([missing.isError, missing.content[0].text], [true, 'capy_not_found']);
  assert.equal((await w.tool('add', { thread_id: 'not a thread id' })).isError, true);
  assert.deepEqual((await w.tool('remove', { thread_id: THREAD })).structuredContent.watches, []);
});

test('holds sixteen watches, and says so when a seventeenth is asked for', async t => {
  const w = await bridge(t);
  for (let n = 1; n <= 17; n++) w.capy.threads['jam_t' + n] = { projectId: 'project_1', messages: [] };
  for (let n = 1; n <= 16; n++) assert.equal((await w.tool('add', { thread_id: 'jam_t' + n })).isError, undefined);
  const full = await w.tool('add', { thread_id: 'jam_t17' });
  assert.deepEqual([full.isError, full.content[0].text], [true, 'watch_limit_reached']);
  assert.equal((await w.tool('list')).structuredContent.watches.length, 16);
});

test('without a Capy key a watch cannot be added', async t => {
  const w = await bridge(t);
  w.env.CAPY_API_KEY = '';
  const refused = await rpc(w.env, w.access, 'tools/call', { name: 'bridge_thread_watch_add', arguments: { thread_id: THREAD } });
  assert.deepEqual([refused.status, refused.body.error, w.capy.calls.length], [401, 'unauthorized', 0]);
});

for (const paging of ['latest', 'forward']) {
  test('a tag in a watched thread wakes the task once; what the thread already held does not (' + paging + ' paging)', async t => {
    const w = await bridge(t, paging);
    for (let n = 0; n < 120; n++) w.say(n % 7 ? 'earlier talk' : TAG + ' an old request', EARLIER);
    await w.subscribe();
    await w.tool('add', { thread_id: THREAD });
    await w.run(); await w.run();
    assert.equal(w.wakes().length, 0);
    assert.equal((await w.tool('list')).structuredContent.watches[0].status, 'watching');
    w.say('no tag here');
    const tagged = w.say('can you look at this ' + TAG);
    const reply = w.say('on it, ' + TAG + ' will follow up', { source: 'assistant' });
    for (let n = 0; n < 3; n++) await w.run();
    const [wake, ...more] = w.wakes();
    assert.equal(more.length, 0);
    assert.equal(validPayload(wake.data).valid, true);
    assert.match(wake.eventId, /^evt_[0-9a-f]{64}$/);
    assert.deepEqual([wake.name, wake.data.target, wake.data.projectId, wake.data.threadId], ['capy.thread.mention', 'kiwi', 'project_1', THREAD]);
    assert.deepEqual(wake.data.mentions, [
      { messageId: tagged.id, rootId: tagged.id, occurredAt: tagged.createdAt, match: 'text_tag', source: 'user' },
      { messageId: reply.id, rootId: reply.id, occurredAt: reply.createdAt, match: 'text_tag', source: 'assistant' },
    ]);
    assert.equal(JSON.stringify(wake).includes('look at this'), false, 'the message text is not sent');
  });
}

test('a long thread is caught up over several runs under forward paging, quietly, and a tag made meanwhile still wakes', async t => {
  const w = await bridge(t, 'forward');
  for (let n = 0; n < 450; n++) w.say('history ' + TAG, EARLIER);
  await w.subscribe();
  await w.tool('add', { thread_id: THREAD });
  await w.run();
  assert.equal((await w.tool('list')).structuredContent.watches[0].status, 'starting');
  const tagged = w.say(TAG + ' while still catching up');
  for (let n = 0; n < 3; n++) await w.run();
  assert.equal((await w.tool('list')).structuredContent.watches[0].status, 'watching');
  assert.deepEqual(w.wakes().flatMap(x => x.data.mentions.map(m => m.messageId)), [tagged.id]);
});

test('tags inside code, quotes and links do not count, and neither do tool messages', async t => {
  const w = await bridge(t);
  await w.subscribe();
  await w.tool('add', { thread_id: THREAD });
  await w.run();
  w.say('```\n' + TAG + '\n```');
  w.say('> ' + TAG + ' said earlier');
  w.say('the token `' + TAG + '` is how a tag is written');
  w.say('[' + TAG + '](https://example.com)');
  w.say(TAG + ' from a tool', { source: 'tool' });
  w.say('an unfinished fence\n```\n' + TAG);
  await w.run();
  assert.equal(w.wakes().length, 0);
});

test('a tag anywhere inside a link does not count, however the link is written; a tag beside one does', async t => {
  const w = await bridge(t);
  await w.subscribe();
  await w.tool('add', { thread_id: THREAD });
  await w.run();
  for (const link of [
    '[see [the note] ' + TAG + '](https://example.com)',
    '[a \\] bracket ' + TAG + '](https://example.com)',
    '[[' + TAG + '](https://example.com)',
    '![' + TAG + '](https://example.com/a.png)',
    '[page](https://example.com/a_(b)?who=' + TAG + ')',
    '[page](https://example.com/a_(' + TAG + '))',
    '[page](/a\\)' + TAG + ')',
    '[page](/a(b ' + TAG + ')',
    '[page](</a b> "' + TAG + '")',
    '[' + TAG + '](https://example.com/a_(b))',
    '[one](/1) and [two [' + TAG + ']](/2(x))',
  ]) w.say(link);
  await w.run();
  assert.equal(w.wakes().length, 0);
  const beside = [
    '[note] ' + TAG + ' (see above)',
    '[page](https://example.com/a_(b)) ' + TAG,
    TAG + ' [page](/a\\)b) and [x',
    '(' + TAG + ') [page](/a)',
  ].map(text => w.say(text).id);
  for (let n = 0; n < 3; n++) await w.run();
  assert.deepEqual(w.wakes().flatMap(x => x.data.mentions.map(m => m.messageId)), beside);
});

test('an edit that adds a tag wakes, naming the message it replaces; editing a message that already woke does not', async t => {
  const w = await bridge(t);
  await w.subscribe();
  await w.tool('add', { thread_id: THREAD });
  await w.run();
  const plain = w.say('first wording');
  await w.run();
  const edit = w.say('second wording ' + TAG, { editOf: plain.id });
  await w.run();
  w.say('third wording ' + TAG, { editOf: plain.id });
  await w.run(); await w.run();
  assert.deepEqual(w.wakes().flatMap(x => x.data.mentions.map(m => [m.messageId, m.rootId])), [[edit.id, plain.id]]);
});

test('every tag is reported when more than one event can hold arrive before the first read', async t => {
  const w = await bridge(t, 'forward');
  await w.subscribe();
  await w.tool('add', { thread_id: THREAD });
  const tagged = [];
  for (let n = 0; n < 120; n++) tagged.push(w.say(TAG + ' request ' + n).id);
  await w.run(); await w.run();
  assert.deepEqual(w.wakes().map(x => [x.data.mentions.length, validPayload(x.data).valid]), [[50, true], [50, true], [20, true]]);
  assert.deepEqual(w.wakes().flatMap(x => x.data.mentions.map(m => m.messageId)), tagged);
  assert.equal(new Set(w.wakes().map(x => x.eventId)).size, 3);
});

test('a tag already reported is not reported again when the message it edited is read again', async t => {
  const w = await bridge(t);
  await w.subscribe();
  await w.tool('add', { thread_id: THREAD });
  await w.run();
  const plain = w.say('first wording');
  await w.run();
  const edit = w.say('second wording ' + TAG, { editOf: plain.id });
  await w.run();
  const fresh = w.say(TAG + ' something new');
  await w.run(); await w.run();
  assert.deepEqual(w.wakes().map(x => x.data.mentions.map(m => [m.messageId, m.rootId])), [[[edit.id, plain.id]], [[fresh.id, fresh.id]]]);
});

for (const again of [false, true]) {
  test('a watch removed' + (again ? ' and added again' : '') + ' while its thread is being read gets nothing from that read', async t => {
    const w = await bridge(t);
    await w.subscribe();
    await w.tool('add', { thread_id: THREAD });
    await w.run();
    w.say(TAG + ' as the watch is removed');
    w.capy.fail = async url => {
      if (!url.pathname.endsWith('/messages')) return null;
      w.capy.fail = null;
      await w.tool('remove', { thread_id: THREAD });
      if (again) await w.tool('add', { thread_id: THREAD });
      return null;
    };
    await w.run();
    assert.equal(w.wakes().length, 0);
    assert.equal(w.env.DB.raw.prepare('SELECT count(*) AS n FROM deliveries').get().n, 0);
    assert.deepEqual((await w.tool('list')).structuredContent.watches.map(x => x.status), again ? ['starting'] : [], 'a watch added again starts from nothing');
  });
}

test('a wake still waiting to be sent when its watch is removed is cancelled, not sent', async t => {
  const w = await bridge(t, 'latest', record => record.json.type === 'verification' ? Response.json({ challenge: record.json.challenge }) : new Response(null, { status: 503 }));
  await w.subscribe();
  await w.tool('add', { thread_id: THREAD });
  await w.run();
  w.say(TAG + ' just before the watch is removed');
  await w.run();
  assert.equal(w.wakes().length, 1, 'tried once, and ChatGPT was not answering');
  await w.tool('remove', { thread_id: THREAD });
  for (let n = 0; n < 4; n++) await w.run();
  assert.equal(w.wakes().length, 1);
  assert.deepEqual(w.env.DB.raw.prepare('SELECT state, attempts FROM deliveries').all().map(row => [row.state, row.attempts]), [['cancelled', 1]]);
});

test('a watch removed just as its wake is about to be sent stops the wake', async t => {
  const w = await bridge(t);
  await w.subscribe();
  await w.tool('add', { thread_id: THREAD });
  await w.run();
  w.say(TAG + ' as the wake is picked up');
  const prepare = w.env.DB.prepare;
  w.env.DB.prepare = sql => {
    if (sql.startsWith('SELECT event_id, sub FROM deliveries')) w.env.DB.raw.prepare('DELETE FROM watches').run();
    return prepare(sql);
  };
  await w.run();
  w.env.DB.prepare = prepare;
  await w.run();
  assert.equal(w.wakes().length, 0);
  assert.deepEqual(w.env.DB.raw.prepare('SELECT state, attempts FROM deliveries').all().map(row => [row.state, row.attempts]), [['cancelled', 0]]);
});

test('a watch removed after its wake was claimed stops the wake without consuming a delivery attempt', async t => {
  const w = await bridge(t);
  await w.subscribe();
  await w.tool('add', { thread_id: THREAD });
  await w.run();
  w.say(TAG + ' as the wake is claimed');
  const prepare = w.env.DB.prepare;
  w.env.DB.prepare = sql => {
    if (sql.startsWith('SELECT callback, secret FROM subscriptions')) w.env.DB.raw.prepare('DELETE FROM watches').run();
    return prepare(sql);
  };
  await w.run();
  w.env.DB.prepare = prepare;
  await w.run();
  assert.equal(w.wakes().length, 0);
  assert.deepEqual(w.env.DB.raw.prepare('SELECT state, attempts FROM deliveries').all().map(row => [row.state, row.attempts]), [['cancelled', 0]]);
});

test('threads are read only for a thread subscription, and issues only for an issue subscription', async t => {
  const w = await bridge(t);
  await w.tool('add', { thread_id: THREAD });
  w.capy.calls.length = 0;
  await w.run();
  assert.equal(w.capy.calls.length, 0);
  await w.subscribe('capy.issue.activity', 'capy:accessible-projects');
  await w.run();
  assert.equal(w.capy.calls.some(c => c.startsWith('/threads')), false);
  await w.env.DB.prepare('DELETE FROM subscriptions').run();
  await w.subscribe();
  w.capy.calls.length = 0;
  await w.run();
  assert.deepEqual(w.capy.calls, ['/threads/' + THREAD + '/messages?limit=50']);
});

test('a thread that has gone is marked in the list and does not hold up the others', async t => {
  const w = await bridge(t);
  w.capy.threads.jam_other = { projectId: 'project_2', messages: [] };
  await w.subscribe();
  await w.tool('add', { thread_id: THREAD });
  await w.tool('add', { thread_id: 'jam_other' });
  await w.run();
  delete w.capy.threads[THREAD];
  const tagged = w.say(TAG + ' in the other thread', {}, 'jam_other');
  await w.run(); await w.run();
  assert.deepEqual((await w.tool('list')).structuredContent.watches.map(x => [x.thread_id, x.status]), [[THREAD, 'capy_not_found'], ['jam_other', 'watching']]);
  assert.deepEqual(w.wakes().map(x => [x.data.threadId, x.data.projectId, x.data.mentions[0].messageId]), [['jam_other', 'project_2', tagged.id]]);
});

test('a thread scan that lost its lease records nothing and queues nothing', async t => {
  const w = await bridge(t);
  await w.subscribe();
  await w.tool('add', { thread_id: THREAD });
  await w.run();
  w.say(TAG + ' while the lease changes hands');
  w.capy.fail = url => { if (url.pathname.endsWith('/messages')) w.env.DB.raw.prepare("UPDATE state SET value = '9999999999999' WHERE key = 'scan_lease'").run(); return null; };
  await w.run();
  assert.equal(w.wakes().length, 0);
  w.capy.fail = null;
  w.env.DB.raw.prepare("UPDATE state SET value = '0' WHERE key = 'scan_lease'").run();
  await w.run(); await w.run();
  assert.equal(w.wakes().length, 1);
});

// A long thread whose ids begin with their time, as Capy's do: 900 old messages, then a watch.
async function long(t, respond) {
  const w = await bridge(t, 'forward', respond), old = Date.now() - 24 * 60 * 60_000;
  w.at = (ms, n) => position(ms).slice(0, 10) + String(n).padStart(16, '0');
  for (let n = 0; n < 900; n++) w.say(n === 450 ? TAG + ' long ago' : 'history ' + n, { id: w.at(old + n * 1000, n * 2), createdAt: new Date(old + n * 1000).toISOString() });
  await w.subscribe();
  await w.tool('add', { thread_id: THREAD });
  w.old = old;
  w.status = async () => (await w.tool('list')).structuredContent.watches[0].status;
  w.found = () => w.wakes().flatMap(e => e.data.mentions.map(m => m.messageId));
  return w;
}

test('a tag made while a long thread is still being caught up wakes on the next run, and once', async t => {
  const w = await long(t);
  const fresh = w.say(TAG + ' after the watch began', { id: w.at(Date.now() + 30_000, 1) });
  await w.run();
  assert.deepEqual([w.found(), await w.status()], [[fresh.id], 'starting'], 'found at once, with the history still unread');
  for (let n = 0; n < 6; n++) await w.run();
  assert.deepEqual([w.found(), await w.status()], [[fresh.id], 'watching'], 'and not again when the history reaches it');
});

test('a new message filed among the old ones is still found, by the read that goes through everything in order', async t => {
  const w = await long(t);
  // Its id says a day ago, its time says now: looking at the last few minutes cannot see it.
  const filedEarly = { id: w.at(w.old + 600_000, 1201), source: 'user', text: TAG + ' filed early', authorName: 'Morgan', createdAt: new Date(Date.now() + 1000).toISOString() };
  w.capy.threads[THREAD].messages.splice(601, 0, filedEarly);
  await w.run();
  assert.deepEqual(w.found(), []);
  for (let n = 0; n < 6; n++) await w.run();
  assert.deepEqual([w.found(), await w.status()], [[filedEarly.id], 'watching']);
});

for (const status of [400, 422]) {
  test('if Capy refuses to read from a time (' + status + '), the scan carries on and the tag is found when the history reaches it', async t => {
    const w = await long(t);
    w.capy.fail = url => /0{16}$/.test(url.searchParams.get('after') ?? '') ? new Response('{}', { status }) : null;
    const fresh = w.say(TAG + ' after the watch began', { id: w.at(Date.now() + 30_000, 1) });
    await w.run();
    assert.deepEqual([w.found(), await w.status()], [[], 'starting']);
    assert.match(JSON.parse((await w.env.DB.prepare("SELECT value FROM state WHERE key = 'last_scan'").first()).value).result, /^ok/);
    for (let n = 0; n < 6; n++) await w.run();
    assert.deepEqual([w.found(), await w.status()], [[fresh.id], 'watching']);
  });
}

for (const filler of ['[', '[](', '[[](', '\\[', '`', 'http://[', '](']) {
  test('a 1 MB message of ' + filler + ' is passed over at once, and a 60 KB one is read at once with its tag still counted', async t => {
    const w = await bridge(t);
    await w.subscribe();
    await w.tool('add', { thread_id: THREAD });
    await w.run();
    const timed = async () => { const start = performance.now(); await w.run(); return performance.now() - start; };
    w.say(filler.repeat(Math.ceil(1_000_000 / filler.length)) + ' ' + TAG);
    assert.ok(await timed() < 500);
    assert.equal(w.wakes().length, 0, 'a message over 64 KB is not looked at');
    const near = w.say(filler.repeat(Math.floor(60_000 / filler.length)) + ' ' + TAG), plain = w.say('plain ' + TAG);
    assert.ok(await timed() < 500);
    assert.deepEqual(w.wakes().flatMap(e => e.data.mentions.map(m => m.messageId)), [near.id, plain.id]);
  });
}

test('a thread whose read fails is marked read first, so the next run reads the others before it', async t => {
  const w = await bridge(t);
  w.capy.threads.jam_other = { projectId: 'project_1', messages: [] };
  await w.subscribe();
  await w.tool('add', { thread_id: THREAD });
  await w.tool('add', { thread_id: 'jam_other' });
  await w.run();
  w.capy.fail = url => url.pathname.endsWith('/' + THREAD + '/messages') ? new Response('{}', { status: 500 }) : null;
  const tagged = w.say(TAG + ' in the other thread', {}, 'jam_other');
  await w.run(); await w.run();
  assert.deepEqual(w.wakes().map(x => [x.data.threadId, x.data.mentions[0].messageId]), [['jam_other', tagged.id]]);
});
