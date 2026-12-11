import { canonical, randomToken, sha256hex } from './crypto.mjs';

export const CREW_LIMITS = Object.freeze({ workers: 16, storedWorkers: 64, globalStoredWorkers: 1024, jobs: 128, jobsPerWorker: 32, storedJobs: 512, globalStoredJobs: 4096,
  attempts: 3, workerTtlSeconds: 86400, jobTtlSeconds: 3600, retentionMs: 86400000 });
export class CrewError extends Error {
  constructor(reason) { super(reason); this.name = 'CrewError'; this.reason = reason; }
}
const refuse = reason => { throw new CrewError(reason); };
const nowAt = value => value ?? Date.now();
const stmt = (env, sql, ...values) => env.DB.prepare(sql).bind(...values);
// D1 may execute after the JavaScript timestamp was captured. A renewal must
// not revive an enrollment or use a grant that expired while its write waited.
const renewalClock = "MAX(?, (CAST(strftime('%s','now') AS INTEGER) * 1000 + CAST(substr(strftime('%f','now'),4,3) AS INTEGER)))";
const active = "state IN ('queued','leased')";
const terminal = "state IN ('completed','failed','cancelled','expired')";
const grantLive = '(EXISTS (SELECT 1 FROM oauth_tokens ot WHERE ot.grant_id = ? AND ot.expires_at > ?))';
const workerLive = '(EXISTS (SELECT 1 FROM crew_workers w WHERE w.id = ? AND w.grant_id = ? AND w.token_hash = ? AND w.revoked_at IS NULL AND w.expires_at > ?))';
const peerLive = '(EXISTS (SELECT 1 FROM crew_workers w WHERE w.id = ? AND w.grant_id = ? AND w.revoked_at IS NULL AND w.expires_at > ?))';
const jobWorkersLive = `(EXISTS (SELECT 1 FROM crew_workers a JOIN crew_workers b ON b.id = crew_jobs.target_worker_id
  WHERE a.id = crew_jobs.requester_worker_id AND a.grant_id = crew_jobs.grant_id AND b.grant_id = crew_jobs.grant_id
  AND a.revoked_at IS NULL AND b.revoked_at IS NULL AND a.expires_at > ? AND b.expires_at > ?))`;
const jobGrantLive = '(EXISTS (SELECT 1 FROM oauth_tokens ot WHERE ot.grant_id = crew_jobs.grant_id AND ot.expires_at > ?))';
const availableInsert = `INSERT OR IGNORE INTO crew_notifications (id, grant_id, worker_id, job_id, kind, created_at)
  SELECT 'evt_' || id || '_available_' || attempts, grant_id, target_worker_id, id, 'task_available', ? FROM crew_jobs
  WHERE state = 'queued' AND expires_at > ? AND ${jobWorkersLive} AND ${jobGrantLive}`;
const resultInsert = `INSERT OR IGNORE INTO crew_notifications (id, grant_id, worker_id, job_id, kind, created_at)
  SELECT 'evt_' || id || '_result', grant_id, requester_worker_id, id, 'task_result', ? FROM crew_jobs
  WHERE ${terminal} AND terminal_at > ? AND EXISTS (SELECT 1 FROM crew_workers w WHERE w.id = crew_jobs.requester_worker_id
    AND w.grant_id = crew_jobs.grant_id AND w.revoked_at IS NULL AND w.expires_at > ?) AND ${jobGrantLive}`;

function enabled(env, grant) {
  if (env.DOT_ROUTING_ENABLED !== 'true') refuse('routing_disabled');
  if (typeof grant !== 'string' || !grant || grant.length > 200) refuse('unauthorized');
}
function string(value, min, max, pattern) {
  if (typeof value !== 'string' || value.length < min || value.length > max || (pattern && !pattern.test(value))) refuse('invalid_arguments');
  return value;
}
function seconds(value, fallback, min, max) {
  const n = value ?? fallback;
  if (!Number.isInteger(n) || n < min || n > max) refuse('invalid_arguments');
  return n;
}
const id = value => string(value, 5, 100, /^[A-Za-z0-9_-]+$/);
const capability = value => string(value, 43, 43, /^[A-Za-z0-9_-]+$/);
const iso = value => value == null ? null : new Date(value).toISOString();
function workerView(row) { return { worker_id: row.id, name: row.name, role: row.role, expires_at: iso(row.expires_at), revoked: row.revoked_at != null }; }
function jobView(row, contents = false) {
  return { job_id: row.id, requester_worker_id: row.requester_worker_id, target_worker_id: row.target_worker_id, state: row.state,
    attempts: row.attempts, created_at: iso(row.created_at), expires_at: iso(row.expires_at), lease_expires_at: iso(row.lease_until),
    terminal_reason: row.terminal_reason, ...(contents ? { prompt: row.prompt, result: row.result } : {}) };
}

/** Trusted server helper: checks both worker enrollment and the persisted OAuth grant. */
export async function activeCrewWorker(env, grant, workerId, now) {
  if (env.DOT_ROUTING_ENABLED !== 'true') return null;
  const time = nowAt(now);
  return stmt(env, `SELECT id, grant_id, name, role, created_at, expires_at, revoked_at FROM crew_workers
    WHERE id = ? AND grant_id = ? AND revoked_at IS NULL AND expires_at > ? AND ${grantLive}`,
  workerId, grant, time, grant, time).first();
}

/** Only the hash is retained. Return value is safe to serialize; capability is never included. */
export async function authenticateCrewWorker(env, grant, workerId, token, now) {
  enabled(env, grant); id(workerId); capability(token);
  const hash = await sha256hex(token), time = nowAt(now);
  const row = await stmt(env, `SELECT id, grant_id, name, role, created_at, expires_at, revoked_at FROM crew_workers
    WHERE id = ? AND grant_id = ? AND token_hash = ? AND revoked_at IS NULL AND expires_at > ? AND ${grantLive}`,
  workerId, grant, hash, time, grant, time).first();
  if (!row) refuse('worker_unavailable');
  return row;
}

// Revoked and expired rows stay until maintenance retention ends, so each grant's
// stored rows are capped too; one grant cannot exhaust the bridge-wide table.
export async function registerCrewWorker(env, grant, args, now) {
  enabled(env, grant);
  const name = string(args.name, 1, 80).trim(), role = string(args.role ?? 'worker', 1, 40).trim();
  if (!name || !role || /[\x00-\x1f\x7f]/.test(name + role)) refuse('invalid_arguments');
  const ttl = seconds(args.ttl_seconds, CREW_LIMITS.workerTtlSeconds, 300, CREW_LIMITS.workerTtlSeconds);
  const workerId = 'wrk_' + randomToken(18), token = randomToken(), hash = await sha256hex(token), time = nowAt(now);
  const result = await stmt(env, `INSERT INTO crew_workers (id, grant_id, name, role, token_hash, created_at, expires_at)
    SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${grantLive}
    AND (SELECT COUNT(*) FROM crew_workers WHERE grant_id = ? AND revoked_at IS NULL AND expires_at > ?) < ?
    AND (SELECT COUNT(*) FROM crew_workers WHERE grant_id = ?) < ?
    AND (SELECT COUNT(*) FROM crew_workers) < ?`, workerId, grant, name, role, hash, time, time + ttl * 1000,
  grant, time, grant, time, CREW_LIMITS.workers, grant, CREW_LIMITS.storedWorkers, CREW_LIMITS.globalStoredWorkers).run();
  if (!result.meta.changes) refuse('worker_admission_refused');
  return { worker_id: workerId, worker_token: token, name, role, expires_at: iso(time + ttl * 1000),
    identity_note: 'This worker is a routing identity under the connected account; it is not a new Capy account.' };
}

export async function listCrewWorkers(env, grant, args = {}, now) {
  enabled(env, grant);
  const time = nowAt(now);
  const rows = await stmt(env, `SELECT id, name, role, expires_at, revoked_at FROM crew_workers
    WHERE grant_id = ? AND revoked_at IS NULL AND expires_at > ? AND ${grantLive} ORDER BY name, id LIMIT ?`,
  grant, time, grant, time, CREW_LIMITS.workers).all();
  return { workers: rows.results.map(workerView) };
}

export async function renewCrewWorker(env, grant, args, now) {
  enabled(env, grant); id(args.worker_id); capability(args.worker_token);
  const ttl = seconds(args.ttl_seconds, CREW_LIMITS.workerTtlSeconds, 300, CREW_LIMITS.workerTtlSeconds);
  const hash = await sha256hex(args.worker_token), time = nowAt(now);
  const changed = await stmt(env, `UPDATE crew_workers SET expires_at = MAX(expires_at, ?) WHERE id = ? AND grant_id = ? AND token_hash = ?
    AND revoked_at IS NULL AND expires_at > ${renewalClock}
    AND EXISTS (SELECT 1 FROM oauth_tokens ot WHERE ot.grant_id = ? AND ot.expires_at > ${renewalClock})`,
  time + ttl * 1000, args.worker_id, grant, hash, time, grant, time).run();
  if (!changed.meta.changes) refuse('worker_unavailable');
  const row = await activeCrewWorker(env, grant, args.worker_id, nowAt(now));
  if (!row) refuse('worker_unavailable');
  return workerView(row);
}

export async function enqueueCrewJob(env, grant, args, now) {
  enabled(env, grant); id(args.worker_id); id(args.target_worker_id); capability(args.worker_token);
  const key = string(args.request_id, 1, 128, /^[A-Za-z0-9][A-Za-z0-9._:-]*$/), prompt = string(args.prompt, 1, 8192);
  if (!prompt.trim()) refuse('invalid_arguments');
  const ttl = seconds(args.ttl_seconds, CREW_LIMITS.jobTtlSeconds, 60, 86400);
  const hash = await sha256hex(args.worker_token), requestHash = await sha256hex(canonical({ target: args.target_worker_id, prompt, ttl }));
  const time = nowAt(now), jobId = 'job_' + randomToken(18);
  await env.DB.batch([
    stmt(env, `INSERT OR IGNORE INTO crew_jobs (id, grant_id, requester_worker_id, target_worker_id, request_key, request_hash,
      prompt, state, created_at, expires_at, updated_at) SELECT ?, ?, ?, ?, ?, ?, ?, 'queued', ?,
      MIN(?, (SELECT expires_at FROM crew_workers WHERE id = ?), (SELECT expires_at FROM crew_workers WHERE id = ?)), ?
      WHERE ${workerLive} AND ${peerLive} AND ${grantLive}
      AND (SELECT COUNT(*) FROM crew_jobs WHERE grant_id = ? AND ${active}) < ?
      AND (SELECT COUNT(*) FROM crew_jobs WHERE grant_id = ? AND target_worker_id = ? AND ${active}) < ?
      AND (SELECT COUNT(*) FROM crew_jobs WHERE grant_id = ?) < ? AND (SELECT COUNT(*) FROM crew_jobs) < ?`,
    jobId, grant, args.worker_id, args.target_worker_id, key, requestHash, prompt, time, time + ttl * 1000, args.worker_id, args.target_worker_id, time,
    args.worker_id, grant, hash, time, args.target_worker_id, grant, time, grant, time,
    grant, CREW_LIMITS.jobs, grant, args.target_worker_id, CREW_LIMITS.jobsPerWorker, grant, CREW_LIMITS.storedJobs, CREW_LIMITS.globalStoredJobs),
    stmt(env, availableInsert + ' AND id = ?', time, time, time, time, time, jobId),
  ]);
  // Recheck the capability in the read as well: a replay must not reveal a previously admitted job to a revoked caller.
  const row = await stmt(env, `SELECT * FROM crew_jobs WHERE grant_id = ? AND requester_worker_id = ? AND request_key = ?
    AND ${workerLive} AND ${grantLive}`, grant, args.worker_id, key, args.worker_id, grant, hash, nowAt(now), grant, nowAt(now)).first();
  if (!row) refuse('job_admission_refused');
  if (row.request_hash !== requestHash) refuse('idempotency_conflict');
  return { ...jobView(row), duplicate: row.id !== jobId };
}

export async function listCrewJobs(env, grant, args, now) {
  await authenticateCrewWorker(env, grant, args.worker_id, args.worker_token, now);
  const limit = seconds(args.limit, 25, 1, 50), hash = await sha256hex(args.worker_token), time = nowAt(now);
  const rows = await stmt(env, `SELECT * FROM crew_jobs WHERE grant_id = ? AND (requester_worker_id = ? OR target_worker_id = ?)
    AND ${workerLive} AND ${grantLive} ORDER BY created_at DESC, id DESC LIMIT ?`, grant, args.worker_id, args.worker_id,
  args.worker_id, grant, hash, time, grant, time, limit).all();
  return { jobs: rows.results.map(row => jobView(row)) };
}

export async function getCrewJob(env, grant, args, now) {
  enabled(env, grant); id(args.worker_id); id(args.job_id); capability(args.worker_token);
  const hash = await sha256hex(args.worker_token), time = nowAt(now);
  const row = await stmt(env, `SELECT * FROM crew_jobs WHERE id = ? AND grant_id = ? AND (requester_worker_id = ? OR target_worker_id = ?)
    AND ${workerLive} AND ${grantLive}`, args.job_id, grant, args.worker_id, args.worker_id, args.worker_id, grant, hash, time, grant, time).first();
  if (!row) refuse('job_unavailable');
  return jobView(row, true);
}

export async function claimCrewJob(env, grant, args, now) {
  enabled(env, grant); id(args.worker_id); id(args.job_id); capability(args.worker_token);
  const duration = seconds(args.lease_seconds, 300, 30, 900), token = randomToken();
  const workerHash = await sha256hex(args.worker_token), leaseHash = await sha256hex(token), time = nowAt(now);
  const result = await env.DB.batch([
    stmt(env, `UPDATE crew_jobs SET state = 'leased', lease_hash = ?, lease_until = MIN(?, expires_at,
      (SELECT expires_at FROM crew_workers WHERE id = target_worker_id)), attempts = attempts + 1, updated_at = ?
      WHERE id = ? AND grant_id = ? AND target_worker_id = ? AND state = 'queued' AND expires_at > ? AND attempts < ?
      AND ${workerLive} AND ${jobWorkersLive} AND ${grantLive}`, leaseHash, time + duration * 1000, time, args.job_id, grant,
    args.worker_id, time, CREW_LIMITS.attempts, args.worker_id, grant, workerHash, time, time, time, grant, time),
    stmt(env, `DELETE FROM crew_notifications WHERE job_id = ? AND kind = 'task_available'
      AND EXISTS (SELECT 1 FROM crew_jobs j WHERE j.id = ? AND j.lease_hash = ?)`, args.job_id, args.job_id, leaseHash),
  ]);
  if (!result[0].meta.changes) refuse('job_not_claimable');
  const row = await stmt(env, 'SELECT * FROM crew_jobs WHERE id = ? AND lease_hash = ?', args.job_id, leaseHash).first();
  // Revocation after the atomic claim may cancel this row before the response. Do not return a usable claim then.
  if (!row || row.state !== 'leased' || !(await activeCrewWorker(env, grant, args.worker_id, nowAt(now)))) refuse('job_not_claimable');
  return { ...jobView(row, true), lease_token: token };
}

export async function finishCrewJob(env, grant, args, state, now) {
  enabled(env, grant); id(args.worker_id); id(args.job_id); capability(args.worker_token); capability(args.lease_token);
  if (!['completed', 'failed'].includes(state)) refuse('invalid_arguments');
  const resultText = string(args.result, 0, 16384);
  const workerHash = await sha256hex(args.worker_token), leaseHash = await sha256hex(args.lease_token);
  const resultHash = await sha256hex(canonical({ state, result: resultText })), time = nowAt(now);
  await env.DB.batch([
    stmt(env, `UPDATE crew_jobs SET state = ?, result = ?, result_hash = ?, lease_until = NULL, updated_at = ?, terminal_at = ?
      WHERE id = ? AND grant_id = ? AND target_worker_id = ? AND state = 'leased' AND lease_hash = ? AND lease_until > ? AND expires_at > ?
      AND ${workerLive} AND ${jobWorkersLive} AND ${grantLive}`, state, resultText, resultHash, time, time, args.job_id, grant,
    args.worker_id, leaseHash, time, time, args.worker_id, grant, workerHash, time, time, time, grant, time),
    stmt(env, resultInsert + ' AND id = ?', time, time - CREW_LIMITS.retentionMs, time, time, args.job_id),
  ]);
  const row = await stmt(env, `SELECT * FROM crew_jobs WHERE id = ? AND grant_id = ? AND target_worker_id = ? AND lease_hash = ?
    AND ${workerLive} AND ${grantLive}`, args.job_id, grant, args.worker_id, leaseHash,
  args.worker_id, grant, workerHash, nowAt(now), grant, nowAt(now)).first();
  if (!row || row.state !== state || row.result_hash !== resultHash) refuse('lease_unavailable_or_result_conflict');
  return jobView(row, true);
}

export async function renewCrewLease(env, grant, args, now) {
  enabled(env, grant); id(args.worker_id); id(args.job_id); capability(args.worker_token); capability(args.lease_token);
  const duration = seconds(args.lease_seconds, 300, 30, 900);
  const workerHash = await sha256hex(args.worker_token), leaseHash = await sha256hex(args.lease_token), time = nowAt(now);
  // Reuse the fixed predicates' argument order, but fence every renewal authority
  // at SQL execution time, including both workers and the authenticated grant.
  const currentWorker = workerLive.replaceAll('> ?', `> ${renewalClock}`);
  const currentPeers = jobWorkersLive.replaceAll('> ?', `> ${renewalClock}`);
  const currentGrant = grantLive.replaceAll('> ?', `> ${renewalClock}`);
  // A delegated claim has a second, authoritative deadline in its receipt.
  // Keep the claim on its original renewal path even when delegation is disabled
  // or revoked: the optional tables and outstanding claims survive flag-off.
  // The schema is installed only by the separate maintenance/activation procedure;
  // an absent table is supported on the legacy deployment, but not with delegation on.
  let claimsTable;
  try {
    claimsTable = await stmt(env, "SELECT type FROM sqlite_master WHERE name = 'crew_connection_claims'").first();
  } catch { refuse('lease_unavailable'); }
  if (claimsTable ? claimsTable.type !== 'table' : env.CREW_CONNECTION_DELEGATION_ENABLED === 'true') refuse('lease_unavailable');
  // Check provenance in the UPDATE itself, not in a preflight claim read. The
  // unique (job_id, attempt) receipt identifies a delegated attempt even if its
  // lease hash or deadline is already inconsistent. An older attempt is harmless.
  const legacyClaim = claimsTable ? ' AND NOT EXISTS (SELECT 1 FROM crew_connection_claims c WHERE c.job_id=crew_jobs.id AND c.attempt=crew_jobs.attempts)' : '';
  const changed = await stmt(env, `UPDATE crew_jobs SET lease_until = MIN(MAX(lease_until, ?), expires_at,
    (SELECT expires_at FROM crew_workers WHERE id = target_worker_id)), updated_at = ?
    WHERE id = ? AND grant_id = ? AND target_worker_id = ? AND state = 'leased' AND lease_hash = ?
    AND lease_until > ${renewalClock} AND expires_at > ${renewalClock}
    AND ${currentWorker} AND ${currentPeers} AND ${currentGrant}${legacyClaim}`, time + duration * 1000, time,
  args.job_id, grant, args.worker_id, leaseHash, time, time, args.worker_id, grant, workerHash, time, time, time, grant, time).run();
  if (!changed.meta.changes) refuse('lease_unavailable');
  return getCrewJob(env, grant, args, now);
}

export async function revokeCrewWorker(env, grant, args, now) {
  enabled(env, grant); id(args.worker_id); capability(args.worker_token);
  const hash = await sha256hex(args.worker_token), time = nowAt(now);
  const result = await env.DB.batch([
    stmt(env, `UPDATE crew_workers SET revoked_at = ? WHERE id = ? AND grant_id = ? AND token_hash = ?
      AND revoked_at IS NULL AND expires_at > ? AND ${grantLive}`, time, args.worker_id, grant, hash, time, grant, time),
    stmt(env, `UPDATE crew_jobs SET state = 'cancelled', terminal_reason = 'worker_revoked', lease_hash = NULL, lease_until = NULL,
      updated_at = ?, terminal_at = ? WHERE grant_id = ? AND (requester_worker_id = ? OR target_worker_id = ?) AND ${active}
      AND EXISTS (SELECT 1 FROM crew_workers w WHERE w.id = ? AND w.grant_id = ? AND w.token_hash = ? AND w.revoked_at = ?)`,
    time, time, grant, args.worker_id, args.worker_id, args.worker_id, grant, hash, time),
    stmt(env, `DELETE FROM crew_notifications WHERE worker_id = ? AND grant_id = ? AND EXISTS
      (SELECT 1 FROM crew_workers w WHERE w.id = ? AND w.token_hash = ? AND w.revoked_at IS NOT NULL)`, args.worker_id, grant, args.worker_id, hash),
    stmt(env, resultInsert, time, time - CREW_LIMITS.retentionMs, time, time),
  ]);
  if (!result[0].meta.changes) refuse('worker_unavailable');
  return { worker_id: args.worker_id, revoked: true };
}

/** Called by the scheduler; a lease does not authorize completion after its deadline even before this runs. */
export async function maintainCrew(env, now) {
  if (env.DOT_ROUTING_ENABLED !== 'true') return;
  const time = nowAt(now), cutoff = time - CREW_LIMITS.retentionMs;
  await env.DB.batch([
    stmt(env, `UPDATE crew_jobs SET state = CASE WHEN expires_at <= ? THEN 'expired' ELSE 'cancelled' END,
      terminal_reason = CASE WHEN expires_at <= ? THEN 'job_expired' ELSE 'worker_or_grant_unavailable' END,
      lease_hash = NULL, lease_until = NULL, updated_at = ?, terminal_at = ? WHERE ${active}
      AND (expires_at <= ? OR NOT ${jobWorkersLive} OR NOT ${jobGrantLive})`, time, time, time, time, time, time, time, time),
    stmt(env, `UPDATE crew_jobs SET state = 'failed', terminal_reason = 'lease_attempts_exhausted', lease_hash = NULL,
      lease_until = NULL, updated_at = ?, terminal_at = ? WHERE state = 'leased' AND lease_until <= ? AND attempts >= ?`,
    time, time, time, CREW_LIMITS.attempts),
    stmt(env, `UPDATE crew_jobs SET state = 'queued', lease_hash = NULL, lease_until = NULL, updated_at = ?
      WHERE state = 'leased' AND lease_until <= ? AND expires_at > ? AND attempts < ? AND ${jobWorkersLive} AND ${jobGrantLive}`,
    time, time, time, CREW_LIMITS.attempts, time, time, time),
    stmt(env, `DELETE FROM crew_notifications WHERE kind = 'task_available' AND NOT EXISTS
      (SELECT 1 FROM crew_jobs j WHERE j.id = crew_notifications.job_id AND j.state = 'queued' AND j.expires_at > ?)`, time),
    stmt(env, availableInsert, time, time, time, time, time),
    stmt(env, resultInsert, time, cutoff, time, time),
    stmt(env, 'DELETE FROM crew_notifications WHERE created_at <= ?', cutoff),
    stmt(env, `DELETE FROM crew_jobs WHERE ${terminal} AND terminal_at <= ?`, cutoff),
    stmt(env, `DELETE FROM crew_workers WHERE (expires_at <= ? OR revoked_at <= ?) AND NOT EXISTS
      (SELECT 1 FROM crew_jobs j WHERE j.requester_worker_id = crew_workers.id OR j.target_worker_id = crew_workers.id)`, cutoff, cutoff),
  ]);
}

/** Recheck immediately before callback dispatch; old task-available events must never wake a new lease. */
export async function crewNotificationEligible(env, notification, now) {
  if (!notification || env.DOT_ROUTING_ENABLED !== 'true') return false;
  const time = nowAt(now);
  if (!(await activeCrewWorker(env, notification.grant_id, notification.worker_id, time))) return false;
  const kind = notification.kind;
  if (!['task_available', 'task_result'].includes(kind)) return false;
  const row = await stmt(env, `SELECT j.* FROM crew_jobs j JOIN crew_notifications n ON n.job_id = j.id
    WHERE n.id = ? AND n.grant_id = ? AND n.worker_id = ? AND n.job_id = ? AND n.kind = ? AND n.created_at > ?`,
  notification.id, notification.grant_id, notification.worker_id, notification.job_id, kind, time - CREW_LIMITS.retentionMs).first();
  if (!row || row.grant_id !== notification.grant_id) return false;
  if (kind === 'task_result') return row.requester_worker_id === notification.worker_id && ['completed','failed','cancelled','expired'].includes(row.state);
  return row.target_worker_id === notification.worker_id && row.state === 'queued' && row.expires_at > time &&
    !!(await activeCrewWorker(env, row.grant_id, row.requester_worker_id, time)) && notification.id === `evt_${row.id}_available_${row.attempts}`;
}

const str = (max, min = 1) => ({ type: 'string', minLength: min, maxLength: max });
const workerFields = { worker_id: { ...str(100, 5), pattern: '^[A-Za-z0-9_-]+$' }, worker_token: { ...str(43, 43), pattern: '^[A-Za-z0-9_-]+$' } };
const schema = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });
const integer = (min, max) => ({ type: 'integer', minimum: min, maximum: max });
function tool(name, description, properties, required, readOnly, run) {
  return { name, description, inputSchema: schema(properties, required), annotations: { readOnlyHint: readOnly, destructiveHint: false, openWorldHint: false },
    run: async (env, args, grant) => {
      try {
        const output = await run(env, grant, args);
        return { content: [{ type: 'text', text: JSON.stringify(output) }], structuredContent: output };
      } catch (error) {
        if (!(error instanceof CrewError)) throw error;
        const output = { error: { code: error.reason } };
        return { content: [{ type: 'text', text: error.reason }], structuredContent: output, isError: true };
      }
    } };
}

export function crewTools(env) {
  if (env.DOT_ROUTING_ENABLED !== 'true') return [];
  const identity = Object.keys(workerFields), job = { ...workerFields, job_id: str(100, 5) }, jobRequired = [...identity, 'job_id'];
  const finish = { ...job, lease_token: str(43, 43), result: str(16384, 0) };
  return [
    tool('bridge_worker_list', 'List active named workers under this connection so tasks can be addressed to a worker_id. Capabilities are never listed.',
      {}, [], true, listCrewWorkers),
    tool('bridge_worker_register', 'Create a named routing worker for this connected account. Save the returned capability in this thread; it is shown once. This does not create a Capy account or a ChatGPT conversation.',
      { name: str(80), role: str(40), ttl_seconds: integer(300, 86400) }, ['name'], false, registerCrewWorker),
    tool('bridge_worker_renew', 'Extend an active worker enrollment by up to one day; this does not extend existing job deadlines.',
      { ...workerFields, ttl_seconds: integer(300, 86400) }, identity, false, renewCrewWorker),
    { ...tool('bridge_worker_revoke', 'Revoke this worker capability and cancel its unfinished jobs.', workerFields, identity, false, revokeCrewWorker),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false } },
    tool('bridge_task_enqueue', 'Send a task to one enrolled worker under this connection. Reuse request_id only for the exact same task. No model run is started by this tool.',
      { ...workerFields, target_worker_id: str(100, 5), request_id: { ...str(128), pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]*$' }, prompt: str(8192), ttl_seconds: integer(60, 86400) },
      [...identity, 'target_worker_id', 'request_id', 'prompt'], false, enqueueCrewJob),
    tool('bridge_task_list', 'List tasks sent by or assigned to this worker, without task or result text.',
      { ...workerFields, limit: integer(1, 50) }, identity, true, listCrewJobs),
    tool('bridge_task_get', 'Read one task and its result using its requester or assigned worker capability.', job, jobRequired, true, getCrewJob),
    tool('bridge_task_claim', 'Claim one queued task for 30–900 seconds. Only one claimant wins; retain the returned lease token. Expired claims cannot complete.',
      { ...job, lease_seconds: integer(30, 900) }, jobRequired, false, claimCrewJob),
    tool('bridge_task_renew', 'Renew a still-active capability-claimed task lease for 30–900 seconds, bounded by the task and worker deadlines. Delegated claims require bridge_connection_task_renew, even if delegation is disabled. Keep the same lease token; renew before expiry during longer work.',
      { ...job, lease_token: str(43, 43), lease_seconds: integer(30, 900) }, [...jobRequired, 'lease_token'], false, renewCrewLease),
    tool('bridge_task_complete', 'Finish a claimed task with its result. A repeated identical completion is safe; changed or stale lease results are refused.',
      finish, [...jobRequired, 'lease_token', 'result'], false, (e, g, a) => finishCrewJob(e, g, a, 'completed')),
    tool('bridge_task_fail', 'Finish a claimed task with a failure explanation. The requester receives a result notification.',
      finish, [...jobRequired, 'lease_token', 'result'], false, (e, g, a) => finishCrewJob(e, g, a, 'failed')),
  ];
}

export { jobView as crewJobView, tool as crewTool };
