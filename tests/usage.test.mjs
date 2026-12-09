import test from 'node:test';
import assert from 'node:assert/strict';
import { usageTools, USAGE_LIMITS } from '../src/usage.mjs';
import { database } from './d1.mjs';

const NOW = Date.parse('2026-12-07T00:30:00.000Z'), HOUR = 3_600_000, DAY = 86_400_000;
const WINDOW = { from: '2026-12-01T00:00:00.000Z', to: '2026-12-06T00:00:00.000Z' };
const GRANT = 'grant_usage_test';
let sequence = 0;
const scope = projectIds => ({ mode: 'projects', projectIds });
const envFor = configured => ({ CAPY_USAGE_ENABLED: 'true', CAPY_API_KEY: 'capy_usage_test_' + (++sequence),
  CAPY_USAGE_SCOPE_JSON: JSON.stringify(configured === undefined ? { mode: 'fleet' } : configured), TARGET: 'tundra' });
const tools = env => Object.fromEntries(usageTools(env).map(tool => [tool.name, tool]));
const error = result => result.structuredContent?.error;
const values = (n = 1) => ({ llmDollars: n, imageDollars: n * 2, vmDollars: n * 3,
  standaloneTokenFeeDollars: n * 4, billedDollars: n * 5 });
const tokens = () => ({ inputTokens: 8, outputTokens: 9, cacheReadTokens: 10, cacheWriteTokens: 11 });
const report = url => ({ from: url.searchParams.get('from'), to: url.searchParams.get('to'),
  totals: { ...values(), totalDollars: 123 }, tokens: tokens(), members: [{ secret: 'private_member' }],
  models: [{ secret: 'private_model_connection' }], images: [{ secret: 'private_image_endpoint' }] });
const row = (start = WINDOW.from, width = DAY, multiple = 1) => ({ start, end: new Date(Date.parse(start) + width).toISOString(),
  dimensions: {}, ...values(multiple), referenceDollars: { connectedSubscription: 6, byok: 7 }, tokens: tokens() });
const page = (url, items = [row()], cursor = null) => ({ currency: 'USD', from: url.searchParams.get('from'),
  to: url.searchParams.get('to'), granularity: url.searchParams.get('granularity'), groupBy: [], items, cursor });
const balance = () => ({ currency: 'USD', remainingDollars: -12.34, unlimited: false,
  periodStart: '2026-11-20T00:00:00.000Z', periodEnd: '2026-12-20T00:00:00.000Z' });
function setup(t, configured, handler) {
  const env = { ...envFor(configured), DB: database() }, sent = [], clock = { now: NOW };
  t.after(() => env.DB.raw.close());
  const grants = [GRANT, 'another_grant', 'inflight_extra',
    ...Array.from({ length: USAGE_LIMITS.cacheEntries }, (_, i) => 'bounded_grant_' + i),
    ...Array.from({ length: USAGE_LIMITS.inFlight }, (_, i) => 'inflight_' + i)];
  for (const grant of grants) {
    env.DB.raw.prepare('INSERT INTO oauth_tokens (hash, kind, client_id, grant_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(grant, 'access', 'usage_client', grant, NOW, NOW + 2 * DAY);
    env.DB.raw.prepare("INSERT INTO oauth_grant_identities (grant_id,identity_id,approved_at) VALUES (?,'legacy',?)").run(grant, NOW);
  }
  t.mock.method(Date, 'now', () => clock.now);
  t.mock.method(globalThis, 'fetch', async (address, options) => {
    const request = { url: new URL(address), options };
    sent.push(request);
    if (handler) return handler(request, sent.length);
    return Response.json(request.url.pathname.endsWith('/series') ? page(request.url)
      : request.url.pathname.endsWith('/balance') ? balance() : report(request.url));
  });
  const catalog = tools(env);
  return { env, sent, clock, catalog,
    call: (name = 'capy_usage_overview', args = WINDOW, grant = GRANT) => catalog[name].run(env, args, grant) };
}
async function until(check) {
  for (let i = 0; i < 100; i++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 1)); }
  assert.fail('Expected asynchronous test condition');
}

test('usage is opt-in and invalid or ambiguous operator scopes advertise no tools', () => {
  assert.deepEqual(usageTools({}), []);
  assert.deepEqual(usageTools({ ...envFor(), CAPY_USAGE_ENABLED: true }), []);
  for (const value of [null, [], {}, { mode: 'captain', captain: 'Robin' }, { mode: 'fleet', projectIds: [] },
    scope([]), scope(['project_one', 'project_one']), scope(['../project']), scope(['']), scope([42]),
    scope(Array.from({ length: 17 }, (_, i) => 'p_' + i)), { ...scope(['p_1']), allowAll: true }])
    assert.deepEqual(usageTools(envFor(value)), [], JSON.stringify(value));
  assert.deepEqual(usageTools({ ...envFor(), CAPY_USAGE_SCOPE_JSON: '{invalid' }), []);
  assert.deepEqual(usageTools({ ...envFor(), CAPY_USAGE_SCOPE_JSON: ' '.repeat(4097) }), []);
});

test('fleet exposes three read-only tools and project configuration exposes only two', () => {
  const fleet = usageTools(envFor());
  assert.deepEqual(fleet.map(t => t.name), ['capy_usage_overview', 'capy_usage_series', 'capy_usage_balance']);
  assert.ok(fleet.every(t => t.annotations.readOnlyHint && !t.annotations.destructiveHint));
  const projected = envFor(scope(['project_one'])); projected.TARGET = 'Robin';
  assert.deepEqual(usageTools(projected).map(t => t.name), ['capy_usage_overview', 'capy_usage_series']);
});

test('fleet overview projects actual dollar and token fields and does not invent allowance counters', async t => {
  const w = setup(t), result = await w.call(), data = result.structuredContent;
  assert.equal(result.isError, undefined);
  assert.deepEqual(data.totals.dollars, { ...values(), totalDollars: 123 });
  assert.deepEqual(data.totals.tokens, tokens());
  assert.equal(data.currency, 'USD');
  assert.equal(data.window.subscriptionBillingPeriod, false);
  assert.equal(data.window.basis, 'requested_window');
  assert.equal(data.unknownCounters.consumedMachineMinutes, null);
  assert.equal(data.unknownCounters.remainingReviewCredits, null);
  assert.equal(data.unknownCounters.connectedModelSubscriptionRemaining, null);
  assert.equal(data.advisoryOnly, true);
  assert.equal(JSON.stringify(result).includes('private_'), false);
  const [{ url, options }] = w.sent;
  assert.equal(url.origin, 'https://api.capy.ai');
  assert.equal(url.pathname, '/api/v1/usage');
  assert.deepEqual(Object.fromEntries(url.searchParams), WINDOW);
  assert.equal(options.method, 'GET');
  assert.equal(options.redirect, 'manual');
  assert.equal(options.headers.Authorization, 'Bearer ' + w.env.CAPY_API_KEY);
  assert.equal(JSON.stringify(result).includes(w.env.CAPY_API_KEY), false);
  assert.equal(JSON.stringify(result).includes(GRANT), false);
});

test('project overview only queries filtered series and sums each reported field without mixing reference and billed dollars', async t => {
  const w = setup(t, scope(['p_z', 'p_a']), ({ url }) => Response.json(page(url, [row(), row('2026-12-02T00:00:00.000Z', DAY, 2)])));
  const data = (await w.call()).structuredContent;
  assert.equal(w.sent.length, 1);
  assert.equal(w.sent[0].url.pathname, '/api/v1/usage/series');
  assert.deepEqual(w.sent[0].url.searchParams.getAll('projectIds'), ['p_a', 'p_z']);
  assert.deepEqual(data.scope.projectIds, ['p_a', 'p_z']);
  assert.equal(data.totals.dollars.billedDollars, 15);
  assert.equal(data.totals.referenceDollars.connectedSubscription, 12);
  assert.equal(data.totals.referenceDollars.byok, 14);
  assert.equal(data.totals.tokens.inputTokens, 16);
  assert.equal(data.coverage.complete, true);
  assert.equal(data.items, undefined);
  assert.equal(data.balance, undefined);
});

test('pagination preserves the original trusted scope and window on every page', async t => {
  const w = setup(t, scope(['project_one']), ({ url }, n) => Response.json(page(url,
    [row(n === 1 ? WINDOW.from : '2026-12-02T00:00:00.000Z')], n === 1 ? '123:next-page' : null)));
  const data = (await w.call('capy_usage_series')).structuredContent;
  assert.equal(data.coverage.complete, true);
  assert.equal(data.coverage.pages, 2);
  assert.equal(data.items.length, 2);
  assert.equal(data.totals.dollars.billedDollars, 10);
  for (const { url } of w.sent) {
    assert.equal(url.pathname, '/api/v1/usage/series');
    assert.deepEqual(url.searchParams.getAll('projectIds'), ['project_one']);
    assert.equal(url.searchParams.get('from'), WINDOW.from);
    assert.equal(url.searchParams.get('to'), WINDOW.to);
    assert.equal(url.searchParams.get('limit'), '200');
    assert.equal(url.searchParams.has('groupBy'), false);
  }
  assert.equal(w.sent[1].url.searchParams.get('cursor'), '123:next-page');
});

test('callers cannot supply filters, scope, Captain labels, cursors, or invoke fleet balance from project scope', async t => {
  const w = setup(t, scope(['project_one']));
  for (const field of ['projectIds', 'userIds', 'threadIds', 'models', 'groupBy', 'cursor', 'scope', 'captain', 'limit', 'url'])
    assert.equal(error(await w.call('capy_usage_series', { ...WINDOW, [field]: 'anything' })).code, 'invalid_arguments');
  const fleetBalance = tools(envFor()).capy_usage_balance;
  assert.equal(error(await fleetBalance.run(w.env, {}, GRANT)).code, 'usage_scope_not_permitted');
  assert.equal(w.sent.length, 0);
});

test('changing the operator scope or disabling usage also refuses previously obtained definitions', async t => {
  const w = setup(t);
  w.env.CAPY_USAGE_SCOPE_JSON = JSON.stringify({ mode: 'projects', projectIds: [] });
  assert.equal(error(await w.call()).code, 'usage_scope_not_configured');
  w.env.CAPY_USAGE_ENABLED = 'false';
  assert.equal(error(await w.call()).code, 'usage_not_enabled');
  assert.equal(w.sent.length, 0);
});

test('requests require both UTC endpoints, a real date, an ordered window up to 31 days, and no future consumption', async t => {
  const w = setup(t);
  for (const args of [null, [], { from: WINDOW.from }, { to: WINDOW.to },
    { from: '2026-02-30', to: '2026-03-02' }, { from: '2026-12-01T00:00:00+02:00', to: WINDOW.to },
    { from: WINDOW.to, to: WINDOW.from }, { from: WINDOW.to, to: WINDOW.to },
    { from: '2026-10-01', to: '2026-11-02' }, { from: WINDOW.from, to: '2026-12-08' },
    { ...WINDOW, from: 'not a date' }]) assert.ok((await w.call('capy_usage_overview', args)).isError, JSON.stringify(args));
  assert.equal(error(await w.call('capy_usage_series', { ...WINDOW, granularity: 'minute' })).code, 'invalid_arguments');
  assert.equal(w.sent.length, 0);
  assert.equal((await w.call('capy_usage_overview', { from: '2026-10-01', to: '2026-11-01' })).isError, undefined);
});

test('the default window and its cached end are explicit UTC calendar dates rather than billing-period guesses', async t => {
  const w = setup(t);
  const first = (await w.call('capy_usage_overview', {})).structuredContent;
  assert.equal(first.window.from, '2026-12-01T00:00:00.000Z');
  assert.equal(first.window.to, new Date(NOW).toISOString());
  assert.equal(first.window.basis, 'utc_calendar_month_to_date');
  assert.equal(first.window.subscriptionBillingPeriod, false);
  w.clock.now += 3000;
  const cached = (await w.call('capy_usage_overview', {})).structuredContent;
  assert.equal(cached.freshness.cached, true);
  assert.equal(cached.window.to, first.window.to);
  assert.equal(w.sent.length, 1);
  w.clock.now = NOW + USAGE_LIMITS.cacheMs + 1;
  const refreshed = (await w.call('capy_usage_overview', {})).structuredContent;
  assert.equal(refreshed.freshness.cached, false);
  assert.equal(refreshed.window.to, new Date(w.clock.now).toISOString());
  assert.equal(w.sent.length, 2);
});

test('cache entries are isolated by exact grant, credential, trusted scope, tool, and window', async t => {
  const w = setup(t);
  await w.call();
  assert.equal((await w.call()).structuredContent.freshness.cached, true);
  await w.call('capy_usage_overview', WINDOW, 'another_grant');
  w.env.CAPY_API_KEY += '_new';
  await w.call();
  w.env.CAPY_USAGE_SCOPE_JSON = JSON.stringify(scope(['project_one']));
  await w.call();
  await w.call('capy_usage_series');
  await w.call('capy_usage_overview', { ...WINDOW, to: '2026-12-05T00:00:00.000Z' });
  assert.equal(w.sent.length, 6);
});

test('mutating one returned answer cannot alter a later cached answer', async t => {
  const w = setup(t), result = await w.call();
  result.structuredContent.totals.dollars.billedDollars = 999;
  result.structuredContent.unknownCounters.consumedMachineMinutes = 999;
  const next = (await w.call()).structuredContent;
  assert.equal(next.totals.dollars.billedDollars, 5);
  assert.equal(next.unknownCounters.consumedMachineMinutes, null);
  assert.equal(w.sent.length, 1);
});

test('the memory cache has a fixed entry bound', async t => {
  const w = setup(t);
  await w.call();
  for (let i = 0; i < USAGE_LIMITS.cacheEntries; i++) await w.call('capy_usage_overview', WINDOW, 'bounded_grant_' + i);
  const before = w.sent.length;
  await w.call();
  assert.equal(w.sent.length, before + 1, 'the oldest entry was evicted rather than retaining unbounded windows');
});

test('simultaneous identical refreshes coalesce and return independent objects', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const w = setup(t, undefined, async ({ url }) => { await gate; return Response.json(report(url)); });
  const first = w.call(), second = w.call();
  await until(() => w.sent.length === 1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(w.sent.length, 1);
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.isError, undefined); assert.equal(b.isError, undefined);
  assert.notEqual(a.structuredContent, b.structuredContent);
});

test('different simultaneous refreshes are bounded and excess calls do not reach Capy', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const w = setup(t, undefined, async ({ url }) => { await gate; return Response.json(report(url)); });
  const pending = Array.from({ length: USAGE_LIMITS.inFlight }, (_, i) => w.call('capy_usage_overview', WINDOW, 'inflight_' + i));
  await until(() => w.sent.length === USAGE_LIMITS.inFlight);
  const extra = await w.call('capy_usage_overview', WINDOW, 'inflight_extra');
  assert.equal(error(extra).code, 'usage_busy');
  assert.equal(w.sent.length, USAGE_LIMITS.inFlight);
  release();
  assert.ok((await Promise.all(pending)).every(value => !value.isError));
});

test('fleet balance preserves negative credit and actual period but exposes no payment settings', async t => {
  const w = setup(t, undefined, () => Response.json({ ...balance(), autoReload: true, paymentSecret: 'private_payment' }));
  const data = (await w.call('capy_usage_balance', {})).structuredContent;
  assert.equal(data.balance.remainingDollars, -12.34);
  assert.equal(data.balance.periodStart, balance().periodStart);
  assert.equal(data.balance.periodEnd, balance().periodEnd);
  assert.equal(data.currency, 'USD');
  assert.equal(data.unknownCounters.includedMachineMinutes, null);
  assert.equal(JSON.stringify(data).includes('private_payment'), false);
  assert.equal(data.autoReload, undefined);
  assert.equal(w.sent[0].url.pathname, '/api/v1/usage/balance');
  assert.equal(w.sent[0].url.search, '');
});

test('unlimited or absent credit never becomes an unlimited compute or model allowance', async t => {
  const w = setup(t, undefined, () => Response.json({ ...balance(), remainingDollars: null, unlimited: true, periodStart: null, periodEnd: null }));
  const data = (await w.call('capy_usage_balance', {})).structuredContent;
  assert.equal(data.balance.unlimited, true);
  assert.equal(data.balance.remainingDollars, null);
  assert.equal(data.balance.periodStart, null);
  assert.equal(data.unknownCounters.remainingMachineMinutes, null);
  assert.equal(data.unknownCounters.connectedModelSubscriptionRemaining, null);
});

test('documented non-finite quantities stay unknown rather than becoming zero or estimates', async t => {
  const w = setup(t, scope(['p_1']), ({ url }) => {
    const unknown = row(); unknown.vmDollars = 'NaN'; unknown.tokens.inputTokens = 'Infinity';
    return Response.json(page(url, [unknown, row('2026-12-02T00:00:00.000Z')]));
  });
  const data = (await w.call()).structuredContent;
  assert.equal(data.totals.dollars.vmDollars, null);
  assert.equal(data.totals.tokens.inputTokens, null);
  assert.equal(data.totals.dollars.billedDollars, 10);
});

test('malformed money, token counts, windows, and balance enums are refused without raw values', async t => {
  const w = setup(t);
  for (const mutate of [data => { data.totals.billedDollars = 'private_numeric_string'; },
    data => { delete data.totals.vmDollars; }, data => { data.tokens.inputTokens = -1; },
    data => { data.tokens.outputTokens = 1.5; }, data => { data.totals.billedDollars = 1e200; },
    data => { data.from = '2020-01-01T00:00:00.000Z'; }]) {
    t.mock.method(globalThis, 'fetch', async address => { const data = report(new URL(address)); mutate(data); return Response.json(data); });
    const result = await w.call();
    assert.equal(error(result).code, 'usage_unverifiable_response');
    assert.equal(JSON.stringify(result).includes('private_numeric_string'), false);
  }
  for (const override of [{ currency: 'EUR' }, { unlimited: 'yes' }, { remainingDollars: '123.00' },
    { periodStart: '2026-02-30' }, { periodStart: balance().periodEnd }]) {
    t.mock.method(globalThis, 'fetch', async () => Response.json({ ...balance(), ...override }));
    assert.equal(error(await w.call('capy_usage_balance', {})).code, 'usage_unverifiable_response');
  }
});

test('series rejects unexpected grouping, malformed cursors, out-of-window rows and overlapping buckets', async t => {
  const w = setup(t, scope(['p_1']));
  const mutations = [data => { data.currency = 'EUR'; }, data => { data.granularity = 'minute'; },
    data => { data.groupBy = ['user']; }, data => { data.items[0].dimensions.userId = 'private_other_user'; },
    data => { data.cursor = 'private_cursor_without_prefix'; }, data => { data.cursor = '1:' + 'x'.repeat(2048); },
    data => { data.items = [row(), row()]; }, data => { data.items = [row('2026-11-01T00:00:00.000Z')]; },
    data => { data.items = Array.from({ length: USAGE_LIMITS.pageSize + 1 }, () => row()); }];
  for (const mutate of mutations) {
    t.mock.method(globalThis, 'fetch', async address => { const data = page(new URL(address)); mutate(data); return Response.json(data); });
    const result = await w.call('capy_usage_series');
    assert.equal(error(result).code, 'usage_unverifiable_response');
    assert.equal(JSON.stringify(result).includes('private_other_user'), false);
  }
});

test('bounded incomplete pagination never presents partial spending as a complete total', async t => {
  const w = setup(t, scope(['p_1']), ({ url }, n) => Response.json(page(url,
    [row(new Date(Date.parse(WINDOW.from) + (n - 1) * HOUR).toISOString(), HOUR)], n + ':next')));
  const data = (await w.call('capy_usage_series', { ...WINDOW, granularity: 'hour' })).structuredContent;
  assert.equal(w.sent.length, USAGE_LIMITS.pages);
  assert.equal(data.coverage.complete, false);
  assert.equal(data.coverage.reason, 'page_limit');
  assert.equal(data.totals, null);
  assert.equal(data.partialTotals.dollars.billedDollars, USAGE_LIMITS.pages * 5);
  assert.equal(data.items.length, USAGE_LIMITS.pages);
});

test('repeated or empty pagination cannot create an unbounded refresh or a false complete aggregate', async t => {
  const w = setup(t, scope(['p_1']), ({ url }, n) => Response.json(page(url,
    [row(n === 1 ? WINDOW.from : '2026-12-02T00:00:00.000Z')], '123:repeat')));
  const repeated = (await w.call()).structuredContent;
  assert.equal(w.sent.length, 2);
  assert.equal(repeated.coverage.reason, 'repeated_cursor');
  assert.equal(repeated.totals, null);
  w.env.CAPY_API_KEY += '_empty';
  t.mock.method(globalThis, 'fetch', async address => Response.json(page(new URL(address), [], '123:empty')));
  const empty = (await w.call()).structuredContent;
  assert.equal(empty.coverage.complete, false);
  assert.equal(empty.coverage.reason, 'empty_page_with_cursor');
  assert.equal(empty.totals, null);
});

test('redirects and upstream errors never follow another destination, retry, or expose error bodies', async t => {
  const w = setup(t);
  for (const status of [302, 401, 403, 429, 503]) {
    let count = 0;
    t.mock.method(globalThis, 'fetch', async (address, options) => {
      count++;
      assert.equal(options.redirect, 'manual');
      return new Response('private_error ' + w.env.CAPY_API_KEY, { status,
        headers: { Location: 'https://example.invalid/private_redirect', 'Retry-After': status === 429 ? '12' : '99999' } });
    });
    const result = await w.call();
    assert.equal(count, 1);
    assert.equal(error(result).status, status);
    assert.equal(error(result).code, status === 302 ? 'usage_redirect_refused' : 'usage_upstream_http_error');
    assert.equal(error(result).retryAfterSeconds, status === 429 ? 12 : undefined);
    assert.equal(JSON.stringify(result).includes('private_'), false);
    assert.equal(JSON.stringify(result).includes(w.env.CAPY_API_KEY), false);
  }
});

test('oversized, unreadable, or non-JSON responses are bounded and sanitized', async t => {
  const w = setup(t);
  for (const [answer, code] of [
    [() => new Response('private_invalid_json'), 'usage_invalid_upstream_json'],
    [() => new Response('x', { headers: { 'Content-Length': String(USAGE_LIMITS.responseBytes + 1) } }), 'usage_response_too_large'],
    [() => new Response('x'.repeat(USAGE_LIMITS.responseBytes + 1)), 'usage_response_too_large'],
    [() => { throw new Error('private_transport'); }, 'usage_transport_error'],
  ]) {
    t.mock.method(globalThis, 'fetch', async () => answer());
    const result = await w.call();
    assert.equal(error(result).code, code);
    assert.equal(JSON.stringify(result).includes('private_'), false);
  }
});

test('the timeout bounds an unresolved fetch, even when its mock ignores the AbortSignal', async t => {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const w = setup(t, undefined, () => new Promise(() => {}));
  t.mock.method(AbortSignal, 'timeout', duration => { assert.equal(duration, USAGE_LIMITS.timeoutMs); return controller.signal; });
  const pending = w.call();
  await until(() => w.sent.length === 1);
  controller.abort();
  assert.equal(error(await pending).code, 'usage_timeout');
});

test('the same timeout also bounds reading a response body', async t => {
  const controller = new AbortController(); let streamController;
  t.after(() => controller.abort());
  const w = setup(t, undefined, () => new Response(new ReadableStream({ start(c) { streamController = c; } })));
  t.mock.method(AbortSignal, 'timeout', () => controller.signal);
  const pending = w.call();
  await until(() => Boolean(streamController));
  controller.abort();
  assert.equal(error(await pending).code, 'usage_timeout');
  streamController.close();
});

test('operator scope and credential changes during refresh prevent returning or caching the old answer', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const w = setup(t, undefined, async ({ url }) => { await gate; return Response.json(report(url)); });
  const pending = w.call();
  await until(() => w.sent.length === 1);
  w.env.CAPY_USAGE_SCOPE_JSON = JSON.stringify(scope(['p_1']));
  release();
  assert.equal(error(await pending).code, 'usage_configuration_changed');
  t.mock.method(globalThis, 'fetch', async address => Response.json(page(new URL(address))));
  assert.equal((await w.call()).structuredContent.freshness.cached, false);
});

test('a missing key or unauthenticated direct invocation never calls Capy', async t => {
  const w = setup(t);
  assert.equal(error(await w.call('capy_usage_overview', WINDOW, '')).code, 'usage_requires_authenticated_grant');
  w.env.CAPY_API_KEY = 'invalid\nheader';
  assert.equal(error(await w.call()).code, 'bridge_has_no_capy_key');
  delete w.env.CAPY_API_KEY;
  assert.equal(error(await w.call()).code, 'bridge_has_no_capy_key');
  assert.equal(w.sent.length, 0);
});

test('revoked grants cannot read a previously cached financial snapshot', async t => {
  const w = setup(t);
  assert.equal((await w.call()).isError, undefined);
  w.env.DB.raw.prepare('DELETE FROM oauth_tokens WHERE grant_id = ?').run(GRANT);
  const result = await w.call();
  assert.equal(error(result).code, 'usage_grant_unavailable');
  assert.equal(result.structuredContent.totals, undefined);
  assert.equal(w.sent.length, 1);
});

test('revocation while Capy is responding prevents returning the financial report', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const w = setup(t, undefined, async ({ url }) => { await gate; return Response.json(report(url)); });
  const pending = w.call();
  await until(() => w.sent.length === 1);
  w.env.DB.raw.prepare('DELETE FROM oauth_tokens WHERE grant_id = ?').run(GRANT);
  release();
  const result = await pending;
  assert.equal(error(result).code, 'usage_grant_unavailable');
  assert.equal(result.structuredContent.totals, undefined);
  assert.equal(error(await w.call()).code, 'usage_grant_unavailable');
  assert.equal(w.sent.length, 1);
});

test('expiry during the SQLite authorization query is checked with a fresh clock', async t => {
  const w = setup(t), prepare = w.env.DB.prepare.bind(w.env.DB);
  const expiry = NOW + 1000;
  w.env.DB.raw.prepare('UPDATE oauth_tokens SET expires_at = ? WHERE grant_id = ?').run(expiry, GRANT);
  w.env.DB.prepare = sql => ({ bind: (...args) => ({ first: async () => {
    const result = await prepare(sql).bind(...args).first();
    w.clock.now = expiry;
    return result;
  } }) });
  const result = await w.call();
  assert.equal(error(result).code, 'usage_grant_unavailable');
  assert.equal(w.sent.length, 0);
});

test('an unavailable authorization database cannot release cached usage or cause an upstream request', async t => {
  const w = setup(t);
  await w.call();
  w.env.DB.prepare = () => { throw new Error('private_database_error'); };
  const result = await w.call();
  assert.equal(error(result).code, 'usage_authorization_unavailable');
  assert.equal(JSON.stringify(result).includes('private_database_error'), false);
  assert.equal(w.sent.length, 1);
});

test('the overall deadline also bounds an authorization query that does not finish', async t => {
  const w = setup(t), controller = new AbortController(); let queried = false;
  t.after(() => controller.abort());
  t.mock.method(AbortSignal, 'timeout', () => controller.signal);
  w.env.DB.prepare = () => ({ bind: () => ({ first: () => { queried = true; return new Promise(() => {}); } }) });
  const pending = w.call();
  await until(() => queried);
  controller.abort();
  assert.equal(error(await pending).code, 'usage_timeout');
  assert.equal(w.sent.length, 0);
});
