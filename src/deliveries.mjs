// Signed posts to ChatGPT's callback, the queue of wakes waiting to be sent, and retries.
import { open, randomToken, signWebhook } from './crypto.mjs';
import { identityEnabled, identityId, projectAllowed } from './identities.mjs';
import { clientProfile, clientProfileOfGrant } from './oauth.mjs';

const CALLBACK_MS = 10_000, STUCK_MS = 2 * 60_000, WAKES_PER_HOUR = 12, PER_RUN = 20, HOLD_MS = 24 * 60 * 60_000;
// Both timestamps are supplied from the current clock. Stored rows alone do not
// establish permission: expiration and a revoked OAuth grant stop delivery even
// when the scheduled cleanup has not run. Renewal can make a held row due again.
// Current callback and client policy is enforced before admission and dispatch.
// A removed or disabled destination stays pending without spending an attempt;
// unsubscribe or grant revocation also stops delivery through the live SQL fence.
const SUBSCRIBED = `EXISTS (SELECT 1 FROM subscriptions s WHERE s.id = deliveries.sub
  AND s.identity_id = deliveries.identity_id AND s.expires_at > ?
  AND EXISTS (SELECT 1 FROM oauth_grant_identities gi WHERE gi.grant_id = s.grant_id AND gi.identity_id = s.identity_id)
  AND EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.grant_id = s.grant_id
    AND t.kind IN ('access','refresh') AND t.expires_at > ?))`;
// Minutes to wait before each further attempt. After the last one the delivery is recorded as failed.
const RETRY_MINUTES = [1, 2, 5, 15, 60];

export async function signedHeaders(secret, subscription, id, body, now) {
  const seconds = String(Math.floor(now / 1000));
  return { 'Content-Type': 'application/json', 'webhook-id': id, 'webhook-timestamp': seconds,
    'webhook-signature': await signWebhook(secret, id, seconds, body), 'X-MCP-Subscription-Id': subscription };
}

// Callback verification has no stored subscription yet. Keep its signed-post
// helper independent from the delivery queue's final authorization fence.
export async function post(url, secret, subscription, id, body, now) {
  const headers = await signedHeaders(secret, subscription, id, body, now);
  return fetch(url, { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(CALLBACK_MS), body, headers });
}

// True in SQL only while the scan holding this lease value still holds it. Every write a scan makes carries it,
// so a scan that overran and was replaced can no longer change anything.
export const HELD = "EXISTS (SELECT 1 FROM state WHERE key = 'scan_lease' AND value = ? AND identity_id = ?)";

// True for a delivery that is not about a watched thread, or whose watch still stands. A thread removed from the
// watch list, or removed and added again, no longer has the watch its waiting wakes were found under.
const STANDING = '(watch IS NULL OR EXISTS (SELECT 1 FROM watches WHERE enrollment = deliveries.watch AND identity_id = deliveries.identity_id))';

// Expressions are internal SQL constants, never tool arguments. A profile's configured project
// boundary also applies to already stored watches, issue snapshots and pending callbacks.
export function projectScope(env, expression) {
  const projects = env.CAPY_PROJECT_IDS ?? '*';
  if (projects === '*') return { sql: '1', values: [] };
  if (!Array.isArray(projects) || projects.length > 100 || projects.some(id => typeof id !== 'string' || !id.length))
    throw new Error('identity_configuration_invalid');
  return projects.length ? { sql: `${expression} IN (${projects.map(() => '?').join(',')})`, values: projects }
    : { sql: '0', values: [] };
}

// Enrollment checked the callback against the policy of that moment. Dispatch checks today's:
// a destination removed from CALLBACK_HOSTS, or ChatGPT removed from OAUTH_CLIENTS, gets nothing.
// Waiting rows are held without an attempt and lapse with their subscription.
const callbackHosts = env => String(env.CALLBACK_HOSTS ?? '').split(',').map(v => v.trim()).filter(Boolean);
const chatgptEnabled = env => clientProfile(['https://chatgpt.com/connector_platform_oauth_redirect'], env) === 'chatgpt';
// The subscription's own sign-in must still belong to an enabled ChatGPT client. A grant whose
// client is unknown, missing, or no longer enabled gets nothing, whatever the Worker-wide setting.
async function chatgptGrant(env, sub, identity, clock) {
  const held = await env.DB.prepare('SELECT grant_id FROM subscriptions WHERE id = ? AND identity_id = ?').bind(sub, identity).first();
  return Boolean(held?.grant_id) && await clientProfileOfGrant(env, held.grant_id, clock()) === 'chatgpt';
}
export function callbackPermitted(env, value) {
  try {
    const url = new URL(value);
    return typeof value === 'string' && value === url.href && value.length <= 2048 && url.protocol === 'https:' && !url.port &&
      !url.username && !url.password && !url.hash && callbackHosts(env).includes(url.hostname) && chatgptEnabled(env);
  } catch { return false; }
}
// Ineligible rows are left out before the per-run limit, so they cannot crowd out a wake that
// may be sent. A profile holds a handful of subscriptions; grants past this bound are not sent to.
const GRANTS_CHECKED = 16;
async function destinationScope(env, identity, now) {
  const prefixes = callbackHosts(env).slice(0, 50).map(host => 'https://' + host + '/');
  if (!prefixes.length || !chatgptEnabled(env)) return { sql: '0', values: [] };
  const held = (await env.DB.prepare('SELECT DISTINCT grant_id FROM subscriptions WHERE identity_id = ? ORDER BY grant_id LIMIT ?')
    .bind(identity, GRANTS_CHECKED).all()).results;
  const grants = [];
  for (const { grant_id: grant } of held) if (await clientProfileOfGrant(env, grant, now) === 'chatgpt') grants.push(grant);
  if (!grants.length) return { sql: '0', values: [] };
  return { sql: `EXISTS (SELECT 1 FROM subscriptions s WHERE s.id = deliveries.sub AND s.identity_id = deliveries.identity_id
    AND s.grant_id IN (${grants.map(() => '?').join(',')})
    AND (${prefixes.map(() => 'substr(s.callback, 1, length(?)) = ?').join(' OR ')}))`, values: [...grants, ...prefixes.flatMap(prefix => [prefix, prefix])] };
}

const sourceKind = event => event?.name === 'capy.thread.mention' ? 'thread' : event?.name === 'capy.issue.activity' ? 'issue' : null;
const STORED_KIND = "COALESCE(deliveries.source_kind, CASE json_extract(deliveries.body, '$.name') WHEN 'capy.thread.mention' THEN 'thread' WHEN 'capy.issue.activity' THEN 'issue' END)";
const STORED_PROJECT = "json_extract(deliveries.body, '$.data.projectId')";

// Ownership does not lapse when an owner or capability expires. A persistent owner record
// suppresses legacy broadcasts across every principal, including old queued deliveries.
function unowned(env, kindExpression, sourceExpression) {
  const namespace = env.OWNERSHIP_NAMESPACE;
  const validNamespace = typeof namespace === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(namespace);
  if (env.OWNERSHIP_ENABLED === 'true' && !validNamespace)
    throw new Error('ownership_configuration_invalid');
  // Switching the feature off never reopens owned work to a legacy broadcast. If a rollback
  // also removes the namespace, conservatively match every namespace in the shared database.
  return { sql: `NOT EXISTS (SELECT 1 FROM ownership_resources r WHERE ${validNamespace ? 'r.namespace = ? AND ' : ''}
    r.resource_kind = ${kindExpression} AND r.resource_id = ${sourceExpression})`, values: validNamespace ? [namespace] : [] };
}

// Statements that queue one event for each subscription. The event id is the same for the same changes, so it is
// queued once however often it is found, and a source that has already caused twelve wakes in the hour is skipped.
// A thread event names the watch that found it and is queued only if that watch still stands.
export function queue(env, event, source, subs, now, lease, watch = null) {
  if (!identityEnabled(env) || !projectAllowed(env, event?.data?.projectId)) return [];
  const identity = identityId(env), kind = sourceKind(event), body = JSON.stringify(event);
  if (!kind) return [];
  const free = unowned(env, '?', '?');
  return subs.map(sub => env.DB.prepare(
    "INSERT OR IGNORE INTO deliveries (event_id, sub, identity_id, source, source_kind, watch, body, state, next_at, created_at, updated_at) SELECT ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ? " +
    'WHERE (SELECT count(*) FROM deliveries WHERE identity_id = ? AND sub = ? AND source = ? AND created_at > ?) < ? AND ' + HELD +
    ' AND EXISTS (SELECT 1 FROM subscriptions WHERE id = ? AND identity_id = ?)' +
    ' AND (? IS NULL OR EXISTS (SELECT 1 FROM watches WHERE enrollment = ? AND identity_id = ?)) AND ' + free.sql)
    .bind(event.eventId, sub, identity, source, kind, watch, body, now, now, now, identity, sub, source, now - 60 * 60_000,
      WAKES_PER_HOUR, lease, identity, sub, identity, watch, watch, identity, ...free.values, kind, source));
}

// Sends what is due. The list of due rows is only a list of candidates: each is claimed with a write that checks
// again that it is still pending and still due, and everything used afterwards (body, attempt count, callback,
// secret) is read at or after the claim. So overlapping runs cannot both post a row, and a row another run has
// just deferred is not sent early. No answer, a timeout, 408, 429 and 5xx are retried; any other refusal is
// final. A wake is a prompt to re-read the source, so a retry after an answer that was lost may wake the task
// twice rather than not at all. A wake whose subscription ran out is kept, unsent and with no attempt used, for
// the task to subscribe again, and dropped after a day; unsubscribing cancels what was waiting at once.
// A wake whose watch has been removed is cancelled instead of sent. Decryption
// and signing happen BEFORE the final database fence. That fence checks the
// current subscription, expiry, live OAuth grant, watch, claim and signing-key
// snapshot. A renewal that replaced the encrypted key defers this attempt so the
// next run signs with its new key; extending the same row's expiry is allowed.
// Revocation after this final fence cannot recall a fetch already starting. An
// explicit unsubscribe also cancels rows being signed, without reviving them on
// completion. Legacy subscription ownership/renewal semantics are unchanged.
//
// clock gives the time now, not the time the run started: a run can last minutes, and a claim stamped with its
// start time would look abandoned to the next run while its post was still in flight. A post lasts at most ten
// seconds, so only a run that died leaves a row in 'sending' for two minutes.
export async function deliver(env, clock) {
  if (!identityEnabled(env)) return 0;
  const identity = identityId(env);
  const start = clock();
  await env.DB.prepare("UPDATE deliveries SET state = 'pending', claim = NULL, updated_at = ? WHERE identity_id = ? AND state = 'sending' AND updated_at <= ?").bind(start, identity, start - STUCK_MS).run();
  await env.DB.prepare("UPDATE deliveries SET state = 'cancelled', claim = NULL, updated_at = ? WHERE identity_id = ? AND state = 'pending' AND NOT " + STANDING).bind(clock(), identity).run();
  const expireAt = clock();
  await env.DB.prepare("UPDATE deliveries SET state = 'cancelled', updated_at = ? WHERE identity_id = ? AND state = 'pending' AND created_at <= ? AND NOT " + SUBSCRIBED)
    .bind(expireAt, identity, expireAt - HOLD_MS, expireAt, expireAt).run();
  const destination = await destinationScope(env, identity, clock());
  const dueAt = clock();
  const free = unowned(env, STORED_KIND, 'deliveries.source'), project = projectScope(env, STORED_PROJECT);
  const due = (await env.DB.prepare("SELECT event_id, sub FROM deliveries WHERE identity_id = ? AND state = 'pending' AND next_at <= ? AND " + SUBSCRIBED +
    ' AND ' + project.sql + ' AND ' + free.sql + ' AND ' + destination.sql + ' ORDER BY created_at LIMIT ?')
    .bind(identity, dueAt, dueAt, dueAt, ...project.values, ...free.values, ...destination.values, PER_RUN).all()).results;
  for (const { event_id: id, sub } of due) {
    const claim = randomToken(), claimedAt = clock();
    const claimed = await env.DB.prepare("UPDATE deliveries SET state = 'sending', claim = ?, updated_at = ? " +
      "WHERE event_id = ? AND sub = ? AND identity_id = ? AND state = 'pending' AND next_at <= ? AND " + STANDING + ' AND ' + SUBSCRIBED + ' RETURNING body, attempts')
      .bind(claim, claimedAt, id, sub, identity, claimedAt, claimedAt, claimedAt).first();
    if (!claimed) continue;
    const to = await env.DB.prepare('SELECT callback, secret FROM subscriptions WHERE id = ? AND identity_id = ?').bind(sub, identity).first();
    // Claiming/signing is not a delivery attempt. Only the final fence reserves
    // one; if the clock crosses expiry while that DB response returns, undo the
    // reservation without a fetch. A unique claim keeps old signers fenced out.
    let state = 'pending', status = null, wait = 0, reserved = false, attempted = false;
    if (to) {
      let headers;
      try {
        const secret = await open(to.secret, env.SUBSCRIPTION_ENCRYPTION_KEY, sub);
        headers = await signedHeaders(secret, sub, id, claimed.body, clock());
      } catch { state = 'not_sent'; }
      if (headers && identityEnabled(env) && callbackPermitted(env, to.callback) && await chatgptGrant(env, sub, identity, clock)) {
        const guardAt = clock();
        const finalFree = unowned(env, STORED_KIND, 'deliveries.source'), finalProject = projectScope(env, STORED_PROJECT);
        const ready = await env.DB.prepare(`UPDATE deliveries SET attempts = attempts + 1, updated_at = ?
          WHERE event_id = ? AND sub = ? AND identity_id = ? AND state = 'sending' AND claim = ? AND updated_at > ?
            AND ${STANDING} AND ${SUBSCRIBED}
            AND ${finalProject.sql} AND ${finalFree.sql}
            AND EXISTS (SELECT 1 FROM subscriptions WHERE id = deliveries.sub AND identity_id = deliveries.identity_id AND callback = ? AND secret = ?)
          RETURNING attempts,
            (SELECT expires_at FROM subscriptions WHERE id = deliveries.sub) AS subscription_expires_at,
            (SELECT MAX(t.expires_at) FROM oauth_tokens t JOIN subscriptions s ON s.grant_id = t.grant_id
              WHERE s.id = deliveries.sub AND t.kind IN ('access','refresh')) AS grant_expires_at`)
          .bind(guardAt, id, sub, identity, claim, guardAt - STUCK_MS, guardAt, guardAt,
            ...finalProject.values, ...finalFree.values, to.callback, to.secret).first();
        reserved = Boolean(ready);
        const sendAt = clock();
        // No await (including cryptography) occurs between this fresh check and
        // fetch. Revocation after the database fence remains an in-flight race.
        if (ready && identityEnabled(env) && callbackPermitted(env, to.callback) && projectAllowed(env, JSON.parse(claimed.body)?.data?.projectId) &&
          ready.subscription_expires_at > sendAt && ready.grant_expires_at > sendAt && guardAt + STUCK_MS > sendAt) {
          attempted = true;
          try {
            const response = await fetch(to.callback, { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(CALLBACK_MS), body: claimed.body, headers });
            status = response.status;
            await response.body?.cancel();
          } catch { /* no answer */ }
          wait = RETRY_MINUTES[ready.attempts - 1] ?? 0;
          if (status !== null && status >= 200 && status < 300) state = 'delivered';
          else if (status !== null && status !== 408 && status !== 429 && status < 500) state = 'refused';
          else state = wait ? 'pending' : 'failed';
        }
      }
    }
    // Preserve an explicit cancellation made while this attempt was in flight.
    // Only this unique claim may finish or roll back its attempt reservation.
    const done = clock();
    const finished = await env.DB.prepare(`UPDATE deliveries SET
        state = CASE WHEN state = 'cancelled' THEN 'cancelled' WHEN ? = 0 AND NOT ${STANDING} THEN 'cancelled' ELSE ? END,
        status = CASE WHEN ? = 1 THEN ? ELSE status END, attempts = attempts - ?, claim = NULL, next_at = ?, updated_at = ?
        WHERE event_id = ? AND sub = ? AND identity_id = ? AND claim = ? AND state IN ('sending','cancelled') RETURNING state, status, attempts`)
      .bind(Number(attempted), state, Number(attempted), status, Number(reserved && !attempted),
        state === 'pending' ? done + wait * 60_000 : done, done, id, sub, identity, claim).first();
    if (finished) console.log(JSON.stringify({ event: 'delivery', id, state: finished.state, status: finished.status, attempt: finished.attempts }));
  }
  return due.length;
}
