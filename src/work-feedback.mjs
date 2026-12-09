// Feedback follows a persistent resource owner to its exact verified worker callback.
// It does not turn a Capy reply into a completed queue job or transfer responsibility.
import { capy, CapyError } from './capy.mjs';
import { canonical, open, randomToken, sha256hex, signWebhook } from './crypto.mjs';
import { authenticateCrewWorker } from './crew.mjs';
import { identityEnabled, identityId, projectAllowed } from './identities.mjs';
import { isBridgeAuthored } from './bridge-authors.mjs';
import { resolveWorkResource } from './capy-access.mjs';
import { position } from './threads.mjs';
import { clientProfile } from './oauth.mjs';

const DAY = 86_400_000, HOUR = 3_600_000, LEASE = 60_000, RETRIES = [60_000, 120_000, 300_000, 900_000, HOUR];
const AUTHORITY = 'notification_only_recheck_user_authorization';
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,190}$/;
const enabled = env => env.OWNERSHIP_ENABLED === 'true' && env.DOT_ROUTING_ENABLED === 'true' && identityEnabled(env)
  && clientProfile(['https://chatgpt.com/connector_platform_oauth_redirect'], env) === 'chatgpt';
const sql = (env, query, ...values) => env.DB.prepare(query).bind(...values);
const resourceValues = r => [r.namespace, r.resource_kind, r.resource_id];
const ownerGuard = `EXISTS (SELECT 1 FROM ownership_resources r WHERE r.namespace=? AND r.resource_kind=? AND r.resource_id=?
  AND r.epoch=? AND r.owner_identity_id=? AND r.owner_grant_id=? AND r.owner_worker_id=?)`;
const ownerValues = r => [...resourceValues(r), r.epoch, r.owner_identity_id, r.owner_grant_id, r.owner_worker_id];
const view = n => ({ notification_id: n.id, kind: 'work_feedback', worker_id: n.worker_id,
  resource: { kind: n.resource_kind, id: n.resource_id, ref: n.resource_ref, project_id: n.project_id },
  epoch: n.epoch, observed_at: new Date(n.created_at).toISOString(), changes: JSON.parse(n.changes), authority: AUTHORITY });

async function scanOne(env, owner, deadline) {
  if (!enabled(env) || !projectAllowed(env, owner.project_id)) return;
  const at = Date.now(), lease = randomToken(18), floor = owner.feedback_floor ?? owner.updated_at;
  await sql(env, `INSERT INTO work_feedback_state (namespace,resource_kind,resource_id,epoch)
    VALUES (?,?,?,?) ON CONFLICT(namespace,resource_kind,resource_id) DO UPDATE SET epoch=excluded.epoch,
    cursor=NULL,seen='{}',checked_at=0,lease=NULL,lease_until=0,problem=NULL WHERE work_feedback_state.epoch<excluded.epoch`,
  ...resourceValues(owner), owner.epoch).run();
  const state = await sql(env, `UPDATE work_feedback_state SET lease=?,lease_until=?
    WHERE namespace=? AND resource_kind=? AND resource_id=? AND epoch=? AND lease_until<=? RETURNING *`,
  lease, at + LEASE, ...resourceValues(owner), owner.epoch, at).first();
  if (!state) return;
  try {
    const resource = await resolveWorkResource(env, { kind: owner.resource_kind, id: owner.resource_ref });
    if (resource.id !== owner.resource_id || resource.project_id !== owner.project_id) throw new Error('resource_changed');
    let page;
    if (owner.resource_kind === 'thread') {
      try {
        page = await capy(env, '/threads/' + owner.resource_ref + '/messages',
          { limit: 50, after: state.cursor ?? position(floor) }, deadline);
      } catch (error) {
        // Some deployments reject a time-position cursor. Catch up from the documented
        // oldest page instead; timestamps still keep all pre-claim history quiet.
        if (state.cursor || !(error instanceof CapyError) || ![400, 422].includes(error.status)) throw error;
        page = await capy(env, '/threads/' + owner.resource_ref + '/messages', { limit: 50 }, deadline);
      }
    } else page = await capy(env, '/issues/' + owner.resource_ref + '/comments', {}, deadline);
    if (!Array.isArray(page.items) || page.items.length > 1000) throw new Error('invalid_page');
    const seen = JSON.parse(state.seen), currentIssueFingerprints = {}, changes = [];
    for (const item of page.items) {
      if (!ID.test(item?.id ?? '')) continue;
      const source = owner.resource_kind === 'issue' ? 'comment' : item.source;
      if (!['comment', 'user', 'assistant'].includes(source)) continue;
      const root = ID.test(item.editOf ?? '') ? item.editOf : item.id;
      const stamp = await sha256hex(canonical([item.id, item.text ?? item.body ?? '', item.editedAt ?? null]));
      const was = seen[root], occurred = Date.parse(item.editedAt ?? item.createdAt);
      if (was !== stamp && !isBridgeAuthored(env, item) && Number.isFinite(occurred) && occurred > floor) {
        changes.push({ message_id: item.id, source, occurred_at: new Date(occurred).toISOString() });
      }
      seen[root] = stamp;
      currentIssueFingerprints[root] = stamp;
    }
    const cursor = owner.resource_kind === 'thread' ? page.cursor ?? page.items.at(-1)?.id ?? state.cursor : null;
    const now = Date.now(), statements = [], notificationIds = [];
    // References only. No prompt, reply text, credentials, or broad recipient list enters a callback.
    for (let offset = 0; offset < changes.length; offset += 100) {
      const group = changes.slice(offset, offset + 100);
      const id = 'wfb_' + await sha256hex(canonical([...ownerValues(owner), group]));
      notificationIds.push(id);
      statements.push(sql(env, `INSERT OR IGNORE INTO work_feedback_notifications
        (id,namespace,resource_kind,resource_id,resource_ref,project_id,epoch,identity_id,grant_id,worker_id,changes,created_at)
        SELECT ?,?,?,?,?,?,?,?,?,?,?,? WHERE ${ownerGuard}
          AND EXISTS (SELECT 1 FROM work_feedback_state f WHERE f.namespace=? AND f.resource_kind=? AND f.resource_id=?
            AND f.epoch=? AND f.lease=? AND f.lease_until>?)
          AND (SELECT COUNT(*) FROM work_feedback_notifications)<4096`,
      id, ...resourceValues(owner), owner.resource_ref, owner.project_id, owner.epoch, owner.owner_identity_id,
      owner.owner_grant_id, owner.owner_worker_id, JSON.stringify(group), now,
      ...ownerValues(owner), ...resourceValues(owner), owner.epoch, lease, now));
    }
    if (notificationIds.length) {
      // If admission is full, deliberately fail this transaction. Neither the new inbox
      // entries nor the scan cursor may commit partially and silently lose unread feedback.
      statements.push(sql(env, `UPDATE work_feedback_state SET seen=NULL WHERE namespace=? AND resource_kind=? AND resource_id=?
        AND epoch=? AND lease=? AND lease_until>? AND ${ownerGuard}
        AND (SELECT COUNT(*) FROM work_feedback_notifications WHERE id IN (${notificationIds.map(() => '?').join(',')}))<?`,
      ...resourceValues(owner), owner.epoch, lease, now, ...ownerValues(owner), ...notificationIds, notificationIds.length));
    }
    statements.push(sql(env, `UPDATE work_feedback_state SET cursor=?,seen=?,checked_at=?,problem=NULL,lease=NULL,lease_until=0
      WHERE namespace=? AND resource_kind=? AND resource_id=? AND epoch=? AND lease=? AND lease_until>? AND ${ownerGuard}`,
    cursor, JSON.stringify(owner.resource_kind === 'issue' ? currentIssueFingerprints : Object.fromEntries(Object.entries(seen).slice(-200))), now, ...resourceValues(owner), owner.epoch,
    lease, now, ...ownerValues(owner)));
    await env.DB.batch(statements);
  } catch {
    await sql(env, `UPDATE work_feedback_state SET checked_at=?,problem='feedback_read_unavailable',lease=NULL,lease_until=0
      WHERE namespace=? AND resource_kind=? AND resource_id=? AND epoch=? AND lease=?`,
    Date.now(), ...resourceValues(owner), owner.epoch, lease).run();
  }
}

const finalGuard = `SELECT MIN(s.expires_at,w.expires_at,d.lease_until,n.created_at+${DAY},
    (SELECT MAX(t.expires_at) FROM oauth_tokens t WHERE t.grant_id=n.grant_id)) AS valid_until
  FROM work_feedback_deliveries d JOIN work_feedback_notifications n ON n.id=d.notification_id
  JOIN crew_subscriptions s ON s.id=d.sub_id AND s.grant_id=n.grant_id AND s.worker_id=n.worker_id
  JOIN crew_workers w ON w.id=n.worker_id AND w.grant_id=n.grant_id
  JOIN oauth_grant_identities gi ON gi.grant_id=n.grant_id AND gi.identity_id=n.identity_id
  JOIN ownership_resources r ON r.namespace=n.namespace AND r.resource_kind=n.resource_kind AND r.resource_id=n.resource_id
    AND r.epoch=n.epoch AND r.owner_identity_id=n.identity_id AND r.owner_grant_id=n.grant_id AND r.owner_worker_id=n.worker_id
  WHERE n.id=? AND s.id=? AND n.identity_id=? AND n.namespace=? AND n.project_id=r.project_id AND n.created_at>?
    AND d.state='sending' AND d.lease=? AND d.lease_until>? AND s.revision=? AND s.expires_at>?
    AND w.revoked_at IS NULL AND w.expires_at>?
    AND EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.grant_id=n.grant_id AND t.expires_at>?)`;

function callbackAllowed(env, value) {
  try {
    const url = new URL(value);
    return value === url.href && value.length <= 2048 && url.protocol === 'https:' && !url.port && !url.username && !url.password && !url.hash
      && String(env.CALLBACK_HOSTS ?? '').split(',').map(v => v.trim()).includes(url.hostname);
  } catch { return false; }
}

export async function deliverWorkFeedback(env) {
  if (!enabled(env)) return 0;
  const now = Date.now(), identity = identityId(env);
  await env.DB.batch([
    sql(env, "DELETE FROM work_feedback_notifications WHERE created_at<=?", now - DAY),
    sql(env, "DELETE FROM work_feedback_deliveries WHERE created_at<=?", now - DAY),
    sql(env, "UPDATE work_feedback_deliveries SET state='pending',lease=NULL WHERE state='sending' AND lease_until<=?", now),
    sql(env, `INSERT OR IGNORE INTO work_feedback_deliveries (notification_id,sub_id,state,next_at,created_at,updated_at)
      SELECT n.id,s.id,'pending',?,?,? FROM work_feedback_notifications n JOIN crew_subscriptions s
        ON s.worker_id=n.worker_id AND s.grant_id=n.grant_id WHERE n.identity_id=? AND n.namespace=? AND s.expires_at>? AND n.created_at>?
        AND NOT EXISTS (SELECT 1 FROM work_feedback_deliveries d WHERE d.notification_id=n.id AND d.sub_id=s.id)
      ORDER BY n.created_at LIMIT 64`, now, now, now, identity, env.OWNERSHIP_NAMESPACE, now, now - DAY),
  ]);
  const due = (await sql(env, `SELECT d.notification_id,d.sub_id FROM work_feedback_deliveries d
    JOIN work_feedback_notifications n ON n.id=d.notification_id
    WHERE d.state='pending' AND d.next_at<=? AND n.identity_id=? AND n.namespace=? ORDER BY d.created_at LIMIT 12`, now, identity, env.OWNERSHIP_NAMESPACE).all()).results;
  let sent = 0;
  for (const item of due) {
    if (!enabled(env)) break;
    const at = Date.now(), lease = randomToken(18);
    const claimed = await sql(env, `UPDATE work_feedback_deliveries SET state='sending',lease=?,lease_until=?,updated_at=?
      WHERE notification_id=? AND sub_id=? AND state='pending' AND next_at<=? RETURNING attempts`,
    lease, at + LEASE, at, item.notification_id, item.sub_id, at).first();
    if (!claimed) continue;
    const snapshot = await sql(env, `SELECT n.*,s.callback,s.secret,s.revision FROM work_feedback_notifications n JOIN crew_subscriptions s
      ON s.worker_id=n.worker_id AND s.grant_id=n.grant_id WHERE n.id=? AND s.id=? AND n.identity_id=? AND n.namespace=?`,
    item.notification_id, item.sub_id, identity, env.OWNERSHIP_NAMESPACE).first();
    let status = null, state = 'cancelled', attempted = false, reservedAttempt = false, attempts = claimed.attempts;
    if (snapshot && projectAllowed(env, snapshot.project_id) && callbackAllowed(env, snapshot.callback)) {
      try {
        // Re-resolve live Capy access before a callback as well as before scanning. A prior
        // successful read never grants permanent access after a project move or revocation.
        const resource = await resolveWorkResource(env, { kind: snapshot.resource_kind, id: snapshot.resource_ref });
        if (resource.id !== snapshot.resource_id || resource.project_id !== snapshot.project_id) throw new Error();
        const secret = await open(snapshot.secret, env.SUBSCRIPTION_ENCRYPTION_KEY, item.sub_id);
        const body = JSON.stringify({ eventId: snapshot.id, name: 'capy.worker.activity', timestamp: new Date(snapshot.created_at).toISOString(),
          data: { worker_id: snapshot.worker_id, notification_id: snapshot.id, kind: 'work_feedback', authority: AUTHORITY } });
        const seconds = String(Math.floor(Date.now() / 1000)), signature = await signWebhook(secret, snapshot.id, seconds, body), checked = Date.now();
        const fence = await sql(env, `WITH eligible AS (${finalGuard})
          UPDATE work_feedback_deliveries SET attempts=attempts+1,updated_at=?,last_attempt_at=?,attempt_token=? WHERE notification_id=? AND sub_id=? AND state='sending'
            AND lease=? AND (SELECT valid_until FROM eligible)>?
            AND (SELECT COALESCE(SUM(other.attempts),0) FROM work_feedback_deliveries other
              WHERE other.sub_id=work_feedback_deliveries.sub_id AND other.last_attempt_at>?)<24
          RETURNING attempts,(SELECT valid_until FROM eligible) AS valid_until`,
        snapshot.id, item.sub_id, identity, env.OWNERSHIP_NAMESPACE, checked - DAY, lease, checked, snapshot.revision, checked, checked, checked,
        checked, checked, lease, snapshot.id, item.sub_id, lease, checked, checked - HOUR).first();
        reservedAttempt = !!fence;
        if (fence && fence.valid_until > Date.now() && enabled(env)) {
          attempted = true; attempts = fence.attempts; sent++;
          const response = await fetch(snapshot.callback, { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10_000), body,
            headers: { 'Content-Type': 'application/json', 'webhook-id': snapshot.id, 'webhook-timestamp': seconds,
              'webhook-signature': signature, 'X-MCP-Subscription-Id': item.sub_id } });
          status = response.status; await response.body?.cancel();
        } else state = 'pending';
      } catch (error) { state = !attempted && error instanceof CapyError && [403, 404].includes(error.status) ? 'cancelled' : 'pending'; }
    } else if (!snapshot) state = 'pending'; // Wait for a lapsed subscription to renew; never choose another recipient.
    if (attempted) state = status >= 200 && status < 300 ? 'delivered'
      : status != null && status < 500 && ![408, 429].includes(status) ? 'refused'
        : RETRIES[attempts - 1] ? 'pending' : 'failed';
    const done = Date.now();
    if (reservedAttempt && !attempted) await sql(env, `UPDATE work_feedback_deliveries SET attempts=MAX(0,attempts-1),attempt_token=NULL
      WHERE notification_id=? AND sub_id=? AND attempt_token=?`, item.notification_id, item.sub_id, lease).run();
    await sql(env, `UPDATE work_feedback_deliveries SET state=?,status=?,lease=NULL,lease_until=0,attempt_token=NULL,next_at=?,updated_at=?
      WHERE notification_id=? AND sub_id=? AND state='sending' AND lease=?`,
    state, status, done + (attempted ? RETRIES[attempts - 1] ?? 0 : 60_000), done, item.notification_id, item.sub_id, lease).run();
  }
  return sent;
}

export async function tickWorkFeedback(env) {
  if (!enabled(env)) return;
  const now = Date.now(), deadline = now + 20_000;
  const owners = (await sql(env, `SELECT r.*,CASE WHEN r.epoch=1 THEN COALESCE((SELECT MIN(c.dispatched_at) FROM ownership_creations c
      WHERE c.namespace=r.namespace AND c.resource_kind=r.resource_kind AND c.resource_id=r.resource_id AND c.state='applied'
        AND c.identity_id=r.owner_identity_id AND c.grant_id=r.owner_grant_id AND c.worker_id=r.owner_worker_id),r.updated_at)
      ELSE r.updated_at END AS feedback_floor FROM ownership_resources r LEFT JOIN work_feedback_state f
      ON f.namespace=r.namespace AND f.resource_kind=r.resource_kind AND f.resource_id=r.resource_id
    JOIN crew_workers w ON w.id=r.owner_worker_id AND w.grant_id=r.owner_grant_id
    JOIN oauth_grant_identities gi ON gi.grant_id=r.owner_grant_id AND gi.identity_id=r.owner_identity_id
    WHERE r.namespace=? AND r.owner_identity_id=? AND w.revoked_at IS NULL AND w.expires_at>?
      AND EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.grant_id=r.owner_grant_id AND t.expires_at>?)
      AND EXISTS (SELECT 1 FROM crew_subscriptions s WHERE s.worker_id=w.id AND s.grant_id=w.grant_id AND s.expires_at>?)
    ORDER BY COALESCE(f.checked_at,0),r.resource_id LIMIT 4`, env.OWNERSHIP_NAMESPACE, identityId(env), now, now, now).all()).results;
  for (const owner of owners) { if (Date.now() >= deadline) break; await scanOne(env, owner, deadline); }
  await deliverWorkFeedback(env);
}

export function workFeedbackTools(env) {
  if (!enabled(env)) return [];
  return [{ name: 'bridge_feedback_get',
    description: 'Read references for Capy feedback sent only to the current resource owner. Re-read the referenced Capy work before acting. Feedback does not complete a queued task or transfer ownership.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['worker_id', 'worker_token', 'notification_id'], properties: {
      worker_id: { type: 'string', pattern: '^wrk_[A-Za-z0-9_-]{24}$' }, worker_token: { type: 'string', pattern: '^[A-Za-z0-9_-]{43}$' },
      notification_id: { type: 'string', pattern: '^wfb_[a-f0-9]{64}$' } } },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    run: async (e, args, grant) => {
      try {
        if (!enabled(e)) throw new Error();
        await authenticateCrewWorker(e, grant, args.worker_id, args.worker_token);
        const n = await sql(e, `SELECT n.* FROM work_feedback_notifications n JOIN ownership_resources r
          ON r.namespace=n.namespace AND r.resource_kind=n.resource_kind AND r.resource_id=n.resource_id AND r.epoch=n.epoch
            AND r.owner_identity_id=n.identity_id AND r.owner_grant_id=n.grant_id AND r.owner_worker_id=n.worker_id
          WHERE n.id=? AND n.grant_id=? AND n.worker_id=? AND n.identity_id=? AND n.namespace=? AND n.created_at>?`,
        args.notification_id, grant, args.worker_id, identityId(e), e.OWNERSHIP_NAMESPACE, Date.now() - DAY).first();
        if (!n) throw new Error();
        const r = await resolveWorkResource(e, { kind: n.resource_kind, id: n.resource_ref });
        if (r.id !== n.resource_id || r.project_id !== n.project_id) throw new Error();
        // Capy access resolution is asynchronous: recheck owner/epoch, exact capability,
        // grant mapping and deadlines after it, immediately before returning the inbox item.
        const tokenHash = await sha256hex(args.worker_token), at = Date.now();
        const current = await sql(e, `SELECT MIN(w.expires_at,n.created_at+${DAY},
            (SELECT MAX(t.expires_at) FROM oauth_tokens t WHERE t.grant_id=n.grant_id)) AS valid_until
          FROM work_feedback_notifications n JOIN ownership_resources r ON r.namespace=n.namespace
            AND r.resource_kind=n.resource_kind AND r.resource_id=n.resource_id AND r.epoch=n.epoch
            AND r.owner_identity_id=n.identity_id AND r.owner_grant_id=n.grant_id AND r.owner_worker_id=n.worker_id
          JOIN crew_workers w ON w.id=n.worker_id AND w.grant_id=n.grant_id
          JOIN oauth_grant_identities gi ON gi.grant_id=n.grant_id AND gi.identity_id=n.identity_id
          WHERE n.id=? AND n.grant_id=? AND n.worker_id=? AND n.identity_id=? AND n.namespace=? AND n.created_at>?
            AND w.token_hash=? AND w.revoked_at IS NULL AND w.expires_at>?
            AND EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.grant_id=n.grant_id AND t.expires_at>?)`,
        n.id, grant, args.worker_id, identityId(e), e.OWNERSHIP_NAMESPACE, at - DAY, tokenHash, at, at).first();
        if (!current || current.valid_until <= Date.now() || !enabled(e)) throw new Error();
        const data = view(n); return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
      } catch { return { isError: true, content: [{ type: 'text', text: 'feedback_unavailable' }], structuredContent: { error: { code: 'feedback_unavailable' } } }; }
    } }];
}
