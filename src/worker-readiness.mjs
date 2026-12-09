// Read-only evidence for the optional connection-delegated queue lane. Configuration,
// enrollment, permission, and an actual host wake are deliberately separate observations.
import { CREW_LIMITS } from './crew.mjs';
import { identityEnabled, identityId } from './identities.mjs';

const HOUR = 3_600_000;
const PERMISSIONS = new Set(['read', 'claim', 'finish', 'enqueue']);
const WORKER_ID = /^[A-Za-z0-9_-]{5,100}$/;
const configuration = env => ({
  queue_routing: env.DOT_ROUTING_ENABLED === 'true',
  connection_delegation: env.CREW_CONNECTION_DELEGATION_ENABLED === 'true',
  ownership: env.OWNERSHIP_ENABLED === 'true',
  continuity: env.CONTINUITY_ENABLED === 'true',
});
const same = (left, right) => Object.keys(left).every(key => left[key] === right[key]);
const instant = value => Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000;
const iso = value => value == null ? null : new Date(value).toISOString();

function approval(row, enabled, activeWorkers, now, validUntil) {
  const empty = state => ({ state, expires_at: null, permissions: [], can_read: false,
    can_process_queue: false, can_enqueue: false, active_target_count: 0 });
  if (!enabled) return empty('disabled');
  if (row.has_delegation === 0) return empty('not_delegated');
  if (row.has_delegation !== 1 || !instant(row.delegation_expires_at)
    || ![0, 1].includes(row.delegation_revoked) || ![0, 1].includes(row.identity_matches)
    || ![0, 1].includes(row.generation_matches)) throw new Error('invalid_readiness_data');
  const permissions = JSON.parse(row.permissions_json), targets = JSON.parse(row.allowed_targets_json);
  if (!Array.isArray(permissions) || !permissions.length || permissions.length > 4
    || new Set(permissions).size !== permissions.length || permissions.some(value => !PERMISSIONS.has(value))
    || !Array.isArray(targets) || targets.length > CREW_LIMITS.workers || new Set(targets).size !== targets.length
    || targets.some(value => typeof value !== 'string' || !WORKER_ID.test(value))
    || (permissions.includes('enqueue') ? !targets.length : targets.length)) throw new Error('invalid_readiness_data');
  const state = row.delegation_revoked ? 'revoked'
    : row.identity_matches !== 1 ? 'identity_mismatch'
      : row.generation_matches !== 1 ? 'worker_credential_changed'
        : row.delegation_expires_at <= now ? 'expired' : 'active';
  const view = { ...empty(state), expires_at: iso(Math.min(row.delegation_expires_at, row.worker_expires_at, validUntil)) };
  if (state !== 'active') return view;
  const activeTargets = targets.filter(id => activeWorkers.has(id)).length;
  return { ...view, permissions: [...permissions].sort(), can_read: permissions.includes('read'),
    can_process_queue: ['read', 'claim', 'finish'].every(value => permissions.includes(value)),
    can_enqueue: permissions.includes('enqueue') && activeTargets > 0, active_target_count: activeTargets };
}

export async function workerReadiness(env, grant, now = Date.now()) {
  const configured = configuration(env);
  const base = {
    assessment_scope: 'connection_delegated_queue_processing', configuration: configured,
    connection_authority: 'shared_oauth_connection_queue_only',
    private_capability_availability: 'not_observed', chat_wake: 'not_observed', scheduled_run: 'not_observed',
  };
  const unavailable = reason => ({ ...base, status: 'unavailable', reason, workers: null,
    blockers: ['readiness_unavailable', 'chat_wake_not_observed'] });
  if (!configured.queue_routing) return { ...base, status: 'disabled', workers: null,
    blockers: ['queue_routing_disabled', 'chat_wake_not_observed'] };
  if (typeof grant !== 'string' || !grant || grant.length > 200 || !identityEnabled(env) || !instant(now)) {
    return unavailable('connection_unavailable');
  }
  const started = Date.now(), clock = () => now + Date.now() - started, identity = identityId(env);
  try {
    // No optional delegation table is referenced while its feature is off. LIMIT 0
    // validates the claim schema without reading any private claim material.
    const delegationProbe = configured.connection_delegation
      ? `, delegation_schema AS (SELECT grant_id,worker_id,revision,identity_id,token_generation,permissions_json,allowed_targets_json,created_at,expires_at,revoked_at FROM crew_connection_delegations LIMIT 0),
          claim_schema AS (SELECT grant_id,worker_id,request_id,delegation_revision,job_id,request_hash,sealed_lease,attempt,lease_hash,lease_until,finish_nonce,created_at FROM crew_connection_claims LIMIT 0)`
      : '';
    const delegationFields = configured.connection_delegation
      ? `, CASE WHEN d.worker_id IS NULL THEN 0 ELSE 1 END AS has_delegation,
          d.expires_at AS delegation_expires_at, CASE WHEN d.revoked_at IS NULL THEN 0 ELSE 1 END AS delegation_revoked,
          CASE WHEN d.identity_id = ? THEN 1 ELSE 0 END AS identity_matches,
          CASE WHEN d.token_generation = w.token_hash THEN 1 ELSE 0 END AS generation_matches,
          d.permissions_json, d.allowed_targets_json, (SELECT COUNT(*) FROM delegation_schema) AS delegation_schema_checked,
          (SELECT COUNT(*) FROM claim_schema) AS claim_schema_checked`
      : '';
    const delegationJoin = configured.connection_delegation
      ? 'LEFT JOIN crew_connection_delegations d ON d.grant_id = w.grant_id AND d.worker_id = w.id'
      : '';
    const result = await env.DB.prepare(`WITH
      live AS (SELECT MAX(t.expires_at) AS valid_until FROM oauth_tokens t
        JOIN oauth_grant_identities gi ON gi.grant_id = t.grant_id
        WHERE t.grant_id = ? AND gi.identity_id = ? AND t.kind IN ('access','refresh') AND t.expires_at > ?),
      workers AS (SELECT id,grant_id,token_hash,expires_at FROM crew_workers
        WHERE grant_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY id LIMIT ?)
      ${delegationProbe}
      SELECT live.valid_until, w.id AS worker_id, w.expires_at AS worker_expires_at ${delegationFields}
      FROM live LEFT JOIN workers w ON 1 = 1 ${delegationJoin}
      WHERE live.valid_until > ? ORDER BY w.id`)
      .bind(grant, identity, now, grant, now, CREW_LIMITS.workers + 1,
        ...(configured.connection_delegation ? [identity] : []), now).all();
    const time = clock();
    if (!same(configured, configuration(env)) || !identityEnabled(env) || identityId(env) !== identity) {
      return unavailable('configuration_changed');
    }
    const rows = result.results;
    if (!Array.isArray(rows) || rows.length > CREW_LIMITS.workers) return unavailable('readiness_unavailable');
    if (!rows.length || !instant(rows[0].valid_until) || rows[0].valid_until <= time) return unavailable('connection_unavailable');
    const validUntil = rows[0].valid_until;
    if (rows.some(row => row.valid_until !== validUntil || (row.worker_id !== null
      && (typeof row.worker_id !== 'string' || !WORKER_ID.test(row.worker_id) || !instant(row.worker_expires_at))))) {
      return unavailable('readiness_unavailable');
    }
    // Expiry during an awaited read cannot leave an enrollment or approval marked active.
    const liveWorkers = rows.filter(row => row.worker_id !== null && row.worker_expires_at > time);
    const ids = new Set(liveWorkers.map(row => row.worker_id));
    if (ids.size !== liveWorkers.length) return unavailable('readiness_unavailable');
    const workers = liveWorkers.map(row => ({
      worker_id: row.worker_id, expires_at: iso(row.worker_expires_at),
      expires_within_one_hour: row.worker_expires_at <= time + HOUR,
      connection_authorization: approval(row, configured.connection_delegation, ids, time, validUntil),
    }));
    return { ...base, status: 'available', workers, blockers: [
      ...(!workers.length ? ['no_active_workers'] : []),
      ...(!configured.connection_delegation ? ['connection_delegation_disabled']
        : !workers.some(worker => worker.connection_authorization.can_process_queue) ? ['no_connection_queue_processing_authorization'] : []),
      'chat_wake_not_observed',
    ] };
  } catch { return unavailable('readiness_unavailable'); }
}
