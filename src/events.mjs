// Subscriptions to the bridge's event, and the scheduled run that looks for Capy activity and sends what is due.
import { boundedText, canonical, seal, sha256hex, signingKey } from './crypto.mjs';
import { CapyError } from './capy.mjs';
import { deliver, HELD, post, projectScope } from './deliveries.mjs';
import { definition as issueActivity, ISSUE_EVENT, ISSUE_SCOPE, scanIssues } from './issues.mjs';
import { definition as threadMention, scanThreads, THREAD_EVENT, THREAD_SCOPE } from './threads.mjs';
import { identityEnabled, identityId } from './identities.mjs';

const LIFETIME_MS = 60 * 60_000, RETAIN_MS = 7 * 24 * 60 * 60_000, LEASE_MS = 3 * 60_000, SCAN_MS = 40_000, SUBSCRIPTIONS = 4;
const MAX_CHALLENGE_BYTES = 4096;
const MINUTE = 60_000, STALE_MS = 5 * MINUTE, FAILING_MS = 10 * MINUTE;
const EXPECTED = 'renew_sub:', LEGACY_EXPECTED = 'renew_by:';
const expectedKey = (grant, id) => EXPECTED + grant + ':' + id;
const expectedKeySql = "? || sub.grant_id || ':' || sub.id";
const expectedValue = (name, task) => name + ':' + task;
// Each event is subscribed to with the one scope it covers.
const SCOPES = { [ISSUE_EVENT]: ISSUE_SCOPE, [THREAD_EVENT]: THREAD_SCOPE };

export class Refused extends Error {
  constructor(reason, code = -32602) { super(reason); this.reason = reason; this.code = code; }
}

export const definitions = () => [issueActivity, threadMention];

function callbackUrl(value, env) {
  let url;
  try { url = new URL(value); } catch { throw new Refused('callback_destination_blocked', -32015); }
  const hosts = (env.CALLBACK_HOSTS ?? '').split(',').map(v => v.trim()).filter(Boolean);
  if (typeof value !== 'string' || value.length > 2048 || url.protocol !== 'https:' || url.username || url.password || url.hash || url.port || !hosts.includes(url.hostname)) {
    throw new Refused('callback_destination_blocked', -32015);
  }
  return url.href;
}

// The authenticated, owner-approved identity selects this agent. Event arguments cannot switch it.
function subscriptionArguments(params, env) {
  const args = params?.arguments, scope = Object.hasOwn(SCOPES, params?.name) && SCOPES[params.name];
  if (!scope) throw new Refused('unknown_event');
  if (!args || typeof args !== 'object' || Object.keys(args).sort().join() !== 'scope,target' || typeof args.target !== 'string' || !Array.isArray(args.scope)) {
    throw new Refused('invalid_subscription_arguments');
  }
  if (args.target !== env.TARGET) throw new Refused('unknown_target');
  if (args.scope.length !== 1 || args.scope[0] !== scope) throw new Refused('unsupported_scope');
  return { target: args.target, scope: [scope] };
}

// A reconnect is a new principal even when its profile, callback and filters match. New IDs
// include the exact grant so old pending receipts can never attach to a replacement connection.
const subscriptionId = async (url, name, args, identity, grant) => 'sub_' + (await sha256hex(canonical({
  version: 2, grant, identity, url, name, arguments: args }))).slice(0, 40);
// Pre-upgrade IDs are retained only while an existing row proves ownership by this same grant.
// This also preserves the authenticated-data ID used by that row's encrypted callback secret.
const legacySubscriptionId = async (url, name, args, identity) => 'sub_' + (await sha256hex(canonical({ url, name, arguments: args,
  ...(identity === 'legacy' ? {} : { identity }) }))).slice(0, 40);
async function renewalId(env, grant, identity, url, name, args, legacy) {
  const owned = await env.DB.prepare('SELECT id FROM subscriptions WHERE id = ? AND grant_id = ? AND identity_id = ? AND name = ? AND args = ? AND callback = ?')
    .bind(legacy, grant, identity, name, canonical(args), url).first();
  return owned ? legacy : subscriptionId(url, name, args, identity, grant);
}
const liveGrant = (grant, identity) => `EXISTS (SELECT 1 FROM oauth_grant_identities gi JOIN oauth_tokens t ON t.grant_id = gi.grant_id
  WHERE gi.grant_id = ${grant} AND gi.identity_id = ${identity} AND t.expires_at > ?)`;
const GRANT = liveGrant('?', '?'), LIVE_SUB = liveGrant('sub.grant_id', 'sub.identity_id');
const AVAILABLE_SUB = 'sub.expires_at > ? AND ' + LIVE_SUB;
const PRUNE_SUBSCRIPTIONS = `DELETE FROM subscriptions AS sub WHERE sub.identity_id = ? AND NOT (${AVAILABLE_SUB})`;
const EXPECTED_GRANT = `substr(s.key, ${EXPECTED.length + 1}, instr(substr(s.key, ${EXPECTED.length + 1}), ':') - 1)`;

async function rememberSubscriptions(env, identity) {
  const { results } = await env.DB.prepare(`SELECT id, grant_id, name, args, callback FROM subscriptions sub WHERE sub.identity_id = ?
    AND NOT EXISTS (SELECT 1 FROM state s WHERE s.identity_id = sub.identity_id AND s.key = ${expectedKeySql})`).bind(identity, EXPECTED).all();
  return [...await Promise.all(results.map(async sub => {
    let args, task = '';
    try { args = JSON.parse(sub.args); } catch { /* malformed rows cannot establish a task match */ }
    if (args) {
      const legacy = await legacySubscriptionId(sub.callback, sub.name, args, identity);
      if (sub.id === legacy || sub.id === await subscriptionId(sub.callback, sub.name, args, identity, sub.grant_id)) task = legacy;
    }
    return env.DB.prepare(`INSERT OR IGNORE INTO state (identity_id, key, value) SELECT identity_id, ?, ? FROM subscriptions
      WHERE identity_id = ? AND id = ? AND grant_id = ? AND name = ? AND args = ? AND callback = ?`)
      .bind(expectedKey(sub.grant_id, sub.id), expectedValue(sub.name, task), identity, sub.id, sub.grant_id, sub.name, sub.args, sub.callback);
  })),
    env.DB.prepare(`DELETE FROM state WHERE identity_id = ? AND key GLOB ? AND EXISTS (SELECT 1 FROM subscriptions sub
      JOIN state s ON s.identity_id = sub.identity_id AND s.key = ${expectedKeySql}
      WHERE sub.identity_id = state.identity_id AND state.key = ? || sub.name AND CAST(state.value AS REAL) = sub.expires_at)`)
      .bind(identity, LEGACY_EXPECTED + '*', EXPECTED, LEGACY_EXPECTED),
  ];
}

// ChatGPT must echo a random challenge signed with the secret it gave us before anything is stored.
async function verify(url, secret, subscription, now) {
  const challenge = crypto.randomUUID();
  let returned;
  try {
    const response = await post(url, secret, subscription, 'verification_' + crypto.randomUUID(), JSON.stringify({ type: 'verification', challenge }), now);
    if (!response.ok) throw new Error();
    returned = JSON.parse(await boundedText(response, MAX_CHALLENGE_BYTES))?.challenge;
  } catch { throw new Refused('challenge_failed', -32015); }
  if (returned !== challenge) throw new Refused('challenge_failed', -32015);
}

// The same grant, callback and arguments renew one subscription (new secret, new expiry).
// An existing pre-upgrade row may keep its ID only for its original grant. Once that row is
// deleted, neither a reconnect nor a later sign-in may reconstruct ownership of its receipts.
export async function subscribe(env, grant, params, now = Date.now()) {
  if (!identityEnabled(env)) throw new Refused('unknown_target');
  const identity = identityId(env);
  const args = subscriptionArguments(params, env), delivery = params.delivery;
  if (delivery?.mode !== 'webhook') throw new Refused('unsupported_delivery');
  try { signingKey(delivery.secret); } catch { throw new Refused('invalid_signing_secret'); }
  const url = callbackUrl(delivery.url, env);
  if (!(await env.DB.prepare('SELECT ' + GRANT + ' AS live').bind(grant, identity, now).first())?.live) throw new Refused('unknown_target');
  // Inspect an owned pre-upgrade row before ordinary expiry cleanup can remove it. The final
  // UPSERT still checks the exact grant; verification cannot authorize a cross-grant takeover.
  const legacy = await legacySubscriptionId(url, params.name, args, identity);
  const id = await renewalId(env, grant, identity, url, params.name, args, legacy);
  await env.DB.batch([...await rememberSubscriptions(env, identity),
    env.DB.prepare('DELETE FROM subscriptions WHERE identity_id = ? AND expires_at <= ?').bind(identity, now)]);
  const count = '(SELECT count(*) FROM subscriptions sub WHERE sub.identity_id = ? AND sub.id != ?';
  const check = Math.max(now, Date.now());
  if (!(await env.DB.prepare('SELECT ' + count + ' AND ' + AVAILABLE_SUB + ') < ? AS room')
    .bind(identity, id, check, check, SUBSCRIPTIONS).first()).room) throw new Refused('admission_cap_reached', -32015);
  await verify(url, delivery.secret, id, now);
  const expires = now + Math.min(typeof params.ttlMs === 'number' && params.ttlMs > 0 ? params.ttlMs : LIFETIME_MS, LIFETIME_MS);
  // The cap is checked again inside the write, so requests racing each other cannot exceed it.
  const encrypted = await seal(delivery.secret, env.SUBSCRIPTION_ENCRYPTION_KEY, id);
  const remembered = await rememberSubscriptions(env, identity), at = Math.max(now, Date.now());
  if (!identityEnabled(env)) throw new Refused('unknown_target');
  // An expired legacy row can disappear during verification and another same-grant request
  // can then choose the new scoped ID. Only one ID may own this logical subscription. Check
  // that in the final write, including rows created after renewalId ran or by a racing caller;
  // the loser must retry rather than resurrect a second callback or move pending receipts.
  const other = 'EXISTS (SELECT 1 FROM subscriptions WHERE identity_id = ? AND grant_id = ? AND name = ? AND args = ? AND callback = ? AND id != ?)';
  const tuple = [identity, grant, params.name, canonical(args), url, id];
  // The grant-free ID identifies the same task for health recovery, never for delivery or authorization.
  const key = expectedKey(grant, id), expectation = expectedValue(params.name, legacy);
  const room = count + ') < ?';
  const batch = await env.DB.batch([
    ...remembered,
    env.DB.prepare(PRUNE_SUBSCRIPTIONS).bind(identity, at, at),
    env.DB.prepare('INSERT INTO subscriptions (id, identity_id, grant_id, name, args, callback, secret, created_at, expires_at) ' +
      'SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ' + room + ' AND ' + GRANT + ' AND ? > ? AND NOT ' + other +
      ' ON CONFLICT(id) DO UPDATE SET secret = excluded.secret, expires_at = excluded.expires_at WHERE subscriptions.identity_id = excluded.identity_id AND subscriptions.grant_id = excluded.grant_id' +
      ' AND subscriptions.name = excluded.name AND subscriptions.args = excluded.args AND subscriptions.callback = excluded.callback')
      .bind(id, identity, grant, params.name, canonical(args), url, encrypted, now, expires, identity, id, SUBSCRIPTIONS, grant, identity, at, expires, at, ...tuple),
    env.DB.prepare('INSERT INTO state (identity_id, key, value) SELECT ?, ?, ? WHERE changes() = 1 ON CONFLICT(identity_id, key) DO UPDATE SET value = excluded.value')
      .bind(identity, key, expectation),
    env.DB.prepare(`DELETE FROM state AS s WHERE changes() = 1 AND s.identity_id = ? AND s.key GLOB ?
      AND ((s.value = ? AND NOT EXISTS (SELECT 1 FROM subscriptions sub WHERE sub.identity_id = s.identity_id AND s.key = ${expectedKeySql}))
        OR (s.value GLOB ? AND NOT ${liveGrant(EXPECTED_GRANT, 's.identity_id')}))`)
      .bind(identity, EXPECTED + '*', expectation, EXPECTED, expectedValue(params.name, '*'), at),
  ]);
  if (!batch[remembered.length + 1].meta.changes) {
    const conflict = await env.DB.prepare('SELECT ' + other + ' AS found').bind(...tuple).first();
    throw new Refused(conflict?.found ? 'subscription_conflict' : 'admission_cap_reached', -32015);
  }
  return { id, refreshBefore: new Date(expires).toISOString(), cursor: null, truncated: false };
}

export async function unsubscribe(env, grant, params) {
  if (!identityEnabled(env)) throw new Refused('unknown_target');
  const identity = identityId(env);
  let ids;
  if (typeof params?.id === 'string') ids = [params.id];
  else {
    let url;
    try { url = new URL(params?.delivery?.url).href; } catch { throw new Refused('invalid_unsubscribe_arguments'); }
    const args = subscriptionArguments(params, env);
    ids = [await subscriptionId(url, params.name, args, identity, grant), await legacySubscriptionId(url, params.name, args, identity)];
  }
  // Cancel while the owned subscription row still supplies authority. An absent row is not
  // permission to cancel orphaned receipts belonging to somebody else's expired connection.
  const now = Date.now();
  await env.DB.batch([...await rememberSubscriptions(env, identity), ...ids.flatMap(id => [
    env.DB.prepare("UPDATE deliveries SET state = 'cancelled', updated_at = ? WHERE sub = ? AND identity_id = ? AND state IN ('pending','sending') AND EXISTS (SELECT 1 FROM subscriptions WHERE id = ? AND grant_id = ? AND identity_id = ? AND " + GRANT + ')')
      .bind(now, id, identity, id, grant, identity, grant, identity, now),
    env.DB.prepare('DELETE FROM subscriptions WHERE id = ? AND grant_id = ? AND identity_id = ? AND ' + GRANT)
      .bind(id, grant, identity, grant, identity, now),
    env.DB.prepare('DELETE FROM state WHERE identity_id = ? AND key = ? AND ' + GRANT)
      .bind(identity, expectedKey(grant, id), grant, identity, now),
  ])]);
  return {};
}

const stateValue = async (env, key) => (await env.DB.prepare('SELECT value FROM state WHERE identity_id = ? AND key = ?').bind(identityId(env), key).first())?.value ?? null;

// Whether the bridge is doing its job, as fixed labels: what GET /health answers and what bridge_status shows.
//   subscription_lapsed  a task subscribed to an event, never unsubscribed, and its subscription ran out unrenewed
//   schedule_stopped     the scheduled run has not happened for five minutes
//   scan_stale, or the last scan's own label (capy_unauthorized, ...)  no scan of Capy has succeeded for ten minutes
//   deliveries_failing   the latest wake was not accepted, or one is on its third attempt or later
//   watch_unreadable     a watched thread has gone or cannot be read
// It reads only this bridge's own records, so it can say nothing when the Worker itself does not run: that is
// seen from outside, as /health not answering.
export async function health(env, now = Date.now()) {
  if (!identityEnabled(env)) return { status: 'degraded', problems: ['identity_disabled'] };
  const identity = identityId(env), deliveryProject = projectScope(env, "json_extract(body, '$.data.projectId')"), watchProject = projectScope(env, 'project');
  const all = async (sql, ...values) => (await env.DB.prepare(sql).bind(...values).all()).results;
  const live = await all('SELECT name, min(created_at) AS since FROM subscriptions sub WHERE identity_id = ? AND ' + AVAILABLE_SUB + ' GROUP BY name', identity, now, now);
  const state = Object.fromEntries((await all("SELECT key, value FROM state WHERE identity_id = ? AND key IN ('last_tick', 'last_scan', 'last_ok_scan')", identity)).map(row => [row.key, row.value]));
  const legacyMatch = 'sub.identity_id = s.identity_id AND s.key = ? || sub.name';
  const missing = await all(`SELECT 1 FROM subscriptions sub WHERE sub.identity_id = ? AND NOT (${AVAILABLE_SUB})
    UNION ALL SELECT 1 FROM state s WHERE s.identity_id = ? AND
    ((s.key GLOB ? AND NOT EXISTS (SELECT 1 FROM subscriptions sub WHERE sub.identity_id = s.identity_id
      AND s.key = ${expectedKeySql} AND ${AVAILABLE_SUB}))
    OR (s.key GLOB ? AND (CAST(s.value AS REAL) > ? OR EXISTS (SELECT 1 FROM subscriptions sub WHERE ${legacyMatch}))
      AND NOT EXISTS (SELECT 1 FROM subscriptions sub WHERE ${legacyMatch} AND CAST(s.value AS REAL) = sub.expires_at AND ${AVAILABLE_SUB}))) LIMIT 1`,
  identity, now, now, identity, EXPECTED + '*', EXPECTED, now, now, LEGACY_EXPECTED + '*', now - LIFETIME_MS, LEGACY_EXPECTED, LEGACY_EXPECTED, now, now);
  const problems = [];
  if (missing.length) problems.push('subscription_lapsed');
  if ((live.length || missing.length) && !(Date.parse(state.last_tick) > now - STALE_MS)) problems.push('schedule_stopped');
  else if (live.length && Math.max(Number(state.last_ok_scan ?? 0), ...live.map(sub => sub.since)) <= now - FAILING_MS) {
    const result = JSON.parse(state.last_scan ?? 'null')?.result;
    problems.push(result && result !== 'ok' ? result : 'scan_stale');
  }
  const [last] = await all("SELECT state FROM deliveries WHERE identity_id = ? AND state IN ('delivered', 'failed', 'refused', 'not_sent') AND updated_at > ? AND " + deliveryProject.sql + ' ORDER BY updated_at DESC LIMIT 1', identity, now - 24 * 60 * MINUTE, ...deliveryProject.values);
  const [retrying] = await all("SELECT 1 FROM deliveries WHERE identity_id = ? AND state IN ('pending', 'sending') AND attempts >= 3 AND " + deliveryProject.sql + ' LIMIT 1', identity, ...deliveryProject.values);
  if (retrying || (last && last.state !== 'delivered')) problems.push('deliveries_failing');
  if ((await all('SELECT 1 FROM watches WHERE identity_id = ? AND problem IS NOT NULL AND ' + watchProject.sql + ' LIMIT 1', identity, ...watchProject.values)).length) problems.push('watch_unreadable');
  return { status: problems.length ? 'degraded' : 'ok', problems };
}

export async function status(env, grant, now = Date.now()) {
  if (!identityEnabled(env)) throw new CapyError('identity_disabled');
  const identity = identityId(env), project = projectScope(env, 'project'), deliveryProject = projectScope(env, "json_extract(body, '$.data.projectId')");
  const one = async (sql, ...values) => Object.values(await env.DB.prepare(sql).bind(...values).first())[0];
  const sent = (await env.DB.prepare('SELECT state, count(*) AS n FROM deliveries WHERE identity_id = ? AND created_at > ? AND ' + deliveryProject.sql + ' GROUP BY state')
    .bind(identity, now - 24 * 60 * MINUTE, ...deliveryProject.values).all()).results;
  return {
    target: env.TARGET,
    health: await health(env, now),
    active_subscriptions: await one('SELECT count(*) FROM subscriptions WHERE identity_id = ? AND grant_id = ? AND expires_at > ?', identity, grant, now),
    issues_watched: await one('SELECT count(*) FROM issues WHERE identity_id = ? AND ' + project.sql, identity, ...project.values),
    threads_watched: await one('SELECT count(*) FROM watches WHERE identity_id = ? AND ' + project.sql, identity, ...project.values),
    issues_waiting: await one('SELECT count(*) FROM issues WHERE identity_id = ? AND NOT (seen_updated_at IS updated_at AND assigned = seen_assigned AND mentioned = seen_mentioned) AND ' + project.sql, identity, ...project.values),
    last_scan: JSON.parse(await stateValue(env, 'last_scan') ?? 'null'),
    deliveries_last_day: Object.fromEntries(sent.map(row => [row.state, row.n])),
    last_tick: await stateValue(env, 'last_tick'),
  };
}

// Looks for Capy activity, for as long as a task is subscribed, and only for the events subscribed to.
// The whole scan gets forty seconds, well inside the lease it runs under. One run at a time holds the lease, so overlapping
// scheduled runs never read the same issue twice. The lease value is its own expiry time, which no later lease
// can share, and every write the scan makes, including giving the lease back, requires that value to still be
// there. Without a subscription nothing is read: the next scan after a task subscribes again finds whatever
// happened in between.
async function scan(env, now) {
  const identity = identityId(env);
  const live = (await env.DB.prepare('SELECT id, name FROM subscriptions WHERE identity_id = ? AND expires_at > ?').bind(identity, now).all()).results;
  const subs = name => live.filter(row => row.name === name).map(row => row.id);
  if (!live.length || !env.CAPY_API_KEY || now < Number(await stateValue(env, 'capy_pause_until'))) return;
  const lease = String(now + LEASE_MS);
  const won = await env.DB.prepare("INSERT INTO state (identity_id, key, value) VALUES (?, 'scan_lease', ?) ON CONFLICT(identity_id, key) DO UPDATE SET value = excluded.value WHERE CAST(state.value AS INTEGER) <= ?")
    .bind(identity, lease, now).run();
  if (!won.meta.changes) return;
  // A scan counts as ok only once everything subscribed to has been looked at; one that stops for a reason
  // nobody expected is recorded as failed.
  const outcome = { at: new Date(now).toISOString(), result: 'scan_failed', checked: 0, woke: 0 };
  let pause = 0;
  try {
    const held = { lease, deadline: Date.now() + SCAN_MS };
    let complete = true;
    for (const [name, look] of [[ISSUE_EVENT, scanIssues], [THREAD_EVENT, scanThreads]]) {
      if (!subs(name).length) continue;
      const found = await look(env, subs(name), now, held);
      outcome.checked += found.checked;
      outcome.woke += found.woke;
      complete = complete && found.complete !== false;
    }
    outcome.result = complete ? 'ok' : 'scan_incomplete';
  }
  catch (e) {
    if (!(e instanceof CapyError)) throw e;
    outcome.result = e.reason;
    // Back off when Capy says to, and when the key is refused, rather than asking again every minute.
    if (e.status === 429) pause = now + Math.min(Math.max((e.retryAfter ?? 0) * 1000, MINUTE), 15 * MINUTE);
    if (e.status === 401 || e.status === 403) pause = now + 10 * MINUTE;
  } finally {
    const record = (key, value) => env.DB.prepare('INSERT INTO state (identity_id, key, value) SELECT ?, ?, ? WHERE ' + HELD + ' ON CONFLICT(identity_id, key) DO UPDATE SET value = excluded.value').bind(identity, key, String(value), lease, identity);
    await env.DB.batch([record('last_scan', JSON.stringify(outcome)), record('capy_pause_until', pause), ...(outcome.result === 'ok' ? [record('last_ok_scan', now)] : []),
      env.DB.prepare("UPDATE state SET value = '0' WHERE identity_id = ? AND key = 'scan_lease' AND value = ?").bind(identity, lease)]);
  }
  console.log(JSON.stringify({ event: 'scan', identity, ...outcome }));
}

// One scheduled run: clear what has expired, look for news, send what is due.
export async function tick(env, now = Date.now()) {
  if (!identityEnabled(env)) return;
  const identity = identityId(env);
  const started = Date.now(), clock = () => now + Date.now() - started;
  await env.DB.batch([
    ...await rememberSubscriptions(env, identity),
    env.DB.prepare(PRUNE_SUBSCRIPTIONS).bind(identity, now, now),
    env.DB.prepare('DELETE FROM oauth_requests WHERE expires_at <= ?').bind(now),
    env.DB.prepare('DELETE FROM oauth_tokens WHERE expires_at <= ?').bind(now),
    env.DB.prepare('DELETE FROM oauth_spent_refresh WHERE expires_at <= ?').bind(now),
    env.DB.prepare("DELETE FROM deliveries WHERE identity_id = ? AND state NOT IN ('pending', 'sending') AND updated_at <= ?").bind(identity, now - RETAIN_MS),
  ]);
  try { await scan(env, now); } catch { console.error(JSON.stringify({ event: 'scan_failed' })); }
  const due = await deliver(env, clock);
  await env.DB.prepare("INSERT INTO state (identity_id, key, value) VALUES (?, 'last_tick', ?) ON CONFLICT(identity_id, key) DO UPDATE SET value = excluded.value").bind(identity, new Date(now).toISOString()).run();
  console.log(JSON.stringify({ event: 'tick', identity, due }));
  // One line when the bridge becomes degraded, changes what is wrong, or recovers; nothing while it stays as it was.
  const { problems } = await health(env, now), is = problems.join(), was = await stateValue(env, 'health') ?? '';
  if (is === was) return;
  await env.DB.prepare("INSERT INTO state (identity_id, key, value) VALUES (?, 'health', ?) ON CONFLICT(identity_id, key) DO UPDATE SET value = excluded.value").bind(identity, is).run();
  console.log(JSON.stringify({ event: is ? 'degraded' : 'recovered', identity, problems }));
}
