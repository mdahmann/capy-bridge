// This is a bridge-only fence. Native Capy clients can still write outside this bridge.
// AUTH_DB/crew workers/ownership must use the SAME D1 binding. Identity and namespace are
// supplied by verified server configuration, never tool arguments, names or chat metadata.
// resolveResource(env, grant, {kind,id}) must use THIS identity's Capy credential to resolve
// a canonical {kind,id,project_id,ref?} and verify current project access. Invoke it before
// every claim or mutation; acceptance invokes it again for the destination identity.
import { canonical, randomToken, sha256hex } from './crypto.mjs';
import { identityEnabled, identityId, projectAllowed } from './identities.mjs';

export const OWNERSHIP_LIMITS = Object.freeze({ resources: 4096, globalResources: 16384,
  operations: 16384, operationsPerResource: 512, handoffs: 8192, handoffMs: 3_600_000 });
export class OwnershipError extends Error {
  constructor(reason, operationId) { super(reason); this.name = 'OwnershipError'; this.reason = reason;
    if (operationId) this.operation_id = operationId; }
}
const refuse = (reason, operationId) => { throw new OwnershipError(reason, operationId); };
const NOW = "(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))";
const openStates = "('admitted','dispatched','uncertain')";
const sql = (env, query, ...values) => env.DB.prepare(query).bind(...values);
const iso = value => value == null ? null : new Date(value).toISOString();
const authSql = `EXISTS (SELECT 1 FROM crew_workers w WHERE w.id=? AND w.grant_id=? AND w.token_hash=?
  AND w.revoked_at IS NULL AND w.expires_at>MAX(?,${NOW}))
  AND EXISTS (SELECT 1 FROM oauth_tokens t JOIN oauth_grant_identities gi ON gi.grant_id=t.grant_id
    WHERE t.grant_id=? AND gi.identity_id=? AND t.expires_at>MAX(?,${NOW}))`;
const authValues = a => [a.worker, a.grant, a.hash, a.at, a.grant, a.identity, a.at];
const pendingSql = `EXISTS (SELECT 1 FROM ownership_operations o WHERE o.namespace=r.namespace
  AND o.resource_kind=r.resource_kind AND o.resource_id=r.resource_id AND o.state IN ${openStates})`;
const offerSql = `EXISTS (SELECT 1 FROM ownership_handoffs h WHERE h.namespace=r.namespace
  AND h.resource_kind=r.resource_kind AND h.resource_id=r.resource_id AND h.state='offered')`;
const currentSql = `r.namespace=? AND r.resource_kind=? AND r.resource_id=? AND r.project_id=?
  AND r.owner_identity_id=? AND r.owner_grant_id=? AND r.owner_worker_id=? AND r.epoch=?`;
const currentValues = (a, r) => [a.namespace, r.kind, r.id, r.project_id, a.identity, a.grant, a.worker, a.epoch];

function string(value, max = 200, pattern = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/) {
  if (typeof value !== 'string' || !value.length || value.length > max || !pattern.test(value)) refuse('ownership_invalid_arguments');
  return value;
}
// OAuth's server-generated request/grant id is base64url (randomToken(18)).
// Unlike resource ids and user-supplied request keys, it may begin with '-' or
// '_'. Keep the validation specific to grants; the persisted token, identity,
// worker hash and expiry checks remain the authorization boundary.
const grantId = value => string(value, 200, /^[A-Za-z0-9_-]+$/);
function plain(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value)) || Object.keys(value).some(k => !allowed.includes(k))) refuse('ownership_invalid_arguments');
  return value;
}
function settings(env, identity = true) {
  if (env.OWNERSHIP_ENABLED !== 'true') refuse('ownership_disabled');
  if (!identityEnabled(env)) refuse('ownership_identity_disabled');
  try {
    const namespace = string(env.OWNERSHIP_NAMESPACE);
    return { namespace, ...(identity ? { identity: string(identityId(env)) } : {}) };
  } catch { refuse('ownership_configuration_invalid'); }
}
function resource(value) {
  plain(value, ['kind', 'id', 'project_id', 'ref']);
  if (!Object.hasOwn(value, 'kind') || !['thread', 'issue'].includes(value.kind)) refuse('ownership_invalid_arguments');
  return { kind: value.kind, id: string(value.id), project_id: string(value.project_id), ref: string(value.ref ?? value.id) };
}
function accessibleResource(env, value) {
  const r = resource(value);
  if (!projectAllowed(env, r.project_id)) refuse('ownership_project_not_permitted');
  return r;
}
async function actor(env, grant, proof, epoch = false) {
  const configured = settings(env);
  plain(proof, ['worker_id', 'worker_token', 'epoch', 'request_id']);
  const worker = string(proof.worker_id, 100, /^wrk_[A-Za-z0-9_-]{24}$/);
  const token = string(proof.worker_token, 43, /^[A-Za-z0-9_-]{43}$/);
  if (epoch && (!Object.hasOwn(proof, 'epoch') || !Number.isSafeInteger(proof.epoch) || proof.epoch < 1)) refuse('ownership_epoch_required');
  return { ...configured, grant: grantId(grant), worker, epoch: proof.epoch, hash: await sha256hex(token), at: Date.now() };
}
async function authenticate(env, a) {
  if (!(await sql(env, 'SELECT 1 AS ok WHERE ' + authSql, ...authValues(a)).first())) refuse('ownership_worker_unavailable');
}
const opView = row => ({ operation_id: row.id, state: row.state, epoch: row.epoch,
  created_at: iso(row.created_at), dispatched_at: iso(row.dispatched_at), settled_at: iso(row.settled_at) });
const handoffView = row => ({ handoff_id: row.id, state: row.state, epoch: row.from_epoch,
  target_identity_id: row.to_identity_id, target_worker_id: row.to_worker_id, expires_at: iso(row.expires_at) });
const ownerView = row => row ? { owned: true,
  resource: { kind: row.resource_kind, id: row.resource_id, ref: row.resource_ref, project_id: row.project_id },
  owner: { identity_id: row.owner_identity_id, worker_id: row.owner_worker_id, epoch: row.epoch },
  created_at: iso(row.created_at), updated_at: iso(row.updated_at) } : { owned: false };

/** Trusted server lookup for feedback filtering; never return this internal row as a tool result. */
export async function ownershipRecord(env, reference) {
  if (env.OWNERSHIP_ENABLED !== 'true') return null;
  const { namespace } = settings(env, false);
  if (!['thread', 'issue'].includes(reference?.kind)) refuse('ownership_invalid_arguments');
  return sql(env, 'SELECT * FROM ownership_resources WHERE namespace=? AND resource_kind=? AND resource_id=?',
    namespace, reference.kind, string(reference.id)).first();
}

/** Read visibility is not write authority. The caller must first resolve current project access. */
export async function ownershipStatus(env, grant, canonicalResource) {
  const { namespace, identity } = settings(env), r = accessibleResource(env, canonicalResource), at = Date.now();
  if (!(await sql(env, 'SELECT 1 AS ok FROM oauth_tokens t JOIN oauth_grant_identities gi ON gi.grant_id=t.grant_id WHERE t.grant_id=? AND gi.identity_id=? AND t.expires_at>MAX(?, ' + NOW + ') LIMIT 1', grantId(grant), identity, at).first())) refuse('ownership_connection_expired');
  const row = await ownershipRecord(env, r);
  if (!row) return { owned: false, resource: r };
  const pending = await sql(env, `SELECT id,state,epoch,created_at,dispatched_at,settled_at FROM ownership_operations
    WHERE namespace=? AND resource_kind=? AND resource_id=? AND state IN ${openStates} LIMIT 1`, namespace, r.kind, r.id).first();
  const offer = await sql(env, "SELECT * FROM ownership_handoffs WHERE namespace=? AND resource_kind=? AND resource_id=? AND state='offered' LIMIT 1", namespace, r.kind, r.id).first();
  return { ...ownerView(row), pending_operation: pending ? opView(pending) : null, pending_handoff: offer ? handoffView(offer) : null,
    authority: 'visibility_does_not_authorize_mutation' };
}

/** Claim only a never-owned canonical item. Expired owners remain owners. */
export async function claimOwnership(env, grant, proof, canonicalResource) {
  const a = await actor(env, grant, proof), r = accessibleResource(env, canonicalResource);
  const inserted = await sql(env, `INSERT OR IGNORE INTO ownership_resources
    (namespace,resource_kind,resource_id,resource_ref,project_id,owner_identity_id,owner_grant_id,owner_worker_id,epoch,created_at,updated_at)
    SELECT ?,?,?,?,?,?,?,?,1,?,? WHERE ${authSql}
      AND NOT EXISTS (SELECT 1 FROM ownership_creations c WHERE c.namespace=? AND c.project_id=? AND c.state IN ${openStates})
      AND (SELECT COUNT(*) FROM ownership_resources WHERE namespace=?)<? AND (SELECT COUNT(*) FROM ownership_resources)<?`,
  a.namespace, r.kind, r.id, r.ref, r.project_id, a.identity, a.grant, a.worker, a.at, a.at, ...authValues(a),
  a.namespace, r.project_id, a.namespace, OWNERSHIP_LIMITS.resources, OWNERSHIP_LIMITS.globalResources).run();
  await authenticate(env, { ...a, at: Date.now() });
  const row = await ownershipRecord(env, r);
  if (!row || row.owner_identity_id !== a.identity || row.owner_grant_id !== a.grant || row.owner_worker_id !== a.worker || row.project_id !== r.project_id) refuse('ownership_claim_refused');
  return { ...ownerView(row), duplicate: inserted.meta.changes !== 1 };
}

export async function offerOwnershipHandoff(env, grant, proof, canonicalResource, destination) {
  const a = await actor(env, grant, proof, true), r = accessibleResource(env, canonicalResource);
  plain(destination, ['request_id', 'target_identity_id', 'target_worker_id']);
  const requestId = string(destination.request_id, 128), toIdentity = string(destination.target_identity_id);
  const toWorker = string(destination.target_worker_id, 100, /^wrk_[A-Za-z0-9_-]{24}$/);
  if (toIdentity === a.identity && toWorker === a.worker) refuse('ownership_same_owner');
  const hash = await sha256hex(canonical({ resource: r, identity: toIdentity, worker: toWorker })), id = 'hof_' + randomToken(18);
  a.at = Date.now();
  const inserted = await sql(env, `INSERT OR IGNORE INTO ownership_handoffs
    (id,namespace,resource_kind,resource_id,resource_ref,project_id,from_identity_id,from_grant_id,from_worker_id,from_epoch,
      to_identity_id,to_grant_id,to_worker_id,request_id,request_hash,state,created_at,expires_at,updated_at)
    SELECT ?,r.namespace,r.resource_kind,r.resource_id,?,r.project_id,r.owner_identity_id,r.owner_grant_id,r.owner_worker_id,r.epoch,
      ?,target.grant_id,target.id,?,?,'offered',?,?,? FROM ownership_resources r JOIN crew_workers target ON target.id=?
    WHERE ${currentSql} AND ${authSql} AND NOT ${pendingSql} AND NOT ${offerSql}
      AND target.revoked_at IS NULL AND target.expires_at>MAX(?,${NOW})
      AND EXISTS (SELECT 1 FROM oauth_tokens t JOIN oauth_grant_identities gi ON gi.grant_id=t.grant_id
        WHERE t.grant_id=target.grant_id AND gi.identity_id=? AND t.expires_at>MAX(?,${NOW}))
      AND (SELECT COUNT(*) FROM ownership_handoffs)<?`,
  id, r.ref, toIdentity, requestId, hash, a.at, a.at + OWNERSHIP_LIMITS.handoffMs, a.at, toWorker,
  ...currentValues(a, r), ...authValues(a), a.at, toIdentity, a.at, OWNERSHIP_LIMITS.handoffs).run();
  const row = await sql(env, `SELECT * FROM ownership_handoffs WHERE namespace=? AND resource_kind=? AND resource_id=?
    AND from_epoch=? AND request_id=? AND from_identity_id=? AND from_grant_id=? AND from_worker_id=? AND ${authSql}`,
  a.namespace, r.kind, r.id, a.epoch, requestId, a.identity, a.grant, a.worker, ...authValues({ ...a, at: Date.now() })).first();
  if (!row) refuse('ownership_handoff_refused');
  if (row.request_hash !== hash) refuse('ownership_idempotency_conflict');
  return { ...handoffView(row), duplicate: inserted.meta.changes !== 1 };
}

export async function acceptOwnershipHandoff(env, grant, proof, handoffId, resolveResource) {
  const a = await actor(env, grant, proof);
  await authenticate(env, a);
  const offer = await sql(env, `SELECT * FROM ownership_handoffs WHERE id=? AND namespace=?
    AND to_identity_id=? AND to_grant_id=? AND to_worker_id=?`, string(handoffId), a.namespace, a.identity, a.grant, a.worker).first();
  if (!offer) refuse('ownership_handoff_unavailable');
  if (typeof resolveResource !== 'function') refuse('ownership_configuration_invalid');
  const r = accessibleResource(env, await resolveResource(env, grant, { kind: offer.resource_kind, id: offer.resource_ref }));
  if (r.kind !== offer.resource_kind || r.id !== offer.resource_id || r.project_id !== offer.project_id) refuse('ownership_resource_mismatch');
  a.at = Date.now();
  const current = { ...a, identity: offer.from_identity_id, grant: offer.from_grant_id, worker: offer.from_worker_id, epoch: offer.from_epoch };
  const [changed] = await env.DB.batch([
    sql(env, `UPDATE ownership_resources AS r SET owner_identity_id=?,owner_grant_id=?,owner_worker_id=?,epoch=epoch+1,resource_ref=?,updated_at=?
      WHERE ${currentSql} AND ${authSql} AND NOT ${pendingSql}
        AND EXISTS (SELECT 1 FROM ownership_handoffs h WHERE h.id=? AND h.namespace=r.namespace AND h.resource_kind=r.resource_kind
          AND h.resource_id=r.resource_id AND h.from_epoch=r.epoch AND h.state='offered' AND h.expires_at>MAX(?,${NOW}))
        AND EXISTS (SELECT 1 FROM crew_workers source WHERE source.id=r.owner_worker_id AND source.grant_id=r.owner_grant_id
          AND source.revoked_at IS NULL AND source.expires_at>MAX(?,${NOW}))
        AND EXISTS (SELECT 1 FROM oauth_tokens t JOIN oauth_grant_identities gi ON gi.grant_id=t.grant_id
          WHERE t.grant_id=r.owner_grant_id AND gi.identity_id=r.owner_identity_id AND t.expires_at>MAX(?,${NOW}))`,
    a.identity, a.grant, a.worker, r.ref, a.at, ...currentValues(current, r), ...authValues(a), offer.id, a.at, a.at, a.at),
    sql(env, `UPDATE ownership_handoffs SET state='accepted',updated_at=? WHERE id=? AND state='offered' AND changes()=1`, a.at, offer.id),
  ]);
  await authenticate(env, { ...a, at: Date.now() });
  const stored = await sql(env, 'SELECT * FROM ownership_handoffs WHERE id=?', offer.id).first();
  if (stored?.state !== 'accepted') refuse('ownership_handoff_refused');
  return { ...handoffView(stored), duplicate: changed.meta.changes !== 1, ownership: ownerView(await ownershipRecord(env, r)) };
}

export async function cancelOwnershipHandoff(env, grant, proof, canonicalResource, handoffId) {
  const a = await actor(env, grant, proof, true), r = accessibleResource(env, canonicalResource);
  const changed = await sql(env, `UPDATE ownership_handoffs SET state='cancelled',updated_at=?
    WHERE id=? AND namespace=? AND resource_kind=? AND resource_id=? AND state='offered' AND from_identity_id=? AND from_grant_id=? AND from_worker_id=? AND from_epoch=?
      AND EXISTS (SELECT 1 FROM ownership_resources r WHERE ${currentSql}) AND ${authSql}`,
  a.at, string(handoffId), a.namespace, r.kind, r.id, a.identity, a.grant, a.worker, a.epoch, ...currentValues(a, r), ...authValues(a)).run();
  if (changed.meta.changes !== 1) refuse('ownership_handoff_refused');
  return { handoff_id: handoffId, state: 'cancelled' };
}

/** Internal execution reservation; operation_token MUST NOT be serialized to an MCP caller. */
export async function reserveOwnedMutation(env, grant, proof, canonicalResource, descriptor) {
  const a = await actor(env, grant, proof, true), r = accessibleResource(env, canonicalResource);
  plain(descriptor, ['request_id', 'operation', 'input']);
  const requestId = string(descriptor.request_id, 128), operation = string(descriptor.operation, 100);
  let body;
  try { body = canonical({ resource: r, operation, input: descriptor.input }); }
  catch { refuse('ownership_invalid_arguments'); }
  if (typeof body !== 'string' || body.length > 131072) refuse('ownership_invalid_arguments');
  const requestHash = await sha256hex(body), token = randomToken(), tokenHash = await sha256hex(token), id = 'ownop_' + randomToken(18);
  a.at = Date.now();
  const inserted = await sql(env, `INSERT OR IGNORE INTO ownership_operations
    (id,namespace,resource_kind,resource_id,epoch,identity_id,grant_id,worker_id,request_id,request_hash,operation,token_hash,state,created_at,updated_at)
    SELECT ?,r.namespace,r.resource_kind,r.resource_id,r.epoch,?,?,?,?,?,?,?,'admitted',?,? FROM ownership_resources r
    WHERE ${currentSql} AND ${authSql} AND NOT ${pendingSql} AND NOT ${offerSql}
      AND (SELECT COUNT(*) FROM ownership_operations)<?
      AND (SELECT COUNT(*) FROM ownership_operations o WHERE o.namespace=r.namespace AND o.resource_kind=r.resource_kind AND o.resource_id=r.resource_id)<?`,
  id, a.identity, a.grant, a.worker, requestId, requestHash, operation, tokenHash, a.at, a.at,
  ...currentValues(a, r), ...authValues(a), OWNERSHIP_LIMITS.operations, OWNERSHIP_LIMITS.operationsPerResource).run();
  const row = await sql(env, `SELECT o.* FROM ownership_operations o JOIN ownership_resources r
    ON r.namespace=o.namespace AND r.resource_kind=o.resource_kind AND r.resource_id=o.resource_id
    WHERE ${currentSql} AND o.epoch=? AND o.request_id=? AND o.identity_id=? AND o.grant_id=? AND o.worker_id=? AND ${authSql}`,
  ...currentValues(a, r), a.epoch, requestId, a.identity, a.grant, a.worker, ...authValues({ ...a, at: Date.now() })).first();
  if (!row) refuse('ownership_mutation_refused');
  if (row.request_hash !== requestHash) refuse('ownership_idempotency_conflict');
  return { ...opView(row), duplicate: inserted.meta.changes !== 1, ...(row.id === id ? { operation_token: token } : {}) };
}

async function executor(env, reservation) {
  const { namespace, identity } = settings(env);
  const id = string(reservation?.operation_id, 100), token = string(reservation?.operation_token, 43, /^[A-Za-z0-9_-]{43}$/);
  return { namespace, identity, id, hash: await sha256hex(token), at: Date.now() };
}

export async function dispatchOwnedMutation(env, grant, proof, reservation) {
  const a = await actor(env, grant, proof, true), execution = await executor(env, reservation);
  a.at = Date.now();
  const changed = await sql(env, `UPDATE ownership_operations AS o SET state='dispatched',dispatched_at=?,updated_at=?
    WHERE o.id=? AND o.namespace=? AND o.token_hash=? AND o.state='admitted' AND o.epoch=?
      AND o.identity_id=? AND o.grant_id=? AND o.worker_id=? AND ${authSql}
      AND EXISTS (SELECT 1 FROM ownership_resources r WHERE r.namespace=o.namespace AND r.resource_kind=o.resource_kind
        AND r.resource_id=o.resource_id AND r.epoch=o.epoch AND r.owner_identity_id=o.identity_id
        AND r.owner_grant_id=o.grant_id AND r.owner_worker_id=o.worker_id)
      RETURNING MIN((SELECT w.expires_at FROM crew_workers w WHERE w.id=ownership_operations.worker_id),
        (SELECT MAX(t.expires_at) FROM oauth_tokens t WHERE t.grant_id=ownership_operations.grant_id)) AS valid_until`,
  a.at, a.at, execution.id, execution.namespace, execution.hash, a.epoch, a.identity, a.grant, a.worker, ...authValues(a)).first();
  if (!changed) refuse('ownership_dispatch_refused', execution.id);
  return { operation_id: execution.id, state: 'dispatched', epoch: a.epoch, valid_until: changed.valid_until };
}

/** Only the server-side executor may settle a known response. Unknown/timeout stays blocking. */
export async function settleOwnedMutation(env, reservation, verdict) {
  const e = await executor(env, reservation);
  plain(verdict, ['outcome', 'receipt']);
  if (!['applied', 'not_applied', 'uncertain'].includes(verdict.outcome)) refuse('ownership_invalid_verdict');
  const hash = await sha256hex(canonical(verdict));
  await sql(env, `UPDATE ownership_operations SET state=?,outcome_hash=?,settled_at=?,updated_at=?
    WHERE id=? AND namespace=? AND identity_id=? AND token_hash=? AND state='dispatched'`, verdict.outcome, hash,
  verdict.outcome === 'uncertain' ? null : e.at, e.at, e.id, e.namespace, e.identity, e.hash).run();
  const row = await sql(env, 'SELECT * FROM ownership_operations WHERE id=? AND namespace=? AND identity_id=? AND token_hash=?', e.id, e.namespace, e.identity, e.hash).first();
  if (!row || row.state !== verdict.outcome || row.outcome_hash !== hash) refuse('ownership_settlement_pending', e.id);
  return opView(row);
}

/** Cancelling an admission is safe: the dispatch CAS then cannot start its external request. */
export async function cancelAdmittedMutation(env, grant, proof, canonicalResource, operationId) {
  const a = await actor(env, grant, proof, true), r = accessibleResource(env, canonicalResource);
  const changed = await sql(env, `UPDATE ownership_operations SET state='not_applied',settled_at=?,updated_at=?
    WHERE id=? AND namespace=? AND resource_kind=? AND resource_id=? AND state='admitted' AND identity_id=? AND grant_id=? AND worker_id=? AND epoch=?
      AND EXISTS (SELECT 1 FROM ownership_resources r WHERE ${currentSql}) AND ${authSql}`,
  a.at, a.at, string(operationId), a.namespace, r.kind, r.id, a.identity, a.grant, a.worker, a.epoch, ...currentValues(a, r), ...authValues(a)).run();
  if (changed.meta.changes !== 1) refuse('ownership_operation_not_cancellable');
  return { operation_id: operationId, state: 'not_applied' };
}

/** Trusted operator/provider adapter only, NOT a tool accepting a caller's claimed outcome.
 * readTerminal must establish provider finality. A missing object or a quiet worker is NOT
 * proof that a timed-out request cannot still complete. No generic auto-reconciler is supplied.
 */
export async function reconcileOwnedMutation(env, grant, proof, canonicalResource, operationId, readTerminal) {
  const a = await actor(env, grant, proof, true), r = accessibleResource(env, canonicalResource);
  await authenticate(env, a);
  const row = await sql(env, `SELECT o.* FROM ownership_operations o JOIN ownership_resources r
    ON r.namespace=o.namespace AND r.resource_kind=o.resource_kind AND r.resource_id=o.resource_id
    WHERE o.id=? AND ${currentSql} AND o.epoch=r.epoch AND o.state IN ('dispatched','uncertain')`, string(operationId), ...currentValues(a, r)).first();
  if (!row || typeof readTerminal !== 'function') refuse('ownership_reconciliation_unavailable');
  const verdict = await readTerminal(env, { operation_id: row.id, operation: row.operation, request_id: row.request_id, resource: r });
  if (verdict?.provider_terminal !== true || !['applied', 'not_applied'].includes(verdict.outcome) ||
    typeof verdict.evidence_id !== 'string' || !verdict.evidence_id.length || verdict.evidence_id.length > 200) refuse('ownership_finality_not_established');
  const hash = await sha256hex(canonical(verdict)); a.at = Date.now();
  const changed = await sql(env, `UPDATE ownership_operations SET state=?,outcome_hash=?,settled_at=?,updated_at=?
    WHERE id=? AND namespace=? AND state IN ('dispatched','uncertain') AND identity_id=? AND grant_id=? AND worker_id=? AND epoch=?
      AND EXISTS (SELECT 1 FROM ownership_resources r WHERE ${currentSql}) AND ${authSql}`,
  verdict.outcome, hash, a.at, a.at, row.id, a.namespace, a.identity, a.grant, a.worker, a.epoch, ...currentValues(a, r), ...authValues(a)).run();
  if (changed.meta.changes !== 1) refuse('ownership_reconciliation_refused');
  return { operation_id: row.id, state: verdict.outcome, epoch: a.epoch };
}

/** Execute once. classify must map the real Capy response to a definitive outcome or uncertainty. */
export async function runOwnedMutation(env, grant, proof, canonicalResource, descriptor, execute, classify) {
  if (typeof execute !== 'function' || typeof classify !== 'function') refuse('ownership_configuration_invalid');
  const reservation = await reserveOwnedMutation(env, grant, proof, canonicalResource, descriptor);
  if (reservation.duplicate) return { duplicate: true, ownership: reservation };
  const dispatched = await dispatchOwnedMutation(env, grant, proof, reservation);
  settings(env);
  if (!(dispatched.valid_until > Date.now())) {
    try { await settleOwnedMutation(env, reservation, { outcome: 'not_applied', receipt: 'authority_expired_before_request' }); } catch { /* retain the durable hold */ }
    refuse('ownership_authority_expired', reservation.operation_id);
  }
  let value, verdict;
  try { value = await execute(); verdict = classify(value); }
  catch {
    try { await settleOwnedMutation(env, reservation, { outcome: 'uncertain', receipt: 'executor_failed' }); } catch { /* the durable dispatch stays blocking */ }
    refuse('ownership_operation_uncertain', reservation.operation_id);
  }
  let receipt;
  try { receipt = await settleOwnedMutation(env, reservation, verdict); }
  catch { refuse('ownership_settlement_pending', reservation.operation_id); }
  return { duplicate: false, ownership: receipt, value };
}

const field = { type: 'string', minLength: 1, maxLength: 200 };
const workerFields = { worker_id: { type: 'string', pattern: '^wrk_[A-Za-z0-9_-]{24}$' },
  worker_token: { type: 'string', pattern: '^[A-Za-z0-9_-]{43}$' } };
const resourceFields = { resource_kind: { type: 'string', enum: ['thread', 'issue'] }, resource_id: field };
const epochField = { epoch: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER } };
export const ownershipProofSchema = { type: 'object', properties: { ...workerFields, ...epochField,
  request_id: { type: 'string', minLength: 1, maxLength: 128 } }, required: ['worker_id', 'worker_token', 'epoch', 'request_id'], additionalProperties: false };
const proofOf = args => Object.fromEntries(['worker_id', 'worker_token', 'epoch'].filter(k => Object.hasOwn(args, k)).map(k => [k, args[k]]));
const output = data => ({ content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data });

/** Manual ownership tools. A target accepts with its own verified identity, capability and access. */
export function ownershipTools(env, resolveResource) {
  if (env.OWNERSHIP_ENABLED !== 'true') return [];
  settings(env);
  if (typeof resolveResource !== 'function') refuse('ownership_configuration_invalid');
  const resolved = (e, grant, args) => resolveResource(e, grant, { kind: args.resource_kind, id: args.resource_id });
  const tool = (name, description, properties, readOnly, run) => ({ name, description,
    inputSchema: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false },
    annotations: { readOnlyHint: readOnly, destructiveHint: !readOnly, openWorldHint: true },
    run: async (e, args, grant) => {
      try { return output(await run(e, args, grant)); }
      catch (error) { const data = { error: { code: error instanceof OwnershipError ? error.reason : 'ownership_unavailable',
        ...(error instanceof OwnershipError && error.operation_id ? { operation_id: error.operation_id } : {}) } };
        return { ...output(data), isError: true }; }
    } });
  return [
    tool('bridge_owner_status', 'Report the persistent owner and any blocked operation. Visibility does not authorize writes or takeover.', resourceFields, true,
      async (e, a, g) => ownershipStatus(e, g, await resolved(e, g, a))),
    tool('bridge_owner_claim', 'Explicitly claim a never-owned work item for this verified worker. Sleeping or expired owners keep their ownership.', { ...resourceFields, ...workerFields }, false,
      async (e, a, g) => claimOwnership(e, g, proofOf(a), await resolved(e, g, a))),
    tool('bridge_owner_offer_handoff', 'Offer an explicit handoff to an exact identity and worker. Outstanding writes block handoff; the recipient must accept with its own project access.',
      { ...resourceFields, ...workerFields, ...epochField, target_identity_id: field, target_worker_id: workerFields.worker_id,
        request_id: { type: 'string', minLength: 1, maxLength: 128 } }, false,
      async (e, a, g) => offerOwnershipHandoff(e, g, proofOf(a), await resolved(e, g, a),
        { request_id: a.request_id, target_identity_id: a.target_identity_id, target_worker_id: a.target_worker_id })),
    tool('bridge_owner_accept_handoff', 'Accept an offered handoff as its exact recipient after rechecking project access. This is never automatic.', { ...workerFields, handoff_id: field }, false,
      (e, a, g) => acceptOwnershipHandoff(e, g, proofOf(a), a.handoff_id, resolveResource)),
    tool('bridge_owner_cancel_handoff', 'Cancel this owner’s outstanding handoff offer so it can continue working.', { ...resourceFields, ...workerFields, ...epochField, handoff_id: field }, false,
      async (e, a, g) => cancelOwnershipHandoff(e, g, proofOf(a), await resolved(e, g, a), a.handoff_id)),
    tool('bridge_owner_cancel_admission', 'Cancel only an operation whose external request has never been dispatched. In-flight or uncertain writes remain blocked.',
      { ...resourceFields, ...workerFields, ...epochField, operation_id: field }, false,
      async (e, a, g) => cancelAdmittedMutation(e, g, proofOf(a), await resolved(e, g, a), a.operation_id)),
  ];
}

// Internal helpers for the guarded-creation module, not MCP capabilities or user-selected identities.
export { actor as ownershipAuthority, authenticate as authenticateOwnershipAuthority,
  authSql as ownershipAuthorizationSql, authValues as ownershipAuthorizationValues };
