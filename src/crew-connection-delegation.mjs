// Explicit queue-only delegation to an authenticated OAuth connection. Existing worker
// capability tools and ownership proofs remain unchanged. A chat ID never authorizes this lane.
import { canonical, randomToken, sha256hex, seal, open } from './crypto.mjs';
import { authenticateCrewWorker, CrewError, CREW_LIMITS } from './crew.mjs';
import { identityEnabled, identityId, resolveIdentityEnvironment } from './identities.mjs';

export const CONNECTION_DELEGATION_ACK = 'allow_this_connection_to_act_as_this_worker';
const SQL_NOW = "(CAST(strftime('%s','now') AS INTEGER) * 1000 + CAST(substr(strftime('%f','now'),4,3) AS INTEGER))";
const clockSql = 'MAX(?,' + SQL_NOW + ')';
const permissions = new Set(['read', 'claim', 'finish', 'enqueue']);
const stmt = (env, sql, ...values) => env.DB.prepare(sql).bind(...values);
const refuse = reason => { throw new CrewError(reason); };
const at = now => now ?? Date.now();
const iso = value => value == null ? null : new Date(value).toISOString();
const flag = env => env.DOT_ROUTING_ENABLED === 'true' && env.CREW_CONNECTION_DELEGATION_ENABLED === 'true';
const str = (value, min, max, pattern) => {
  if (typeof value !== 'string' || value.length < min || value.length > max || (pattern && !pattern.test(value))) refuse('invalid_arguments');
  return value;
};
const id = value => str(value, 5, 100, /^[A-Za-z0-9_-]+$/);
const token = value => str(value, 43, 43, /^[A-Za-z0-9_-]+$/);
const requestId = value => str(value, 1, 128, /^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const seconds = (value, fallback, min, max) => {
  const n = value ?? fallback;
  if (!Number.isInteger(n) || n < min || n > max) refuse('invalid_arguments');
  return n;
};
function enabled(env, grant) {
  if (!flag(env)) refuse('delegate_connection_disabled');
  if (typeof grant !== 'string' || !grant || grant.length > 200 || !identityEnabled(env)) refuse('connection_delegation_unavailable');
}
async function environment(env, grant, now) {
  enabled(env, grant);
  if (!await resolveIdentityEnvironment(env, grant, at(now))) refuse('connection_delegation_unavailable');
  enabled(env, grant);
}
const jobView = (row, contents = false) => ({
  job_id: row.id, requester_worker_id: row.requester_worker_id, target_worker_id: row.target_worker_id,
  state: row.state, attempts: row.attempts, created_at: iso(row.created_at), expires_at: iso(row.expires_at),
  lease_expires_at: iso(row.lease_until), terminal_reason: row.terminal_reason,
  ...(contents ? { prompt: row.prompt, result: row.result } : {}),
});

// The authenticated grant is the delegated principal. token_generation only invalidates an
// approval after worker-token rotation; it is never substituted for a caller's credential.
function guard(authority, permission, now, target) {
  const sql = '(EXISTS (SELECT 1 FROM crew_connection_delegations d ' +
    'JOIN crew_workers w ON w.id = d.worker_id AND w.grant_id = d.grant_id ' +
    'JOIN oauth_grant_identities gi ON gi.grant_id = d.grant_id AND gi.identity_id = d.identity_id ' +
    'WHERE d.grant_id = ? AND d.worker_id = ? AND d.revision = ? AND d.identity_id = ? ' +
    'AND d.token_generation = w.token_hash AND d.revoked_at IS NULL AND d.expires_at > ' + clockSql +
    ' AND w.revoked_at IS NULL AND w.expires_at > ' + clockSql +
    ' AND EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.grant_id = d.grant_id AND t.expires_at > ' + clockSql + ')' +
    ' AND EXISTS (SELECT 1 FROM json_each(d.permissions_json) p WHERE p.value = ?)' +
    (target === undefined ? '' : ' AND EXISTS (SELECT 1 FROM json_each(d.allowed_targets_json) p WHERE p.value = ?)') + '))';
  return { sql, values: [authority.grant, authority.worker, authority.revision, authority.identity, now, now, now, permission,
    ...(target === undefined ? [] : [target])] };
}
async function authorityFor(env, grant, worker, permission, now, target) {
  await environment(env, grant, now); id(worker);
  if (!permissions.has(permission)) refuse('invalid_arguments');
  const time = at(now);
  const row = await stmt(env, 'SELECT revision FROM crew_connection_delegations WHERE grant_id = ? AND worker_id = ?', grant, worker).first();
  if (!row) refuse('connection_delegation_unavailable');
  const authority = Object.freeze({ grant, worker, revision: row.revision, identity: identityId(env) });
  const g = guard(authority, permission, time, target);
  enabled(env, grant);
  if (!await stmt(env, 'SELECT 1 AS valid WHERE ' + g.sql, ...g.values).first()) refuse('connection_delegation_unavailable');
  enabled(env, grant);
  return authority;
}
function ownerGuard(env, grant, worker, hash, now) {
  return {
    sql: '(EXISTS (SELECT 1 FROM crew_workers w JOIN oauth_grant_identities gi ON gi.grant_id = w.grant_id ' +
      'WHERE w.id = ? AND w.grant_id = ? AND w.token_hash = ? AND w.revoked_at IS NULL AND w.expires_at > ' + clockSql +
      ' AND gi.identity_id = ? AND EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.grant_id = w.grant_id AND t.expires_at > ' + clockSql + ')))',
    values: [worker, grant, hash, now, identityId(env), now],
  };
}
const peerGuard = (grant, worker, now) => ({
  sql: '(EXISTS (SELECT 1 FROM crew_workers w WHERE w.id = ? AND w.grant_id = ? AND w.revoked_at IS NULL AND w.expires_at > ' + clockSql + '))',
  values: [worker, grant, now],
});
const jobPeers = now => ({
  sql: '(EXISTS (SELECT 1 FROM crew_workers a JOIN crew_workers b ON b.id = crew_jobs.target_worker_id ' +
    'WHERE a.id = crew_jobs.requester_worker_id AND a.grant_id = crew_jobs.grant_id AND b.grant_id = crew_jobs.grant_id ' +
    'AND a.revoked_at IS NULL AND b.revoked_at IS NULL AND a.expires_at > ' + clockSql + ' AND b.expires_at > ' + clockSql + '))',
  values: [now, now],
});

export async function delegateConnection(env, grant, args, now) {
  await environment(env, grant, now); id(args.worker_id); token(args.worker_token);
  const expectedRevision = args.expected_revision === undefined ? null : str(args.expected_revision, 24, 24, /^[A-Za-z0-9_-]+$/);
  if (args.acknowledgement !== CONNECTION_DELEGATION_ACK ||
      !Array.isArray(args.permissions) || !args.permissions.length || args.permissions.length > 4 ||
      new Set(args.permissions).size !== args.permissions.length || args.permissions.some(p => !permissions.has(p))) refuse('invalid_arguments');
  const targets = args.allow_target_worker_ids ?? [];
  if (!Array.isArray(targets) || targets.length > 16 || new Set(targets).size !== targets.length) refuse('invalid_arguments');
  targets.forEach(id);
  if (args.permissions.includes('enqueue') ? !targets.length : targets.length) refuse('invalid_arguments');
  const ttl = seconds(args.ttl_seconds, 3600, 300, 86400);
  await authenticateCrewWorker(env, grant, args.worker_id, args.worker_token, at(now));
  const hash = await sha256hex(args.worker_token), revision = randomToken(18), time = at(now);
  const g = ownerGuard(env, grant, args.worker_id, hash, time);
  const peers = targets.map(worker => peerGuard(grant, worker, time));
  enabled(env, grant);
  // Expired records are retained for a day, then bounded housekeeping removes them. Orphans
  // have no remaining worker authority; this does not revoke a live worker or move a job.
  await stmt(env, 'DELETE FROM crew_connection_delegations WHERE expires_at<=? OR revoked_at<=? ' +
    'OR NOT EXISTS (SELECT 1 FROM crew_workers w WHERE w.id=crew_connection_delegations.worker_id ' +
    'AND w.grant_id=crew_connection_delegations.grant_id)',
    time - CREW_LIMITS.retentionMs, time - CREW_LIMITS.retentionMs).run();
  enabled(env, grant);
  const changed = await stmt(env,
    'INSERT INTO crew_connection_delegations (grant_id,worker_id,revision,identity_id,token_generation,permissions_json,allowed_targets_json,created_at,expires_at,revoked_at) ' +
    'SELECT ?,?,?,?,?,?,?,?,MIN(?,(SELECT expires_at FROM crew_workers WHERE id = ?),' +
    '(SELECT MAX(expires_at) FROM oauth_tokens WHERE grant_id = ?)),NULL WHERE ' + g.sql +
    (peers.length ? ' AND ' + peers.map(p => p.sql).join(' AND ') : '') +
    ' AND (? IS NULL OR EXISTS (SELECT 1 FROM crew_connection_delegations d WHERE d.grant_id=? AND d.worker_id=? AND d.revision=?))' +
    ' AND (SELECT COUNT(*) FROM crew_connection_delegations WHERE NOT (grant_id=? AND worker_id=?)) < 1024' +
    ' ON CONFLICT(grant_id,worker_id) DO UPDATE SET revision=excluded.revision,identity_id=excluded.identity_id,' +
    'token_generation=excluded.token_generation,permissions_json=excluded.permissions_json,allowed_targets_json=excluded.allowed_targets_json,' +
    'created_at=excluded.created_at,expires_at=excluded.expires_at,revoked_at=NULL WHERE crew_connection_delegations.revision=?',
    grant, args.worker_id, revision, identityId(env), hash, JSON.stringify([...args.permissions].sort()), JSON.stringify([...targets].sort()),
    time, time + ttl * 1000, args.worker_id, grant, ...g.values, ...peers.flatMap(p => p.values),
    expectedRevision, grant, args.worker_id, expectedRevision, grant, args.worker_id, expectedRevision).run();
  if (!changed.meta.changes) {
    // A lost approval response must not invalidate a claim by silently replacing its revision.
    const existing = await stmt(env, 'SELECT revision FROM crew_connection_delegations WHERE grant_id=? AND worker_id=?',
      grant, args.worker_id).first();
    refuse(existing || expectedRevision !== null ? 'connection_delegation_conflict' : 'connection_delegation_admission_refused');
  }
  return connectionWorkerStatus(env, grant, { worker_id: args.worker_id }, now);
}

export async function revokeConnectionDelegation(env, grant, args, now) {
  await environment(env, grant, now); id(args.worker_id); token(args.worker_token);
  await authenticateCrewWorker(env, grant, args.worker_id, args.worker_token, at(now));
  const hash = await sha256hex(args.worker_token), time = at(now);
  const g = ownerGuard(env, grant, args.worker_id, hash, time);
  enabled(env, grant);
  await stmt(env, 'UPDATE crew_connection_delegations SET revoked_at = COALESCE(revoked_at,?) WHERE grant_id = ? AND worker_id = ? AND ' + g.sql,
    time, grant, args.worker_id, ...g.values).run();
  // No job or lease is silently reassigned; the ordinary owner can reconcile unfinished work.
  return connectionWorkerStatus(env, grant, { worker_id: args.worker_id }, now);
}

export async function connectionWorkerStatus(env, grant, args, now) {
  await environment(env, grant, now); id(args.worker_id);
  const time = at(now), peer = peerGuard(grant, args.worker_id, time);
  enabled(env, grant);
  const row = await stmt(env,
    'SELECT w.name,w.role,w.expires_at AS worker_expires_at,d.revision,d.identity_id,d.permissions_json,d.allowed_targets_json,' +
    'd.expires_at,d.revoked_at,CASE WHEN d.token_generation=w.token_hash THEN 1 ELSE 0 END AS generation_matches ' +
    'FROM crew_workers w LEFT JOIN crew_connection_delegations d ON d.worker_id=w.id AND d.grant_id=w.grant_id ' +
    'WHERE w.id=? AND w.grant_id=? AND ' + peer.sql +
    ' AND EXISTS (SELECT 1 FROM oauth_tokens t JOIN oauth_grant_identities gi ON gi.grant_id=t.grant_id ' +
    'WHERE t.grant_id=? AND gi.identity_id=? AND t.expires_at > ' + clockSql + ')',
    args.worker_id, grant, ...peer.values, grant, identityId(env), time).first();
  if (!row) refuse('worker_unavailable');
  enabled(env, grant);
  const active = !!row.revision && row.identity_id === identityId(env) && row.generation_matches === 1 &&
    row.revoked_at === null && row.expires_at > Math.max(at(now), Date.now());
  return { worker_id: args.worker_id, name: row.name, role: row.role,
    mode: row.revision ? 'oauth_connection_delegation' : 'capability_protected', scope: 'queue_only', active,
    revision: row.revision ?? null,
    permissions: row.revision ? JSON.parse(row.permissions_json) : [],
    allow_target_worker_ids: row.revision ? JSON.parse(row.allowed_targets_json) : [],
    expires_at: iso(row.expires_at), worker_expires_at: iso(row.worker_expires_at), revoked: row.revoked_at != null,
    authority_note: 'Every caller using this OAuth connection may use the approved queue permissions. Conversation labels do not authenticate callers. Claim permission can renew its own still-live delegated task lease. No Capy write, ownership, enrollment, worker-enrollment renewal, or credential-recovery authority is delegated.' };
}

export async function listConnectionJobs(env, grant, args, now) {
  const authority = await authorityFor(env, grant, args.worker_id, 'read', now);
  const limit = seconds(args.limit, 25, 1, 50), g = guard(authority, 'read', at(now));
  enabled(env, grant);
  const rows = await stmt(env, 'SELECT * FROM crew_jobs WHERE grant_id=? AND (requester_worker_id=? OR target_worker_id=?) AND ' +
    g.sql + ' ORDER BY created_at DESC,id DESC LIMIT ?', grant, args.worker_id, args.worker_id, ...g.values, limit).all();
  // A revocation between the admission read and the final list must not appear as an empty queue.
  const check = guard(authority, 'read', at(now));
  if (!await stmt(env, 'SELECT 1 AS valid WHERE ' + check.sql, ...check.values).first()) refuse('connection_delegation_unavailable');
  enabled(env, grant);
  return { jobs: rows.results.map(row => jobView(row)) };
}

export async function getConnectionJob(env, grant, args, now) {
  id(args.job_id);
  const authority = await authorityFor(env, grant, args.worker_id, 'read', now), g = guard(authority, 'read', at(now));
  enabled(env, grant);
  const row = await stmt(env, 'SELECT * FROM crew_jobs WHERE id=? AND grant_id=? AND (requester_worker_id=? OR target_worker_id=?) AND ' + g.sql,
    args.job_id, grant, args.worker_id, args.worker_id, ...g.values).first();
  if (!row) refuse('job_unavailable');
  enabled(env, grant);
  return jobView(row, true);
}

export async function enqueueConnectionJob(env, grant, args, now) {
  id(args.target_worker_id); requestId(args.request_id);
  const prompt = str(args.prompt, 1, 8192), ttl = seconds(args.ttl_seconds, CREW_LIMITS.jobTtlSeconds, 60, 86400);
  if (!prompt.trim()) refuse('invalid_arguments');
  const authority = await authorityFor(env, grant, args.worker_id, 'enqueue', now, args.target_worker_id);
  const requestHash = await sha256hex(canonical({ target: args.target_worker_id, prompt, ttl }));
  const time = at(now), job = 'job_' + randomToken(18), g = guard(authority, 'enqueue', time, args.target_worker_id);
  const peer = peerGuard(grant, args.target_worker_id, time), peers = jobPeers(time);
  enabled(env, grant);
  await env.DB.batch([
    stmt(env, 'INSERT OR IGNORE INTO crew_jobs (id,grant_id,requester_worker_id,target_worker_id,request_key,request_hash,prompt,state,created_at,expires_at,updated_at) ' +
      "SELECT ?,?,?,?,?,?,?,'queued',?,MIN(?,(SELECT expires_at FROM crew_workers WHERE id=?),(SELECT expires_at FROM crew_workers WHERE id=?)," +
      '(SELECT expires_at FROM crew_connection_delegations WHERE grant_id=? AND worker_id=?)),? WHERE ' + g.sql + ' AND ' + peer.sql +
      " AND (SELECT COUNT(*) FROM crew_jobs WHERE grant_id=? AND state IN ('queued','leased')) < ?" +
      " AND (SELECT COUNT(*) FROM crew_jobs WHERE grant_id=? AND target_worker_id=? AND state IN ('queued','leased')) < ?" +
      ' AND (SELECT COUNT(*) FROM crew_jobs WHERE grant_id=?) < ? AND (SELECT COUNT(*) FROM crew_jobs) < ?',
      job, grant, args.worker_id, args.target_worker_id, args.request_id, requestHash, prompt, time, time + ttl * 1000,
      args.worker_id, args.target_worker_id, grant, args.worker_id, time, ...g.values, ...peer.values,
      grant, CREW_LIMITS.jobs, grant, args.target_worker_id, CREW_LIMITS.jobsPerWorker, grant, CREW_LIMITS.storedJobs, CREW_LIMITS.globalStoredJobs),
    stmt(env, 'INSERT OR IGNORE INTO crew_notifications (id,grant_id,worker_id,job_id,kind,created_at) ' +
      "SELECT 'evt_'||id||'_available_'||attempts,grant_id,target_worker_id,id,'task_available',? FROM crew_jobs " +
      "WHERE id=? AND state='queued' AND expires_at > " + clockSql + ' AND ' + g.sql + ' AND ' + peers.sql,
      time, job, time, ...g.values, ...peers.values),
    stmt(env, 'UPDATE crew_jobs SET prompt=NULL WHERE id=? AND (NOT ' + g.sql +
      ' OR NOT EXISTS (SELECT 1 FROM crew_notifications n WHERE n.job_id=crew_jobs.id AND n.kind=\'task_available\'))',
      job, ...g.values),
  ]);
  const check = guard(authority, 'enqueue', at(now), args.target_worker_id);
  enabled(env, grant);
  const row = await stmt(env, 'SELECT * FROM crew_jobs WHERE grant_id=? AND requester_worker_id=? AND request_key=? AND ' + check.sql,
    grant, args.worker_id, args.request_id, ...check.values).first();
  if (!row) refuse('connection_delegation_admission_refused');
  if (row.request_hash !== requestHash) refuse('idempotency_conflict');
  return { ...jobView(row), duplicate: row.id !== job };
}

const leaseAad = (grant, worker, request) => 'capy:connection-claim:v1:' + canonical({ grant, worker, request });

async function liveClaimReceipt(env, authority, args, requestHash, now) {
  const g = guard(authority, 'claim', at(now)), time = at(now);
  enabled(env, authority.grant);
  const row = await stmt(env,
    'SELECT j.*,c.request_hash AS claim_request_hash,c.sealed_lease,c.delegation_revision FROM crew_connection_claims c ' +
    'JOIN crew_jobs j ON j.id=c.job_id AND j.grant_id=c.grant_id AND j.target_worker_id=c.worker_id ' +
    'WHERE c.grant_id=? AND c.worker_id=? AND c.request_id=? AND c.delegation_revision=? AND ' + g.sql,
    authority.grant, authority.worker, args.request_id, authority.revision, ...g.values).first();
  if (!row) refuse('job_not_claimable');
  if (row.claim_request_hash !== requestHash) refuse('idempotency_conflict');
  const fresh = guard(authority, 'claim', time);
  const live = await stmt(env,
    'SELECT c.lease_hash,c.attempt FROM crew_connection_claims c JOIN crew_jobs j ON j.id=c.job_id AND j.grant_id=c.grant_id ' +
    'WHERE c.grant_id=? AND c.worker_id=? AND c.request_id=? AND c.delegation_revision=? ' +
    "AND j.state='leased' AND j.lease_hash=c.lease_hash AND j.attempts=c.attempt AND j.lease_until=c.lease_until " +
    'AND j.expires_at > ' + clockSql + ' AND c.lease_until > ' + clockSql + ' AND ' + fresh.sql,
    authority.grant, authority.worker, args.request_id, authority.revision, time, time, ...fresh.values).first();
  if (!live || row.id !== args.job_id) refuse('job_not_claimable');
  enabled(env, authority.grant);
  return { row, live };
}

export async function claimConnectionJob(env, grant, args, now) {
  id(args.job_id); requestId(args.request_id);
  const duration = seconds(args.lease_seconds, 300, 30, 900);
  const authority = await authorityFor(env, grant, args.worker_id, 'claim', now);
  const requestHash = await sha256hex(canonical({ job_id: args.job_id, lease_seconds: duration }));
  const lease = randomToken(), leaseHash = await sha256hex(lease);
  const encrypted = await seal(lease, env.SUBSCRIPTION_ENCRYPTION_KEY, leaseAad(grant, args.worker_id, args.request_id));
  const time = at(now), g = guard(authority, 'claim', time), peers = jobPeers(time);
  enabled(env, grant);
  let admitted = false;
  try {
    const results = await env.DB.batch([
      stmt(env, 'DELETE FROM crew_connection_claims WHERE created_at <= ? AND NOT EXISTS (SELECT 1 FROM crew_jobs j ' +
        "WHERE j.id=crew_connection_claims.job_id AND j.state='leased' AND j.lease_hash=crew_connection_claims.lease_hash)",
        time - CREW_LIMITS.retentionMs),
      stmt(env, 'INSERT OR IGNORE INTO crew_connection_claims ' +
        '(grant_id,worker_id,request_id,delegation_revision,job_id,request_hash,attempt,lease_hash,sealed_lease,lease_until,created_at) ' +
        'SELECT ?,?,?,?,?,?,attempts+1,?,?,MIN(?,expires_at,(SELECT expires_at FROM crew_workers WHERE id=?),' +
        '(SELECT expires_at FROM crew_connection_delegations WHERE grant_id=? AND worker_id=?)),? FROM crew_jobs ' +
        "WHERE id=? AND grant_id=? AND target_worker_id=? AND state='queued' AND attempts<? AND expires_at > " + clockSql +
        ' AND ' + g.sql + ' AND ' + peers.sql + ' AND (SELECT COUNT(*) FROM crew_connection_claims WHERE grant_id=?) < ?' +
        ' AND (SELECT COUNT(*) FROM crew_connection_claims) < ?',
        grant, args.worker_id, args.request_id, authority.revision, args.job_id, requestHash, leaseHash, encrypted,
        time + duration * 1000, args.worker_id, grant, args.worker_id, time, args.job_id, grant, args.worker_id, CREW_LIMITS.attempts,
        time, ...g.values, ...peers.values, grant, CREW_LIMITS.storedJobs, CREW_LIMITS.globalStoredJobs),
      stmt(env, "UPDATE crew_jobs SET state='leased',lease_hash=?,lease_until=" +
        '(SELECT lease_until FROM crew_connection_claims WHERE grant_id=? AND worker_id=? AND request_id=? AND lease_hash=?),' +
        'attempts=attempts+1,updated_at=? WHERE id=? AND grant_id=? AND target_worker_id=? ' +
        "AND state='queued' AND expires_at > " + clockSql + ' AND attempts<? AND ' + g.sql + ' AND ' + peers.sql +
        ' AND EXISTS (SELECT 1 FROM crew_connection_claims c WHERE c.grant_id=? AND c.worker_id=? AND c.request_id=? ' +
        'AND c.lease_hash=? AND c.delegation_revision=? AND c.request_hash=? AND c.attempt=crew_jobs.attempts+1 AND c.lease_until > ' + clockSql + ')',
        leaseHash, grant, args.worker_id, args.request_id, leaseHash, time, args.job_id, grant, args.worker_id,
        time, CREW_LIMITS.attempts, ...g.values, ...peers.values, grant, args.worker_id, args.request_id, leaseHash,
        authority.revision, requestHash, time),
      stmt(env, "DELETE FROM crew_notifications WHERE job_id=? AND kind='task_available' AND EXISTS " +
        "(SELECT 1 FROM crew_jobs j WHERE j.id=? AND j.state='leased' AND j.lease_hash=?)",
        args.job_id, args.job_id, leaseHash),
      // A fresh receipt may never survive without its matching valid job transition. Deliberately
      // violate NOT NULL to roll back the entire D1 transaction if admission became invalid.
      stmt(env, 'UPDATE crew_connection_claims SET sealed_lease=NULL WHERE grant_id=? AND worker_id=? AND request_id=? ' +
        'AND lease_hash=? AND (NOT ' + g.sql + ' OR NOT EXISTS (SELECT 1 FROM crew_jobs j WHERE j.id=crew_connection_claims.job_id ' +
        "AND j.state='leased' AND j.lease_hash=crew_connection_claims.lease_hash AND j.attempts=crew_connection_claims.attempt " +
        'AND j.lease_until=crew_connection_claims.lease_until AND j.lease_until > ' + clockSql + ' AND j.expires_at > ' + clockSql + '))',
        grant, args.worker_id, args.request_id, leaseHash, ...g.values, time, time),
    ]);
    admitted = results[2].meta.changes === 1;
  } catch { refuse('job_not_claimable'); }
  const { row } = await liveClaimReceipt(env, authority, args, requestHash, now);
  const restored = await open(row.sealed_lease, env.SUBSCRIPTION_ENCRYPTION_KEY, leaseAad(grant, args.worker_id, args.request_id));
  // Decryption is asynchronous. Recheck the exact receipt, lease, revision and authority afterward.
  const checked = await liveClaimReceipt(env, authority, args, requestHash, now);
  if (checked.row.sealed_lease !== row.sealed_lease || await sha256hex(restored) !== checked.live.lease_hash) refuse('job_not_claimable');
  const final = await liveClaimReceipt(env, authority, args, requestHash, now);
  enabled(env, grant);
  return { ...jobView(final.row, true), lease_token: restored, duplicate: !admitted,
    claim_disposition: admitted ? 'admitted' : 'retry_receipt',
    execution_note: admitted ? 'One queue claim was admitted. Outside effects still require their own authority and idempotency.' :
      'This is the existing claim receipt for an uncertain retry. It is not a fresh admission for another execution to start work.' };
}

function receiptGuard(authority, job, leaseHash, matchingDeadline = false) {
  return {
    sql: '(EXISTS (SELECT 1 FROM crew_connection_claims c WHERE c.grant_id=? AND c.worker_id=? AND c.job_id=? ' +
      'AND c.delegation_revision=? AND c.lease_hash=? AND c.attempt=crew_jobs.attempts AND c.lease_hash=crew_jobs.lease_hash' +
      (matchingDeadline ? ' AND c.lease_until=crew_jobs.lease_until' : '') + '))',
    values: [authority.grant, authority.worker, job, authority.revision, leaseHash],
  };
}

export async function renewConnectionLease(env, grant, args, now) {
  id(args.job_id); token(args.lease_token);
  const duration = seconds(args.lease_seconds, 300, 30, 900);
  const authority = await authorityFor(env, grant, args.worker_id, 'claim', now);
  const leaseHash = await sha256hex(args.lease_token), time = at(now);
  const g = guard(authority, 'claim', time), peers = jobPeers(time);
  const receipt = receiptGuard(authority, args.job_id, leaseHash), matching = receiptGuard(authority, args.job_id, leaseHash, true);
  // A lease cannot outlive any participant, the job, its exact approval, or this grant.
  // This expression is evaluated against crew_jobs inside the same transaction.
  const ceiling = 'MIN(crew_jobs.expires_at,' +
    '(SELECT expires_at FROM crew_workers WHERE id=crew_jobs.requester_worker_id AND grant_id=crew_jobs.grant_id),' +
    '(SELECT expires_at FROM crew_workers WHERE id=crew_jobs.target_worker_id AND grant_id=crew_jobs.grant_id),' +
    '(SELECT expires_at FROM crew_connection_delegations WHERE grant_id=crew_jobs.grant_id AND worker_id=crew_jobs.target_worker_id),' +
    '(SELECT MAX(expires_at) FROM oauth_tokens WHERE grant_id=crew_jobs.grant_id))';
  enabled(env, grant);
  let changed;
  try {
    changed = await env.DB.batch([
      stmt(env, 'UPDATE crew_connection_claims SET lease_until=(SELECT MIN(MAX(crew_connection_claims.lease_until,?),' + ceiling + ') ' +
        'FROM crew_jobs WHERE id=crew_connection_claims.job_id AND grant_id=crew_connection_claims.grant_id) ' +
        'WHERE grant_id=? AND worker_id=? AND job_id=? AND delegation_revision=? AND lease_hash=? AND lease_until > ' + clockSql +
        ' AND ' + g.sql + ' AND EXISTS (SELECT 1 FROM crew_jobs WHERE id=crew_connection_claims.job_id ' +
        "AND grant_id=crew_connection_claims.grant_id AND target_worker_id=crew_connection_claims.worker_id AND state='leased' " +
        'AND lease_until > ' + clockSql + ' AND expires_at > ' + clockSql + ' AND ' + matching.sql + ' AND ' + peers.sql + ')',
        time + duration * 1000, grant, args.worker_id, args.job_id, authority.revision, leaseHash, time,
        ...g.values, time, time, ...matching.values, ...peers.values),
      // The job still carries its OLD deadline here. It must remain live even if time
      // advanced after the receipt update; the receipt's extension cannot revive it.
      stmt(env, 'UPDATE crew_jobs SET lease_until=(SELECT c.lease_until FROM crew_connection_claims c ' +
        'WHERE c.grant_id=? AND c.worker_id=? AND c.job_id=crew_jobs.id AND c.delegation_revision=? AND c.lease_hash=? AND c.attempt=crew_jobs.attempts),' +
        'updated_at=? WHERE changes()=1 AND id=? AND grant_id=? AND target_worker_id=? AND state=\'leased\' ' +
        'AND lease_hash=? AND lease_until > ' + clockSql + ' AND expires_at > ' + clockSql +
        ' AND ' + g.sql + ' AND ' + receipt.sql + ' AND ' + peers.sql,
        grant, args.worker_id, authority.revision, leaseHash, time, args.job_id, grant, args.worker_id, leaseHash,
        time, time, ...g.values, ...receipt.values, ...peers.values),
      // Deliberately fail the transaction if only one deadline moved or authority
      // expired during the batch. Existing request/token/attempt/revision stay intact.
      stmt(env, 'UPDATE crew_connection_claims SET sealed_lease=NULL WHERE grant_id=? AND worker_id=? AND job_id=? ' +
        'AND delegation_revision=? AND lease_hash=? AND (NOT ' + g.sql + ' OR NOT EXISTS ' +
        '(SELECT 1 FROM crew_jobs WHERE id=crew_connection_claims.job_id AND grant_id=crew_connection_claims.grant_id ' +
        "AND target_worker_id=crew_connection_claims.worker_id AND state='leased' AND lease_until > " + clockSql +
        ' AND expires_at > ' + clockSql + ' AND lease_until <= ' + ceiling + ' AND ' + matching.sql + ' AND ' + peers.sql + '))',
        grant, args.worker_id, args.job_id, authority.revision, leaseHash, ...g.values, time, time, ...matching.values, ...peers.values),
    ]);
  } catch { refuse('lease_unavailable'); }
  if (changed[0].meta.changes !== 1 || changed[1].meta.changes !== 1) refuse('lease_unavailable');
  const check = guard(authority, 'claim', at(now)), currentPeers = jobPeers(at(now));
  enabled(env, grant);
  const row = await stmt(env, 'SELECT * FROM crew_jobs WHERE id=? AND grant_id=? AND target_worker_id=? AND lease_hash=? ' +
    "AND state='leased' AND lease_until > " + clockSql + ' AND expires_at > ' + clockSql + ' AND lease_until <= ' + ceiling +
    ' AND ' + check.sql + ' AND ' + matching.sql + ' AND ' + currentPeers.sql,
    args.job_id, grant, args.worker_id, leaseHash, at(now), at(now), ...check.values, ...matching.values, ...currentPeers.values).first();
  if (!row || row.lease_until <= Math.max(at(now), Date.now()) || row.expires_at <= Math.max(at(now), Date.now())) refuse('lease_unavailable');
  enabled(env, grant);
  return { ...jobView(row), renewal_note: 'The same active claim was renewed. This is not a new execution admission. An uncertain retry may extend the deadline again within the existing hard limits; renewal is not exactly idempotent.' };
}

export async function finishConnectionJob(env, grant, args, state, now) {
  id(args.job_id); token(args.lease_token);
  if (!['completed', 'failed'].includes(state)) refuse('invalid_arguments');
  const result = str(args.result, 0, 16384);
  if (result.includes(args.lease_token)) refuse('invalid_arguments');
  const authority = await authorityFor(env, grant, args.worker_id, 'finish', now);
  const leaseHash = await sha256hex(args.lease_token), resultHash = await sha256hex(canonical({ state, result }));
  const time = at(now), g = guard(authority, 'finish', time), receipt = receiptGuard(authority, args.job_id, leaseHash), peers = jobPeers(time);
  const finishNonce = randomToken(18);
  enabled(env, grant);
  await env.DB.batch([
    stmt(env, 'UPDATE crew_jobs SET state=?,result=?,result_hash=?,lease_until=NULL,updated_at=?,terminal_at=? ' +
      "WHERE id=? AND grant_id=? AND target_worker_id=? AND state='leased' AND lease_hash=? AND lease_until > " + clockSql +
      ' AND expires_at > ' + clockSql + ' AND ' + g.sql + ' AND ' + receipt.sql + ' AND ' + peers.sql,
      state, result, resultHash, time, time, args.job_id, grant, args.worker_id, leaseHash, time, time,
      ...g.values, ...receipt.values, ...peers.values),
    // Remember only THIS transaction's new terminal transition. A later identical retry must
    // not be mistaken for a fresh completion merely because its result or timestamp matches.
    stmt(env, 'UPDATE crew_connection_claims SET finish_nonce=? WHERE changes()=1 AND grant_id=? AND worker_id=? ' +
      'AND job_id=? AND lease_hash=? AND delegation_revision=?',
      finishNonce, grant, args.worker_id, args.job_id, leaseHash, authority.revision),
    stmt(env, 'INSERT OR IGNORE INTO crew_notifications (id,grant_id,worker_id,job_id,kind,created_at) ' +
      "SELECT 'evt_'||id||'_result',grant_id,requester_worker_id,id,'task_result',? FROM crew_jobs " +
      'WHERE id=? AND grant_id=? AND target_worker_id=? AND state=? AND result_hash=? AND lease_hash=? AND terminal_at>? ' +
      'AND ' + g.sql + ' AND ' + receipt.sql + ' AND ' + peers.sql,
      time, args.job_id, grant, args.worker_id, state, resultHash, leaseHash, time - CREW_LIMITS.retentionMs,
      ...g.values, ...receipt.values, ...peers.values),
    // Completion and its result outbox are inseparable even if a deadline crosses between
    // statements. The fresh transaction nonce excludes an already completed identical retry.
    stmt(env, 'UPDATE crew_jobs SET prompt=NULL WHERE id=? AND EXISTS (SELECT 1 FROM crew_connection_claims c ' +
      'WHERE c.grant_id=? AND c.worker_id=? AND c.job_id=crew_jobs.id AND c.lease_hash=? AND c.finish_nonce=?) ' +
      'AND (NOT ' + g.sql + ' OR NOT ' + peers.sql +
      " OR NOT EXISTS (SELECT 1 FROM crew_notifications n WHERE n.job_id=crew_jobs.id AND n.kind='task_result'))",
      args.job_id, grant, args.worker_id, leaseHash, finishNonce, ...g.values, ...peers.values),
  ]);
  const check = guard(authority, 'finish', at(now));
  enabled(env, grant);
  const row = await stmt(env, 'SELECT * FROM crew_jobs WHERE id=? AND grant_id=? AND target_worker_id=? AND lease_hash=? AND ' +
    receipt.sql + ' AND ' + check.sql, args.job_id, grant, args.worker_id, leaseHash, ...receipt.values, ...check.values).first();
  if (!row || row.state !== state || row.result_hash !== resultHash) refuse('lease_unavailable_or_result_conflict');
  enabled(env, grant);
  return jobView(row, true);
}

const field = (max, min = 1) => ({ type: 'string', minLength: min, maxLength: max });
const integer = (min, max) => ({ type: 'integer', minimum: min, maximum: max });
const workerField = { ...field(100, 5), pattern: '^[A-Za-z0-9_-]+$' };
const privateField = { ...field(43, 43), pattern: '^[A-Za-z0-9_-]+$' };
const requestField = { ...field(128), pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]*$' };
function tool(name, description, properties, required, readOnly, run) {
  return { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
    annotations: { readOnlyHint: readOnly, destructiveHint: false, openWorldHint: false },
    run: async (env, args, grant) => {
      try {
        const output = await run(env, grant, args);
        return { content: [{ type: 'text', text: JSON.stringify(output) }], structuredContent: output };
      } catch (error) {
        if (!(error instanceof CrewError)) throw error;
        return { content: [{ type: 'text', text: error.reason }], structuredContent: { error: { code: error.reason } }, isError: true };
      }
    } };
}
export function connectionDelegationTools(env) {
  if (!flag(env)) return [];
  const worker = { worker_id: workerField }, owner = { ...worker, worker_token: privateField };
  const job = { ...worker, job_id: workerField }, finish = { ...job, lease_token: privateField, result: field(16384, 0) };
  return [
    tool('bridge_worker_delegate_connection',
      'Explicitly delegate queue permissions for this worker to every caller using this OAuth connection. Claim permission also permits renewal of its own still-live delegated task lease. Requires the original private worker capability and acknowledgement. Without expected_revision this is create-only; replacement requires the current public revision and deliberately invalidates old delegated claims. A lost approval response must be reconciled through status. This does not authenticate individual conversations, renew enrollment, or grant Capy writes or ownership.',
      { ...owner, permissions: { type: 'array', minItems: 1, maxItems: 4, uniqueItems: true, items: { enum: [...permissions] } },
        ttl_seconds: integer(300, 86400), expected_revision: { ...field(24, 24), pattern: '^[A-Za-z0-9_-]+$' },
        allow_target_worker_ids: { type: 'array', maxItems: 16, uniqueItems: true, items: workerField },
        acknowledgement: { const: CONNECTION_DELEGATION_ACK, type: 'string' } },
      ['worker_id', 'worker_token', 'permissions', 'acknowledgement'], false, delegateConnection),
    tool('bridge_worker_revoke_connection_delegation', 'Revoke connection delegation using the original worker capability. Existing jobs and claims remain for explicit reconciliation; no ownership moves.',
      owner, ['worker_id', 'worker_token'], false, revokeConnectionDelegation),
    tool('bridge_connection_worker_status', 'Show public connection-delegation scope and expiry for one worker. A capability-protected worker is not opted in automatically.',
      worker, ['worker_id'], true, connectionWorkerStatus),
    tool('bridge_connection_task_list', 'List this opted-in logical worker’s tasks using the approved OAuth connection. No task text is returned.',
      { ...worker, limit: integer(1, 50) }, ['worker_id'], true, listConnectionJobs),
    tool('bridge_connection_task_get', 'Read one task as an opted-in logical worker under this approved OAuth connection. The worker must be its requester or recipient.',
      job, ['worker_id', 'job_id'], true, getConnectionJob),
    tool('bridge_connection_task_enqueue', 'Enqueue a task only with explicit enqueue delegation and an approved same-connection destination. Reuse request_id only for the exact same task. Does not launch a model.',
      { ...worker, target_worker_id: workerField, request_id: requestField, prompt: field(8192), ttl_seconds: integer(60, 86400) },
      ['worker_id', 'target_worker_id', 'request_id', 'prompt'], false, enqueueConnectionJob),
    tool('bridge_connection_task_claim', 'Claim one task for this opted-in logical worker. Generate a fresh unpredictable request_id for each execution attempt; reuse it only for that attempt’s uncertain retry, never derive it from the job ID. retry_receipt is not a fresh admission for another run to begin outside work. Retain the returned lease token privately.',
      { ...job, request_id: requestField, lease_seconds: integer(30, 900) }, ['worker_id', 'job_id', 'request_id'], false, claimConnectionJob),
    tool('bridge_connection_task_renew', 'Renew the same still-live delegated claim for 30–900 seconds using claim permission and its private lease token. Bounded by the job, both workers, OAuth grant, and approval deadlines. Renew before expiry; expired leases cannot be revived. An uncertain retry may extend the deadline again within those limits. This is not exactly idempotent and never admits another execution or renews enrollment.',
      { ...job, lease_token: privateField, lease_seconds: integer(30, 900) }, ['worker_id', 'job_id', 'lease_token'], false, renewConnectionLease),
    tool('bridge_connection_task_complete', 'Complete only the exact delegated claim using its private lease token. Same-result retries are idempotent; expired, replaced, revoked, and conflicting claims fail.',
      finish, ['worker_id', 'job_id', 'lease_token', 'result'], false, (env, grant, args) => finishConnectionJob(env, grant, args, 'completed')),
    tool('bridge_connection_task_fail', 'Fail only the exact delegated claim using its private lease token. No Capy mutation or ownership authority is granted.',
      finish, ['worker_id', 'job_id', 'lease_token', 'result'], false, (env, grant, args) => finishConnectionJob(env, grant, args, 'failed')),
  ];
}
