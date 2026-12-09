// Owner-only recovery for an expired/revoked work owner. This is a protected browser route,
// never an MCP tool. A reviewed, short-lived preview binds the exact source and destination.
// It cannot cancel an in-flight/uncertain write or take work from a live owner.
import { isOwner } from './approve.mjs';
import { page } from './oauth.mjs';
import { boundedText, canonical, open, seal, sha256hex } from './crypto.mjs';
import { identityEnabled, identityId, resolveIdentityEnvironment } from './identities.mjs';
import { resolveWorkResource } from './capy-access.mjs';

const PATH = '/owner-recovery', PREVIEW_MS = 5 * 60_000, MAX_BODY = 8192, MAX_PREVIEW = 6144;
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,190}$/, WORKER = /^wrk_[A-Za-z0-9_-]{24}$/;
const NAMESPACE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;
const NOW = "(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))";
const FIELDS = ['resource_kind', 'resource_id', 'expected_epoch', 'target_worker_id'];
const pending = `EXISTS (SELECT 1 FROM ownership_operations o WHERE o.namespace=r.namespace
  AND o.resource_kind=r.resource_kind AND o.resource_id=r.resource_id AND o.state IN ('admitted','dispatched','uncertain'))`;
const sourceLive = `EXISTS (SELECT 1 FROM crew_workers w WHERE w.id=r.owner_worker_id AND w.grant_id=r.owner_grant_id
  AND w.revoked_at IS NULL AND w.expires_at>MAX(?,${NOW}))
  AND EXISTS (SELECT 1 FROM oauth_tokens t JOIN oauth_grant_identities gi ON gi.grant_id=t.grant_id
    WHERE t.grant_id=r.owner_grant_id AND gi.identity_id=r.owner_identity_id
      AND t.kind IN ('access','refresh') AND t.expires_at>MAX(?,${NOW}))`;
const targetLive = `EXISTS (SELECT 1 FROM crew_workers w JOIN oauth_grant_identities gi ON gi.grant_id=w.grant_id
  WHERE w.id=? AND w.grant_id=? AND gi.identity_id=? AND w.revoked_at IS NULL AND w.expires_at>MAX(?,${NOW})
    AND EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.grant_id=w.grant_id
      AND t.kind IN ('access','refresh') AND t.expires_at>MAX(?,${NOW})))`;
const targetValues = (target, now) => [target.worker_id, target.grant_id, target.identity_id, now, now];
const rowKey = r => [r.namespace, r.resource_kind, r.resource_id];
const sourceTuple = r => ({ identity_id: r.owner_identity_id, grant_id: r.owner_grant_id,
  worker_id: r.owner_worker_id, epoch: r.epoch });
const same = (a, b) => canonical(a) === canonical(b);
const escape = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const statement = (env, query, ...values) => env.DB.prepare(query).bind(...values);

class Refused extends Error {
  constructor(title, detail, status = 409) { super(title); this.title = title; this.detail = detail; this.status = status; }
}
const refuse = (title, detail, status) => { throw new Refused(title, detail, status); };
const unavailable = () => refuse('Recovery unavailable', 'The selected work or destination is unavailable. Refresh the owner view before trying again.');
function response(title, lines, status = 200) {
  const result = page(title, lines, null, status);
  result.headers.set('Referrer-Policy', 'same-origin');
  return result;
}
function configuration(env) {
  if (env.OWNERSHIP_ENABLED !== 'true') refuse('Not available', 'Owner recovery is not enabled on this bridge.', 404);
  if (typeof env.OWNERSHIP_NAMESPACE !== 'string' || !NAMESPACE.test(env.OWNERSHIP_NAMESPACE))
    refuse('Recovery unavailable', 'The bridge owner needs to check the ownership configuration.', 503);
  return env.OWNERSHIP_NAMESPACE;
}
function input(fields, post = false) {
  const allowed = [...FIELDS, ...(post ? ['preview', 'confirm'] : [])];
  if ([...fields.keys()].some(key => !allowed.includes(key)) || allowed.some(key => fields.getAll(key).length > 1))
    refuse('Check the recovery request', 'Use one value for each field in the recovery form.', 400);
  const kind = fields.get('resource_kind'), id = fields.get('resource_id'), worker = fields.get('target_worker_id');
  const epochText = fields.get('expected_epoch') ?? '', epoch = Number(epochText);
  if (!['thread', 'issue'].includes(kind) || !ID.test(id ?? '') || !WORKER.test(worker ?? '') ||
      !/^[1-9][0-9]{0,15}$/.test(epochText) || !Number.isSafeInteger(epoch) || epoch >= Number.MAX_SAFE_INTEGER)
    refuse('Check the recovery request', 'Choose a thread or issue, its current ownership epoch, and an enrolled destination worker.', 400);
  if (post && (fields.get('confirm') !== 'yes' || typeof fields.get('preview') !== 'string' || fields.get('preview').length > MAX_PREVIEW ||
      !/^v1\.[A-Za-z0-9+/]+={0,2}\.[A-Za-z0-9+/]+={0,2}$/.test(fields.get('preview'))))
    refuse('Preview required', 'Review the source and destination, then use the confirmation button on that preview.', 400);
  return { resource_kind: kind, resource_id: id, expected_epoch: epoch, target_worker_id: worker };
}
const form = () => '<form method="get" action="' + PATH + '">' +
  '<label>Work type <select name="resource_kind"><option value="thread">Thread</option><option value="issue">Issue</option></select></label> ' +
  '<label>Thread ID or issue ID/code <input name="resource_id" maxlength="191" required></label> ' +
  '<label>Current ownership epoch <input name="expected_epoch" inputmode="numeric" pattern="[1-9][0-9]*" required></label> ' +
  '<label>Destination worker ID <input name="target_worker_id" maxlength="28" required></label> ' +
  '<button>Preview recovery</button></form>';
const audience = (request, namespace) => 'owner-recovery-preview:v1:' + new URL(request.url).origin + ':' + namespace;
const ownerBinding = env => sha256hex(canonical([env.ACCESS_TEAM_DOMAIN, env.ACCESS_AUD, String(env.OWNER_EMAIL ?? '').toLowerCase()]));

// Reads use the destination's verified credential and current project access. Neither a caller's
// identity label nor an old owner's broader access can authorize the destination.
async function inspect(env, requested) {
  const namespace = configuration(env), now = Date.now();
  const worker = await statement(env, 'SELECT id,grant_id,name,expires_at,revoked_at FROM crew_workers WHERE id=?', requested.target_worker_id).first();
  if (!worker || worker.revoked_at !== null || worker.expires_at <= now) unavailable();
  const targetEnv = await resolveIdentityEnvironment(env, worker.grant_id);
  if (!targetEnv || !identityEnabled(targetEnv)) unavailable();
  const resource = await resolveWorkResource(targetEnv, { kind: requested.resource_kind, id: requested.resource_id });
  const at = Date.now();
  const row = await statement(env, `SELECT r.*,(${sourceLive}) AS source_live,(${pending}) AS blocked,
      (SELECT w.name FROM crew_workers w WHERE w.id=r.owner_worker_id AND w.grant_id=r.owner_grant_id) AS source_name
    FROM ownership_resources r WHERE r.namespace=? AND r.resource_kind=? AND r.resource_id=?`,
  at, at, namespace, resource.kind, resource.id).first();
  if (!row || row.project_id !== resource.project_id) unavailable();
  if (row.epoch !== requested.expected_epoch) refuse('Ownership changed', 'The ownership epoch no longer matches. Read the current owner and start a fresh preview.');
  if (row.blocked) refuse('A write is still unresolved', 'Recovery cannot cancel an admitted, in-flight, or uncertain write. Finish or authoritatively reconcile that operation first.');
  if (row.source_live) refuse('The current owner is still live', 'Use the ordinary offer-and-accept handoff while the current worker and connection are live.');
  const target = { identity_id: identityId(targetEnv), grant_id: worker.grant_id, worker_id: worker.id };
  const deadline = await statement(env, `SELECT MIN(w.expires_at,(SELECT MAX(t.expires_at) FROM oauth_tokens t
      WHERE t.grant_id=w.grant_id AND t.kind IN ('access','refresh'))) AS valid_until
    FROM crew_workers w WHERE w.id=? AND ${targetLive}`, worker.id, ...targetValues(target, Date.now())).first();
  if (!deadline || deadline.valid_until <= Date.now() || !identityEnabled(targetEnv)) unavailable();
  return { row, target, targetEnv, targetName: worker.name, resource, validUntil: deadline.valid_until };
}

async function preview(request, env, requested) {
  const inspected = await inspect(env, requested), { row, target, targetEnv, targetName, resource, validUntil } = inspected;
  const now = Date.now(), payload = { version: 1, namespace: row.namespace, kind: resource.kind, resource_id: resource.id,
    resource_ref: resource.ref, project_id: resource.project_id, source: sourceTuple(row), target,
    owner: await ownerBinding(env), issued_at: now, expires_at: Math.min(now + PREVIEW_MS, validUntil) };
  const token = await seal(canonical(payload), env.SUBSCRIPTION_ENCRYPTION_KEY, audience(request, row.namespace));
  if (!identityEnabled(targetEnv) || payload.expires_at <= Date.now()) unavailable();
  const hidden = { resource_kind: resource.kind, resource_id: resource.ref, expected_epoch: row.epoch, target_worker_id: target.worker_id, preview: token };
  const fields = Object.entries(hidden).map(([name, value]) => '<input type="hidden" name="' + name + '" value="' + escape(value) + '">').join('');
  return response('Review this recovery', [
    'Work: <strong>' + escape(resource.ref) + '</strong> (' + escape(resource.kind) + '), project ' + escape(resource.project_id) + '.',
    'Current owner: <strong>' + escape(row.source_name ?? row.owner_worker_id) + '</strong> in ' + escape(row.owner_identity_id) +
      ', worker ' + escape(row.owner_worker_id) + ', epoch ' + row.epoch + '. Its worker or connection is expired or revoked.',
    'Destination: <strong>' + escape(targetName) + '</strong> in ' + escape(targetEnv.BRIDGE_PROFILE_NAME) +
      ', worker ' + escape(target.worker_id) + '. Its current project access has been checked.',
    'This changes the recorded owner to that exact worker and advances the epoch. It cancels old handoff offers only if the recovery succeeds. It does not move files, start a model, finish a task, or cancel a write.',
    'The preview expires within five minutes. Any ownership change or unresolved write requires a new review.',
    '<form method="post" action="' + PATH + '">' + fields + '<label><input type="checkbox" name="confirm" value="yes" required> ' +
      'Recover this work to the destination shown above.</label> <button>Recover ownership</button></form>',
  ]);
}

async function recover(request, env, fields, requested) {
  const namespace = configuration(env);
  let proof;
  try { proof = JSON.parse(await open(fields.get('preview'), env.SUBSCRIPTION_ENCRYPTION_KEY, audience(request, namespace))); }
  catch { refuse('Preview required', 'This preview is invalid. Open a fresh owner-authenticated preview.', 400); }
  const now = Date.now();
  if (proof?.version !== 1 || proof.namespace !== namespace || proof.owner !== await ownerBinding(env) ||
      !Number.isSafeInteger(proof.issued_at) || !Number.isSafeInteger(proof.expires_at) || proof.issued_at > now ||
      proof.expires_at <= now || proof.expires_at > proof.issued_at + PREVIEW_MS)
    refuse('Preview expired', 'Open a fresh preview before recovering this work.');
  if (requested.resource_kind !== proof.kind || requested.resource_id !== proof.resource_ref ||
      requested.expected_epoch !== proof.source?.epoch || requested.target_worker_id !== proof.target?.worker_id)
    refuse('Preview changed', 'The submitted work or destination differs from the reviewed preview. Open a new preview.', 400);
  const inspected = await inspect(env, requested), { row, target, targetEnv, resource, validUntil } = inspected;
  if (resource.id !== proof.resource_id || resource.project_id !== proof.project_id || !same(sourceTuple(row), proof.source) || !same(target, proof.target))
    refuse('Ownership changed', 'The source or destination no longer matches the preview. Open a fresh preview.');
  if (!await isOwner(request, env)) refuse('Not available', 'This page is only for the bridge owner signed in through Cloudflare Access.', 403);
  const at = Date.now();
  if (!identityEnabled(targetEnv) || validUntil <= at || proof.expires_at <= at) unavailable();
  const [changed] = await env.DB.batch([
    statement(env, `UPDATE ownership_resources AS r SET owner_identity_id=?,owner_grant_id=?,owner_worker_id=?,epoch=epoch+1,resource_ref=?,updated_at=?
      WHERE r.namespace=? AND r.resource_kind=? AND r.resource_id=? AND r.project_id=? AND r.epoch=?
        AND r.owner_identity_id=? AND r.owner_grant_id=? AND r.owner_worker_id=?
        AND NOT (${sourceLive}) AND NOT ${pending} AND ${targetLive} AND ?>MAX(?,${NOW})`,
    target.identity_id, target.grant_id, target.worker_id, resource.ref, at, ...rowKey(row), resource.project_id, proof.source.epoch,
    proof.source.identity_id, proof.source.grant_id, proof.source.worker_id, at, at, ...targetValues(target, at), proof.expires_at, at),
    statement(env, `UPDATE ownership_handoffs SET state='cancelled',updated_at=?
      WHERE namespace=? AND resource_kind=? AND resource_id=? AND state='offered' AND changes()=1`, at, ...rowKey(row)),
    // A late authority/preview expiry must roll back both the owner change and cancelled offers.
    // The exact new tuple+epoch prevents this guard from touching another ownership transition.
    statement(env, `UPDATE ownership_resources SET owner_identity_id=NULL
      WHERE namespace=? AND resource_kind=? AND resource_id=? AND epoch=?
        AND owner_identity_id=? AND owner_grant_id=? AND owner_worker_id=?
        AND (NOT ${targetLive} OR ?<=MAX(?,${NOW}))`,
    ...rowKey(row), proof.source.epoch + 1, target.identity_id, target.grant_id, target.worker_id,
    ...targetValues(target, at), proof.expires_at, at),
  ]);
  if (changed.meta.changes !== 1) refuse('Recovery was not applied', 'Ownership or authority changed, or a write became unresolved. Read the current owner and review again.');
  return response('Ownership recovered', ['<strong>' + escape(resource.ref) + '</strong> now belongs to worker <strong>' +
    escape(target.worker_id) + '</strong> in ' + escape(targetEnv.BRIDGE_PROFILE_NAME) + ', epoch ' + (proof.source.epoch + 1) + '.',
    'The destination still needs its normal connection and event subscription to receive updates. No model or Capy write was started by this recovery.']);
}

export async function ownerRecovery(request, env) {
  if (!await isOwner(request, env)) return response('Not available', ['This page is only for the bridge owner signed in through Cloudflare Access.'], 403);
  try {
    configuration(env);
    if (request.method === 'GET') {
      const fields = new URL(request.url).searchParams;
      return fields.size ? await preview(request, env, input(fields)) : response('Recover a paused owner', [
        'Use this only when the recorded worker or its connection is expired or revoked. A live owner should use the ordinary handoff.',
        'Read the current ownership epoch and enroll the intended destination worker first. The next page shows the exact change before you approve it.', form()]);
    }
    if (request.method !== 'POST') return response('Method not allowed', ['Use the owner recovery form.'], 405);
    if (request.headers.get('Origin') !== new URL(request.url).origin) return response('Not available', ['Submit this bridge’s own recovery form.'], 403);
    const body = await boundedText(request, MAX_BODY);
    if (body === null) return response('Recovery request too large', ['Open a fresh recovery preview.'], 413);
    const fields = new URLSearchParams(body);
    return await recover(request, env, fields, input(fields, true));
  } catch (error) {
    if (error instanceof Refused) return response(error.title, [escape(error.detail)], error.status);
    return response('Recovery was not applied', ['The bridge could not verify or commit this recovery. Read the current owner before trying again.'], 409);
  }
}
