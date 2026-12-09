// Optional resource awareness. Authorization is the authenticated bridge connection plus
// operator configuration, never a Captain name, worker label, or caller-supplied filter.
// Contract: https://docs.capy.ai/api-reference/usage/get-usage-series (2026-12-07).
import { boundedText, canonical, sha256hex } from './crypto.mjs';

const ORIGIN = 'https://api.capy.ai';
export const USAGE_LIMITS = Object.freeze({ days: 31, projects: 16, pageSize: 200, pages: 4,
  rows: 800, responseBytes: 524_288, timeoutMs: 20_000, cacheMs: 60_000, cacheEntries: 32, inFlight: 4 });
const DAY = 86_400_000, HOUR = 3_600_000, ID = /^[A-Za-z0-9_-]{1,191}$/;
const MONEY = ['llmDollars', 'imageDollars', 'vmDollars', 'standaloneTokenFeeDollars', 'billedDollars'];
const TOKENS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'];
const REFERENCE = ['connectedSubscription', 'byok'];
const NONFINITE = new Set(['Infinity', '-Infinity', 'NaN']);
const cache = new Map(), inFlight = new Map();
const unknownCounters = () => ({ includedMachineMinutes: null, consumedMachineMinutes: null,
  remainingMachineMinutes: null, includedReviewCredits: null, consumedReviewCredits: null,
  remainingReviewCredits: null, connectedModelSubscriptionAllowance: null,
  connectedModelSubscriptionRemaining: null, reservedResources: null,
  reason: 'These counters are not supplied by the reviewed Capy usage API. Dollars and tokens are not converted into included allowances.' });
const response = data => ({ content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data });
const failure = (code, details = {}) => ({ ...response({ error: { code, ...details }, usageAvailable: false,
  advisoryOnly: true, unknownCounters: unknownCounters() }), isError: true });
class Refused extends Error {
  constructor(code, details = {}) { super(code); this.code = code; this.details = details; }
}
const refuse = (code, details) => { throw new Refused(code, details); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function configuredScope(env) {
  if (env.CAPY_USAGE_ENABLED !== 'true' || typeof env.CAPY_USAGE_SCOPE_JSON !== 'string'
    || env.CAPY_USAGE_SCOPE_JSON.length > 4096) return null;
  let value;
  try { value = JSON.parse(env.CAPY_USAGE_SCOPE_JSON); } catch { return null; }
  if (!object(value)) return null;
  if (value.mode === 'fleet' && Object.keys(value).length === 1) return { mode: 'fleet' };
  if (value.mode !== 'projects' || Object.keys(value).some(key => !['mode', 'projectIds'].includes(key))
    || !Array.isArray(value.projectIds) || value.projectIds.length < 1 || value.projectIds.length > USAGE_LIMITS.projects
    || value.projectIds.some(id => typeof id !== 'string' || !ID.test(id))
    || new Set(value.projectIds).size !== value.projectIds.length) return null;
  return { mode: 'projects', projectIds: [...value.projectIds].sort() };
}

// UTC input only. Round-trip validation rejects dates such as February 30 that Date.parse normalizes.
function instant(value) {
  if (typeof value !== 'string' || value.length > 24) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) value += 'T00:00:00.000Z';
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  const normalized = new Date(ms).toISOString();
  return normalized.slice(0, 19) === value.slice(0, 19) ? { ms, text: normalized } : null;
}

function requestFor(kind, input, now) {
  if (!object(input)) refuse('invalid_arguments');
  const permitted = kind === 'balance' ? [] : kind === 'series' ? ['from', 'to', 'granularity'] : ['from', 'to'];
  if (Object.keys(input).some(key => !permitted.includes(key))) refuse('invalid_arguments');
  if (kind === 'balance') return { identity: {}, window: null };
  const supplied = Object.hasOwn(input, 'from') || Object.hasOwn(input, 'to');
  let from, to;
  if (supplied) {
    from = instant(input.from); to = instant(input.to);
    if (!from || !to) refuse('invalid_arguments');
  } else {
    const current = new Date(now);
    from = { ms: Date.UTC(current.getUTCFullYear(), current.getUTCMonth(), 1) };
    from.text = new Date(from.ms).toISOString();
    to = { ms: now, text: current.toISOString() };
  }
  if (from.ms >= to.ms || to.ms - from.ms > USAGE_LIMITS.days * DAY || to.ms > now) refuse('invalid_usage_window');
  const granularity = input.granularity ?? 'day';
  if (!['day', 'hour'].includes(granularity)) refuse('invalid_arguments');
  return { granularity, fromMs: from.ms, toMs: to.ms,
    window: { from: from.text, to: to.text, timezone: 'UTC',
      basis: supplied ? 'requested_window' : 'utc_calendar_month_to_date', subscriptionBillingPeriod: false },
    // A default-window cache hit returns its original, explicitly reported end time for up to 60s.
    identity: supplied ? { from: from.text, to: to.text, granularity }
      : { month: from.text, granularity, defaultWindow: true } };
}

function quantity(value, integer = false) {
  if (NONFINITE.has(value)) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER
    || (integer && (!Number.isSafeInteger(value) || value < 0))) refuse('usage_unverifiable_response');
  return value;
}
function quantities(value, fields, integer = false) {
  if (!object(value)) refuse('usage_unverifiable_response');
  return Object.fromEntries(fields.map(key => [key, quantity(value[key], integer)]));
}
function matchingWindow(data, request) {
  if (!object(data) || instant(data.from)?.ms !== request.fromMs || instant(data.to)?.ms !== request.toMs)
    refuse('usage_unverifiable_response');
}
function overviewReport(data, request) {
  matchingWindow(data, request);
  return { totals: { dollars: quantities(data.totals, [...MONEY, 'totalDollars']), tokens: quantities(data.tokens, TOKENS, true) },
    coverage: { complete: true, kind: 'reported_aggregate', recentDataMayChange: true } };
}
function creditBalance(data) {
  if (!object(data) || data.currency !== 'USD' || typeof data.unlimited !== 'boolean') refuse('usage_unverifiable_response');
  const period = {};
  for (const key of ['periodStart', 'periodEnd']) {
    if (data[key] !== null && !instant(data[key])) refuse('usage_unverifiable_response');
    period[key] = data[key] === null ? null : instant(data[key]).text;
  }
  if (period.periodStart && period.periodEnd && period.periodStart >= period.periodEnd) refuse('usage_unverifiable_response');
  return { balance: { remainingDollars: data.remainingDollars === null ? null : quantity(data.remainingDollars),
    unlimited: data.unlimited, ...period },
    meaning: 'Spendable plan and purchased credit valued in USD, not a cash balance. The unlimited flag applies only to this credit balance; it does not establish unlimited machine, review, or model-subscription capacity.' };
}

function seriesPage(data, request) {
  matchingWindow(data, request);
  if (data.currency !== 'USD' || data.granularity !== request.granularity || !Array.isArray(data.groupBy)
    || data.groupBy.length !== 0 || !Array.isArray(data.items) || data.items.length > USAGE_LIMITS.pageSize
    || (data.cursor !== null && (typeof data.cursor !== 'string' || data.cursor.length > 2048
      || !/^\d{1,15}:[^\x00-\x1f\x7f]+$/.test(data.cursor)))) refuse('usage_unverifiable_response');
  const width = request.granularity === 'hour' ? HOUR : DAY;
  const items = data.items.map(row => {
    const start = instant(row?.start), end = instant(row?.end);
    if (!object(row) || !start || !end || start.ms >= end.ms || end.ms - start.ms > width
      || start.ms >= request.toMs || end.ms <= request.fromMs || !object(row.dimensions)
      || Object.keys(row.dimensions).length !== 0) refuse('usage_unverifiable_response');
    return { start: start.text, end: end.text, dollars: quantities(row, MONEY),
      referenceDollars: quantities(row.referenceDollars, REFERENCE), tokens: quantities(row.tokens, TOKENS, true) };
  });
  return { items, cursor: data.cursor };
}

function sums(rows) {
  const total = { dollars: Object.fromEntries(MONEY.map(key => [key, 0])),
    referenceDollars: Object.fromEntries(REFERENCE.map(key => [key, 0])), tokens: Object.fromEntries(TOKENS.map(key => [key, 0])) };
  for (const row of rows) for (const [group, fields] of Object.entries(total)) for (const key of Object.keys(fields)) {
    const value = row[group][key];
    fields[key] = value === null || fields[key] === null ? null : fields[key] + value;
    if (fields[key] !== null && (!Number.isFinite(fields[key]) || Math.abs(fields[key]) > Number.MAX_SAFE_INTEGER))
      refuse('usage_unverifiable_response');
  }
  return total;
}

function contextFor(env, grant) {
  if (env.CAPY_USAGE_ENABLED !== 'true') refuse('usage_not_enabled');
  const scope = configuredScope(env);
  if (!scope) refuse('usage_scope_not_configured');
  const credential = env.CAPY_API_KEY;
  if (typeof credential !== 'string' || credential.length < 1 || credential.length > 512 || /[\x00-\x20\x7f]/.test(credential))
    refuse('bridge_has_no_capy_key');
  if (typeof grant !== 'string' || grant.length < 1 || grant.length > 512) refuse('usage_requires_authenticated_grant');
  return { scope, scopeKey: canonical(scope), credential, grant };
}
function guard(env, context) {
  const current = contextFor(env, context.grant);
  if (current.scopeKey !== context.scopeKey || current.credential !== context.credential) refuse('usage_configuration_changed');
}

async function liveGrant(env, context, signal) {
  guard(env, context);
  if (signal.aborted) refuse('usage_timeout');
  let live;
  try {
    live = await abortable(env.DB.prepare('SELECT MAX(expires_at) AS valid_until FROM oauth_tokens WHERE grant_id = ?')
      .bind(context.grant).first(), signal);
  } catch { refuse(signal.aborted ? 'usage_timeout' : 'usage_authorization_unavailable'); }
  guard(env, context);
  // Checking the returned expiry after the await closes an expiry-during-query gap.
  // A revocation ordered after this last read may complete an already admitted read.
  if (!Number.isFinite(live?.valid_until) || live.valid_until <= Date.now()) refuse('usage_grant_unavailable');
}

function abortable(promise, signal) {
  return new Promise((resolve, reject) => {
    const aborted = () => reject(new Refused('usage_timeout'));
    if (signal.aborted) { Promise.resolve(promise).catch(() => {}); aborted(); return; }
    signal.addEventListener('abort', aborted, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted));
  });
}

async function get(env, context, path, query, signal) {
  await liveGrant(env, context, signal);
  if (signal.aborted) refuse('usage_timeout');
  let upstream;
  try {
    upstream = await abortable(fetch(ORIGIN + path + (query?.size ? '?' + query : ''), { method: 'GET', redirect: 'manual', signal,
      headers: { Authorization: 'Bearer ' + context.credential, Accept: 'application/json' } }), signal);
  } catch { refuse(signal.aborted ? 'usage_timeout' : 'usage_transport_error'); }
  if (!upstream.ok) {
    const retry = Number(upstream.headers.get('Retry-After'));
    // Never read or reflect an upstream error body, URL, request header, or credential.
    refuse(upstream.status >= 300 && upstream.status < 400 ? 'usage_redirect_refused' : 'usage_upstream_http_error', {
      status: upstream.status, ...(Number.isInteger(retry) && retry > 0 && retry <= 3600 ? { retryAfterSeconds: retry } : {}) });
  }
  let text;
  try { text = await abortable(boundedText(upstream, USAGE_LIMITS.responseBytes), signal); }
  catch { refuse(signal.aborted ? 'usage_timeout' : 'usage_response_unreadable'); }
  if (text === null) refuse('usage_response_too_large');
  let data;
  try { data = JSON.parse(text); } catch { refuse('usage_invalid_upstream_json'); }
  guard(env, context);
  return data;
}

async function readSeries(env, context, request, signal) {
  const query = new URLSearchParams({ from: request.window.from, to: request.window.to,
    granularity: request.granularity, limit: String(USAGE_LIMITS.pageSize) });
  for (const id of context.scope.projectIds ?? []) query.append('projectIds', id);
  const rows = [], cursors = new Set();
  let pages = 0, complete = false, reason = 'page_limit', previousEnd = null;
  while (pages < USAGE_LIMITS.pages && rows.length < USAGE_LIMITS.rows) {
    const page = seriesPage(await get(env, context, '/api/v1/usage/series', query, signal), request);
    pages++;
    for (const row of page.items) {
      // Ungrouped buckets must not repeat or overlap across pages: otherwise summing would overstate usage.
      if (previousEnd !== null && row.start < previousEnd) refuse('usage_unverifiable_response');
      previousEnd = row.end;
      rows.push(row);
    }
    if (page.cursor === null) { complete = true; reason = null; break; }
    if (cursors.has(page.cursor)) { reason = 'repeated_cursor'; break; }
    if (page.items.length === 0) { reason = 'empty_page_with_cursor'; break; }
    cursors.add(page.cursor);
    query.set('cursor', page.cursor);
    if (rows.length >= USAGE_LIMITS.rows) reason = 'row_limit';
  }
  const aggregate = sums(rows);
  return { items: rows, totals: complete ? aggregate : null, ...(complete ? {} : { partialTotals: aggregate }),
    coverage: { complete, reason, rows: rows.length, pages, recentDataMayChange: true,
      omittedZeroBuckets: true, referenceDollarsAreNotBilledDollars: true } };
}

async function collect(env, context, kind, request, signal) {
  let data, endpoint;
  if (kind === 'balance') {
    if (context.scope.mode !== 'fleet') refuse('usage_scope_not_permitted');
    endpoint = '/api/v1/usage/balance';
    data = creditBalance(await get(env, context, endpoint, null, signal));
  } else if (kind === 'overview' && context.scope.mode === 'fleet') {
    endpoint = '/api/v1/usage';
    data = overviewReport(await get(env, context, endpoint,
      new URLSearchParams({ from: request.window.from, to: request.window.to }), signal), request);
  } else {
    endpoint = '/api/v1/usage/series';
    data = await readSeries(env, context, request, signal);
    if (kind === 'overview') delete data.items;
  }
  return { ...data, currency: 'USD', scope: { ...context.scope, access: 'also_limited_by_upstream_principal' },
    ...(request.window ? { window: request.window } : {}), source: { endpoint, retrievedAt: new Date(Date.now()).toISOString() },
    advisoryOnly: true, unknownCounters: unknownCounters() };
}

async function run(env, args, grant, kind) {
  try {
    const context = contextFor(env, grant), request = requestFor(kind, args, Date.now());
    if (kind === 'balance' && context.scope.mode !== 'fleet') refuse('usage_scope_not_permitted');
    const signal = AbortSignal.timeout(USAGE_LIMITS.timeoutMs);
    // Cache only projected answers. Keys separate credentials, operator scopes, exact OAuth grants,
    // tools, and windows; raw credentials and grant identifiers never become cache keys or results.
    const key = await abortable(sha256hex(canonical({ credential: context.credential, scope: context.scope,
      grant, kind, request: request.identity })), signal);
    await liveGrant(env, context, signal);
    const now = Date.now();
    for (const [id, entry] of cache) if (entry.expiresAt <= now) cache.delete(id);
    const prior = cache.get(key);
    if (prior) return response({ ...structuredClone(prior.data), freshness: { cached: true, maxCacheAgeSeconds: USAGE_LIMITS.cacheMs / 1000 } });
    let pending = inFlight.get(key);
    if (!pending) {
      if (inFlight.size >= USAGE_LIMITS.inFlight) refuse('usage_busy', { retryAfterSeconds: 1 });
      pending = Promise.resolve().then(() => collect(env, context, kind, request, signal));
      inFlight.set(key, pending);
      pending.then(data => {
        if (cache.size >= USAGE_LIMITS.cacheEntries) cache.delete(cache.keys().next().value);
        cache.set(key, { data: structuredClone(data), expiresAt: Date.now() + USAGE_LIMITS.cacheMs });
      }).catch(() => {}).finally(() => { if (inFlight.get(key) === pending) inFlight.delete(key); });
    }
    const data = await abortable(pending, signal);
    await liveGrant(env, context, signal);
    return response({ ...structuredClone(data), freshness: { cached: false, maxCacheAgeSeconds: USAGE_LIMITS.cacheMs / 1000 } });
  } catch (error) {
    return error instanceof Refused ? failure(error.code, error.details) : failure('usage_unavailable');
  }
}

const UTC_DATE = { type: 'string', minLength: 10, maxLength: 24,
  description: 'UTC date (YYYY-MM-DD) or ISO timestamp ending in Z. Supply from and to together; the end is exclusive.' };
const schema = (properties = {}) => ({ type: 'object', properties, additionalProperties: false });
const ANNOTATIONS = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
export function usageTools(env) {
  const scope = configuredScope(env);
  if (!scope) return [];
  return [
    { name: 'capy_usage_overview', kind: 'overview',
      description: 'Read reported USD and token usage for this bridge’s configured scope. Up to 31 days; omitted dates mean UTC calendar month to date, not the subscription billing period. Included machine-minute, review-credit, and model-subscription counters remain unknown. Advisory only.',
      inputSchema: schema({ from: UTC_DATE, to: UTC_DATE }) },
    { name: 'capy_usage_series', kind: 'series',
      description: 'Read daily or hourly UTC usage buckets for this bridge’s configured scope, up to 31 days and 800 rows. Filters cannot widen scope. Reports incomplete pagination explicitly; reference dollar values are distinct from billed dollars. Advisory only.',
      inputSchema: schema({ from: UTC_DATE, to: UTC_DATE, granularity: { type: 'string', enum: ['day', 'hour'] } }) },
    ...(scope.mode === 'fleet' ? [{ name: 'capy_usage_balance', kind: 'balance',
      description: 'Read the organization’s spendable plan and purchased credit in USD and reported subscription period. Fleet scope only; an unlimited balance does not establish unlimited compute, review, or model allowances. Changes no billing settings.',
      inputSchema: schema() }] : []),
  ].map(({ kind, ...tool }) => ({ ...tool, annotations: { ...ANNOTATIONS }, run: (environment, args, grant) => run(environment, args, grant, kind) }));
}
