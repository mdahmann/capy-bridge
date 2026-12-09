// Guard the unknown-ID interval of a create request. All profiles share this D1 table.
// A pending/uncertain creation blocks NEW claims in its project; existing owned work can continue.
// No retries, TTL release, inferred completion or caller-asserted reconciliation is provided.
import { canonical, randomToken, sha256hex } from './crypto.mjs';
import { identityEnabled, projectAllowed } from './identities.mjs';
import { OwnershipError, OWNERSHIP_LIMITS, ownershipAuthority, authenticateOwnershipAuthority,
  ownershipAuthorizationSql as AUTH, ownershipAuthorizationValues as authValues, ownershipRecord } from './ownership.mjs';

const MAX_CREATIONS = 8192, MAX_PER_WORKER = 256;
const NOW = "(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))";
const OPEN = "('admitted','dispatched','uncertain')";
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,190}$/;
const sql = (env, query, ...values) => env.DB.prepare(query).bind(...values);
const refuse = reason => { throw new OwnershipError(reason); };
const object = value => value && typeof value === 'object' && !Array.isArray(value) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));
const validId = value => typeof value === 'string' && ID.test(value);
const output = data => ({ content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data });
const failure = (code, extra = {}) => ({ ...output({ error: { code, ...extra } }), isError: true });
const privateSelector = e => ({ where: 'c.id=? AND c.namespace=? AND c.token_hash=?', values: [e.row.id, e.row.namespace, e.tokenHash] });

const receipt = (row, duplicate = false) => ({ creation_id: row.id, state: row.state, duplicate,
  project_id: row.project_id, project_claims_held: ['admitted', 'dispatched', 'uncertain'].includes(row.state),
  automatic_retry: false, ...(row.resource_id ? { resource: { kind: row.resource_kind, id: row.resource_id,
    ref: row.resource_ref, project_id: row.project_id } } : {}) });
const ownerView = row => row ? { identity_id: row.owner_identity_id, worker_id: row.owner_worker_id, epoch: row.epoch } : null;

async function appendReceipt(env, result, row, duplicate = false) {
  const meta = { bridge_creation: receipt(row, duplicate) };
  if (row.state === 'applied') meta.bridge_ownership = ownerView(await ownershipRecord(env, { kind: row.resource_kind, id: row.resource_id }));
  return { ...result, content: [...(Array.isArray(result.content) ? result.content : []), { type: 'text', text: JSON.stringify(meta) }],
    structuredContent: { ...(object(result.structuredContent) ? result.structuredContent : {}), ...meta } };
}

async function duplicateResult(env, row) {
  if (row.state === 'applied') return appendReceipt(env, output({ id: row.resource_id, projectId: row.project_id,
    ...(row.resource_kind === 'issue' ? { code: row.resource_ref } : {}), previously_created: true }), row, true);
  const uncertain = ['dispatched', 'uncertain'].includes(row.state);
  return appendReceipt(env, failure(row.state === 'not_applied' ? 'ownership_creation_not_applied' : 'ownership_creation_pending',
    { ...(uncertain ? { writeMayHaveSucceeded: true } : {}) }), row, true);
}

async function reserve(env, grant, proof, descriptor) {
  const a = await ownershipAuthority(env, grant, proof);
  if (!object(descriptor) || Object.keys(descriptor).some(k => !['operation', 'args', 'project_id'].includes(k)) ||
    !['threads.create', 'issues.create'].includes(descriptor.operation) || !object(descriptor.args) ||
    !validId(descriptor.project_id) || !Object.hasOwn(descriptor.args, 'projectId') || descriptor.args.projectId !== descriptor.project_id ||
    Object.hasOwn(descriptor.args, 'bridge_owner') || Object.hasOwn(descriptor.args, '_ownership')) refuse('ownership_invalid_arguments');
  if (!projectAllowed(env, descriptor.project_id)) refuse('ownership_project_not_permitted');
  if (!Object.hasOwn(proof, 'request_id') || typeof proof.request_id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(proof.request_id)) refuse('ownership_invalid_arguments');
  const args = structuredClone(descriptor.args), kind = descriptor.operation === 'threads.create' ? 'thread' : 'issue';
  if (kind === 'thread' && (typeof args.requestId !== 'string' || !args.requestId.length || args.requestId.length > 191)) refuse('ownership_invalid_arguments');
  let body;
  try { body = canonical({ operation: descriptor.operation, project: descriptor.project_id, args }); } catch { refuse('ownership_invalid_arguments'); }
  if (typeof body !== 'string' || body.length > 131072) refuse('ownership_invalid_arguments');
  const requestHash = await sha256hex(body), tokenHash = await sha256hex(randomToken()), id = 'owncreate_' + randomToken(18);
  const providerId = kind === 'thread' ? 'bridge_' + await sha256hex(canonical({ namespace: a.namespace,
    identity: a.identity, grant: a.grant, worker: a.worker, request: proof.request_id, body: requestHash })) : null;
  if (providerId) args.requestId = providerId;
  a.at = Date.now();
  if (!identityEnabled(env) || !projectAllowed(env, descriptor.project_id)) refuse('ownership_identity_disabled');
  const inserted = await sql(env, `INSERT OR IGNORE INTO ownership_creations
    (id,namespace,project_id,identity_id,grant_id,worker_id,request_id,request_hash,operation,resource_kind,provider_request_id,token_hash,state,created_at,updated_at)
    SELECT ?,?,?,?,?,?,?,?,?,?,?,?,'admitted',?,? WHERE ${AUTH}
      AND NOT EXISTS (SELECT 1 FROM ownership_creations c WHERE c.namespace=? AND c.project_id=? AND c.state IN ${OPEN})
      AND (SELECT COUNT(*) FROM ownership_creations)<?
      AND (SELECT COUNT(*) FROM ownership_creations WHERE namespace=? AND identity_id=? AND grant_id=? AND worker_id=?)<?
      AND (SELECT COUNT(*) FROM ownership_resources WHERE namespace=?)<? AND (SELECT COUNT(*) FROM ownership_resources)<?`,
  id, a.namespace, descriptor.project_id, a.identity, a.grant, a.worker, proof.request_id, requestHash, descriptor.operation,
  kind, providerId, tokenHash, a.at, a.at, ...authValues(a), a.namespace, descriptor.project_id, MAX_CREATIONS,
  a.namespace, a.identity, a.grant, a.worker, MAX_PER_WORKER, a.namespace, OWNERSHIP_LIMITS.resources, OWNERSHIP_LIMITS.globalResources).run();
  const row = await sql(env, `SELECT * FROM ownership_creations WHERE namespace=? AND identity_id=? AND grant_id=? AND worker_id=? AND request_id=? AND ${AUTH}`,
  a.namespace, a.identity, a.grant, a.worker, proof.request_id, ...authValues({ ...a, at: Date.now() })).first();
  if (!row) refuse('ownership_creation_refused');
  if (row.request_hash !== requestHash) refuse('ownership_idempotency_conflict');
  return { a, row, args, tokenHash, duplicate: inserted.meta.changes !== 1 };
}

async function dispatch(env, e) {
  e.a.at = Date.now();
  const found = await sql(env, `UPDATE ownership_creations AS c SET state='dispatched',dispatched_at=?,updated_at=?
    WHERE c.id=? AND c.namespace=? AND c.token_hash=? AND c.state='admitted' AND ${AUTH}
    RETURNING MIN((SELECT w.expires_at FROM crew_workers w WHERE w.id=ownership_creations.worker_id),
      (SELECT MAX(t.expires_at) FROM oauth_tokens t WHERE t.grant_id=ownership_creations.grant_id)) AS valid_until`,
  e.a.at, e.a.at, e.row.id, e.row.namespace, e.tokenHash, ...authValues(e.a)).first();
  if (!found) refuse('ownership_creation_dispatch_refused');
  return found.valid_until;
}

async function readPrivate(env, e) {
  return sql(env, 'SELECT * FROM ownership_creations WHERE id=? AND namespace=? AND token_hash=?', e.row.id, e.row.namespace, e.tokenHash).first();
}

async function cancelUndispatched(env, e) {
  await sql(env, `UPDATE ownership_creations SET state='not_applied',failure_code='request_not_started',settled_at=?,updated_at=?
    WHERE id=? AND namespace=? AND token_hash=? AND state='admitted'`, Date.now(), Date.now(), e.row.id, e.row.namespace, e.tokenHash).run();
  return readPrivate(env, e);
}

async function finish(env, e, state, code, status = null) {
  await sql(env, `UPDATE ownership_creations SET state=?,failure_code=?,upstream_status=?,settled_at=?,updated_at=?
    WHERE id=? AND namespace=? AND token_hash=? AND state IN ('dispatched','uncertain')`,
  state, code, status, state === 'not_applied' ? Date.now() : null, Date.now(), e.row.id, e.row.namespace, e.tokenHash).run();
  return readPrivate(env, e);
}

const BEFORE_FETCH = new Set(['tool_not_enabled', 'bridge_has_no_capy_key', 'field_not_permitted', 'invalid_arguments',
  'invalid_resource_id', 'assistant_identity_conflict', 'project_not_permitted', 'operation_not_project_scoped']);
function definitiveRefusal(result) {
  if (result?.isError !== true) return null;
  const error = result.structuredContent?.error;
  if (!object(error) || error.writeMayHaveSucceeded === true) return null;
  if (BEFORE_FETCH.has(error.code)) return { code: error.code, status: null };
  if (error.code === 'upstream_http_error' && [400, 401, 402, 403, 404, 405, 409, 422, 429].includes(error.status)) return { code: error.code, status: error.status };
  return null;
}

function canonicalCreated(row, value) {
  if (!object(value) || !validId(value.id) || value.project_id !== row.project_id || value.kind !== row.resource_kind ||
    !validId(value.ref ?? value.id)) refuse('ownership_created_resource_unverified');
  return { kind: value.kind, id: value.id, project_id: value.project_id, ref: value.ref ?? value.id };
}

async function createdResource(env, grant, e, result, verifyCreated) {
  const data = result?.structuredContent;
  if (result?.isError === true || !object(data) || !validId(data.id)) refuse('ownership_created_resource_unverified');
  const candidate = { kind: e.row.resource_kind, id: data.id, project_id: data.projectId,
    ref: e.row.resource_kind === 'issue' ? data.code : data.id };
  if (candidate.project_id !== e.row.project_id || !validId(candidate.ref)) {
    if (typeof verifyCreated !== 'function') refuse('ownership_created_resource_unverified');
    const verified = await verifyCreated(env, grant, { kind: e.row.resource_kind, id: validId(candidate.ref) ? candidate.ref : candidate.id });
    if (verified?.id !== data.id) refuse('ownership_created_resource_unverified');
    return canonicalCreated(e.row, verified);
  }
  return canonicalCreated(e.row, candidate);
}

async function bindCreated(env, row, created, authorization, evidenceHash = null) {
  const r = canonicalCreated(row, created), at = Date.now();
  await env.DB.batch([
    sql(env, `INSERT OR IGNORE INTO ownership_resources
      (namespace,resource_kind,resource_id,resource_ref,project_id,owner_identity_id,owner_grant_id,owner_worker_id,epoch,created_at,updated_at)
      SELECT c.namespace,c.resource_kind,?,?,c.project_id,c.identity_id,c.grant_id,c.worker_id,1,?,? FROM ownership_creations c
      WHERE ${authorization.where} AND c.state IN ('dispatched','uncertain')
        AND (SELECT COUNT(*) FROM ownership_resources WHERE namespace=c.namespace)<? AND (SELECT COUNT(*) FROM ownership_resources)<?`,
    r.id, r.ref, at, at, ...authorization.values, OWNERSHIP_LIMITS.resources, OWNERSHIP_LIMITS.globalResources),
    sql(env, `UPDATE ownership_creations AS c SET state='applied',resource_id=?,resource_ref=?,failure_code=NULL,upstream_status=NULL,
      evidence_hash=?,settled_at=?,updated_at=? WHERE ${authorization.where} AND c.state IN ('dispatched','uncertain') AND changes()=1`,
    r.id, r.ref, evidenceHash, at, at, ...authorization.values),
    // This guard deliberately uses the stable private intent, not live authority: authority
    // may expire between the INSERT and settlement. That must roll back the new owner too.
    sql(env, `UPDATE ownership_creations SET state=NULL WHERE id=? AND namespace=? AND token_hash=?
      AND state IN ('dispatched','uncertain')`, row.id, row.namespace, row.token_hash),
  ]);
  const stored = await sql(env, 'SELECT * FROM ownership_creations WHERE id=? AND namespace=?', row.id, row.namespace).first();
  if (stored?.state !== 'applied' || stored.resource_id !== r.id) refuse('ownership_creation_binding_pending');
  return stored;
}

/** execute(rewrittenArgs) performs exactly one ordinary Capy create and returns its MCP result.
 * verifyCreated is optional and may only perform authoritative reads with this identity.
 * Tokens, prompts and complete results are never persisted by the creation ledger.
 */
export async function runOwnedCreation(env, grant, proof, descriptor, execute, verifyCreated) {
  if (typeof execute !== 'function') refuse('ownership_configuration_invalid');
  const e = await reserve(env, grant, proof, descriptor);
  if (e.duplicate) return duplicateResult(env, e.row);
  let validUntil;
  try { validUntil = await dispatch(env, e); }
  catch {
    try {
      const row = await cancelUndispatched(env, e);
      if (row) return appendReceipt(env, failure('ownership_creation_not_started',
        row.state === 'not_applied' ? {} : { writeMayHaveSucceeded: true }), row);
    } catch { /* hold the persistent intent when the database cannot establish its state */ }
    return failure('ownership_creation_pending', { creation_id: e.row.id, writeMayHaveSucceeded: true });
  }
  if (!identityEnabled(env) || !projectAllowed(env, e.row.project_id) || !(validUntil > Date.now())) {
    try { return appendReceipt(env, failure('ownership_creation_not_started'), await finish(env, e, 'not_applied', 'authority_expired_before_request')); }
    catch { return failure('ownership_creation_pending', { creation_id: e.row.id }); }
  }
  let result;
  try { result = await execute(e.args); }
  catch {
    try { return appendReceipt(env, failure('ownership_creation_uncertain', { writeMayHaveSucceeded: true }), await finish(env, e, 'uncertain', 'executor_failed')); }
    catch { return failure('ownership_creation_pending', { creation_id: e.row.id, writeMayHaveSucceeded: true }); }
  }
  const refusal = definitiveRefusal(result);
  if (refusal) {
    try { return appendReceipt(env, result, await finish(env, e, 'not_applied', refusal.code, refusal.status)); }
    catch { return failure('ownership_creation_pending', { creation_id: e.row.id }); }
  }
  try {
    const created = await createdResource(env, grant, e, result, verifyCreated);
    const row = await bindCreated(env, e.row, created, privateSelector(e));
    return appendReceipt(env, result, row);
  } catch {
    try {
      const row = await finish(env, e, 'uncertain', 'creation_or_binding_unverified');
      // A committed binding can outlive a lost D1 response. Its persisted receipt is authoritative.
      if (row?.state === 'applied') return duplicateResult(env, row);
      return appendReceipt(env, failure('ownership_creation_uncertain', { writeMayHaveSucceeded: true }), row);
    } catch { return failure('ownership_creation_pending', { creation_id: e.row.id, writeMayHaveSucceeded: true }); }
  }
}

/** Trusted operator/provider adapter only. A caller's assertion or a missing lookup is insufficient.
 * Provider finality must cover the WHOLE admitted create; a timed-out request may still commit.
 */
export async function reconcileOwnedCreation(env, grant, proof, creationId, readTerminal) {
  const a = await ownershipAuthority(env, grant, proof);
  await authenticateOwnershipAuthority(env, a);
  if (typeof creationId !== 'string' || !validId(creationId) || typeof readTerminal !== 'function') refuse('ownership_invalid_arguments');
  const row = await sql(env, `SELECT * FROM ownership_creations WHERE id=? AND namespace=? AND identity_id=? AND grant_id=? AND worker_id=?
    AND state IN ('dispatched','uncertain')`, creationId, a.namespace, a.identity, a.grant, a.worker).first();
  if (!row || !projectAllowed(env, row.project_id)) refuse('ownership_creation_unavailable');
  const verdict = await readTerminal(env, { creation_id: row.id, operation: row.operation,
    project_id: row.project_id, provider_request_id: row.provider_request_id });
  if (verdict?.provider_terminal !== true || !['applied', 'not_applied'].includes(verdict.outcome) ||
    typeof verdict.evidence_id !== 'string' || !verdict.evidence_id.length || verdict.evidence_id.length > 200) refuse('ownership_finality_not_established');
  const evidence = await sha256hex(canonical(verdict)); a.at = Date.now();
  if (!identityEnabled(env) || !projectAllowed(env, row.project_id)) refuse('ownership_identity_disabled');
  const authorization = { where: `c.id=? AND c.namespace=? AND c.identity_id=? AND c.grant_id=? AND c.worker_id=? AND ${AUTH}`,
    values: [row.id, a.namespace, a.identity, a.grant, a.worker, ...authValues(a)] };
  if (verdict.outcome === 'applied') {
    const bound = await bindCreated(env, row, verdict.resource, authorization, evidence);
    return duplicateResult(env, bound);
  }
  const changed = await sql(env, `UPDATE ownership_creations AS c SET state='not_applied',evidence_hash=?,settled_at=?,updated_at=?
    WHERE ${authorization.where} AND c.state IN ('dispatched','uncertain')`, evidence, a.at, a.at, ...authorization.values).run();
  if (changed.meta.changes !== 1) refuse('ownership_reconciliation_refused');
  return output({ bridge_creation: receipt({ ...row, state: 'not_applied' }) });
}

export const creationProofSchema = { type: 'object', properties: {
  worker_id: { type: 'string', pattern: '^wrk_[A-Za-z0-9_-]{24}$' }, worker_token: { type: 'string', pattern: '^[A-Za-z0-9_-]{43}$' },
  request_id: { type: 'string', minLength: 1, maxLength: 128 },
}, required: ['worker_id', 'worker_token', 'request_id'], additionalProperties: false };
