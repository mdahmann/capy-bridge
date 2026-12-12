// The agent's ordinary Capy tools: a pass-through to Capy's REST API for a fixed list of operations.
//
// Most tool names, inputs and descriptions come from the pinned contract in contracts/contract.json.
// Only the allowed pinned operations and the current operations below are advertised or performed.
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/server/validators/cf-worker';
import contract from '../contracts/contract.json' with { type: 'json' };
import { projectOperationOffered, restrictedIdentity } from './capy-access.mjs';
import { boundedText, unb64 } from './crypto.mjs';

const ORIGIN = 'https://api.capy.ai', MAX_BYTES = 1_000_000, MAX_ERROR_BYTES = 65_536, TIMEOUT_MS = 30_000, UPLOAD_MS = 60_000;
// The largest file that can be sent inside one tool call. A larger file goes through capy_files_prepare_upload.
export const MAX_UPLOAD = 1_048_576;
const RESOURCE_ID = /^[A-Za-z0-9_-]{1,191}$/;
const ERROR_TAGS = new Set([...contract.error_tags, 'capy/CrewRefused']);
const CREW_REASONS = new Set(['not_found', 'cross_org', 'not_root', 'captain', 'archived', 'related', 'owner_outside',
  'widening', 'narrowing', 'cross_project', 'device_access', 'moved', 'not_in_crew']);
const DOCK_REASONS = new Set(['offline', 'unverified', 'paused', 'revoked', 'source_not_allowed', 'project_not_allowed',
  'consent_required', 'cloud_not_allowed', 'dock_full']);
const ASSISTANT = /^\s*\[([^\]\r\n]*[^\]\s])\s*·\s*assistant\]\s*/;
// Text the agent sends as itself is labelled with its name.
const MESSAGE_FIELD = { 'messages.send': 'text', 'threads.create': 'message' };
// A message may wait for the thread's current work or land at its next step. Capy's own default, interrupting
// the running step, is not offered.
const DELIVERY = ['queue', 'steer'];
// Fields excluded from the ordinary tools. Only dock and device can be enabled by the
// operator, with the narrower schemas below. These checks also apply before dispatch.
const GATED = {
  'threads.create': ['environmentVariables', 'authorId', 'visibility', 'personal', 'device', 'dock', 'machineSize', 'model', 'pullRequestAuthor'],
  'issues.create': ['visibility', 'createdAt', 'updatedAt'],
  'issues.update': ['visibility'],
  'messages.send': ['model', 'editOf', 'switchTo', 'pullRequestAuthor'],
  'folders.pin': ['userId'],
  'folders.unpin': ['userId'],
};

// Work content the agent may read, the everyday writes, preparing a file upload, and what keeps work in order:
// thread housekeeping, folders and pins, labels, undoing a relation or a link, and stopping or releasing a
// message. Not here on purpose: environment variables, standing automation control, usage and billing, review configuration,
// board states and the issue prefix, taking a thread over, creating a captain and starting a review. The three
// progress streams are long-lived responses and are not built.
export const OPERATIONS = new Set([
  'attachments.download', 'attachments.list', 'captains.crew', 'captains.digest', 'captains.get', 'captains.list', 'docks.list', 'folders.list', 'folders.threads',
  'issues.comments', 'issues.fileDownload', 'issues.get', 'issues.labels', 'issues.list', 'issues.prefix', 'issues.relations', 'issues.states', 'issues.timeline',
  'messages.list', 'messages.versions', 'projects.get', 'projects.list', 'reviews.round', 'subagents.get', 'subagents.list', 'subagents.messages',
  'tasks.get', 'tasks.list', 'tasks.messages', 'threads.get', 'threads.list', 'users.list',
  'issues.create', 'issues.update', 'issues.comment', 'issues.relate', 'issues.link', 'messages.send', 'threads.create', 'files.upload',
  'threads.rename', 'threads.archive', 'threads.unarchive', 'threads.regenerateTitle', 'threads.read', 'threads.unread', 'threads.subscribe', 'threads.unsubscribe',
  'threads.join', 'threads.leave', 'folders.file', 'folders.unfile', 'folders.pin', 'folders.unpin', 'issues.unrelate', 'issues.unlink',
  'issues.createLabel', 'issues.updateLabel', 'issues.deleteLabel', 'messages.interrupt', 'messages.cancel', 'messages.sendNow',
]);

const ID_INPUT = { type: 'string', pattern: RESOURCE_ID.source };
const isId = value => typeof value === 'string' && RESOURCE_ID.test(value);
const targetsEnabled = env => env.CAPY_EXECUTION_TARGETS_ENABLED === 'true' && !restrictedIdentity(env);
const DOCK_INPUT = { ...ID_INPUT, description: 'An approved dock or pool ID from capy_docks_list. Omit to leave placement unchanged.' };
// Keep the two workspace shapes from the reviewed contract. A paired device is distinct
// from an organization dock. No bridge tool enumerates paths or pairs a new device.
const DEVICE_INPUT = structuredClone(contract.schemas.DeviceTarget);
DEVICE_INPUT.description = 'A paired device and workspace the user approved. Use either device or dock, never both.';
DEVICE_INPUT.properties.deviceId = ID_INPUT;
for (const branch of DEVICE_INPUT.properties.workspace.anyOf) {
  const fields = branch.properties, text = { type: 'string', pattern: '\\S', not: { pattern: '[\\u0000-\\u001f\\u007f]' }, maxLength: 4096 };
  fields.root = text;
  for (const key of ['roots', 'base']) if (fields[key]) fields[key].additionalProperties = text;
  if (fields.repos) fields.repos.items = text;
}
const validDevice = new CfWorkerJsonSchemaValidator().getValidator(DEVICE_INPUT);
const pathId = name => ({ name, in: 'path', required: true, schema: ID_INPUT });
const AUTOMATION = pathId('automationId'), CAPTAIN = pathId('captainId');
const REPO = { type: 'string', maxLength: 140, pattern: '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$' };
const PR_NUMBER = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
// Explicit updates to pinned reads, including the restricted output of the dock catalog.
// These retain the pinned operation IDs, paths, and permissions. Omitting limit keeps the
// existing no-query request and Capy's default page size; an explicit limit is bounded to 50.
const PAGE_LIMIT = { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 50 } };
const READ_UPDATES = {
  'docks.list': {
    description: 'List organization docks and pools, their IDs, availability and allowed sources. Paired devices are separate',
    parameters: [], selectResult: dockCatalog,
  },
  'captains.list': {
    description: 'List visible Captains; pass a returned cursor unchanged to read the next page. Optional limit is 1–50; omitting it keeps Capy’s default',
    parameters: [PAGE_LIMIT, { name: 'cursor', in: 'query', required: false,
      schema: { type: 'string', minLength: 1, maxLength: 2048, pattern: '^\\d{1,15}:[^\\r\\n]+$' } }],
  },
  'issues.labels': {
    description: 'List issue labels with optional search and pagination. Pass a returned cursor unchanged. Optional limit is 1–50; omitting it keeps Capy’s default',
    parameters: [{ name: 'search', in: 'query', required: false, schema: { type: 'string', maxLength: 64 } }, PAGE_LIMIT,
      { name: 'cursor', in: 'query', required: false, schema: { type: 'string', minLength: 1, maxLength: 2048 } }],
  },
};
const currentPinnedRead = op => READ_UPDATES[op.operation_id] ? { ...op, ...READ_UPDATES[op.operation_id] } : op;
function validReadPage(op, args) {
  for (const parameter of READ_UPDATES[op.operation_id]?.parameters ?? []) {
    if (!Object.hasOwn(args, parameter.name)) continue;
    const value = args[parameter.name], s = parameter.schema;
    if (s.type === 'integer' && (!Number.isInteger(value) || value < s.minimum || value > s.maximum)) return false;
    if (s.type === 'string' && (typeof value !== 'string' || value.length < (s.minLength ?? 0) || value.length > s.maxLength || (s.pattern && !new RegExp(s.pattern).test(value)))) return false;
  }
  return true;
}
const EDIT_AUTOMATION = ['name', 'description'];
const automationSummary = ({ id, projectId, name, description, enabled, deleted }) => ({ id, projectId, name, description, enabled, deleted });
function automationRead(data, { automationId }, env) {
  const summary = automationSummary(data);
  if (!targetsEnabled(env) || data.dock === undefined) return summary;
  return data.id === automationId && isId(data.dock) ? { ...summary, dock: data.dock } : null;
}
function automationEditReceipt(data, { automationId, dock }) {
  if (dock !== undefined && data.dock !== dock) return null;
  const summary = automationSummary(data), { id, projectId, name, description, enabled, deleted } = summary;
  if (dock !== undefined) summary.dock = dock;
  return typeof id === 'string' && id === automationId && typeof projectId === 'string' && projectId.length > 0 && typeof name === 'string'
    && (typeof description === 'string' || description === null) && typeof enabled === 'boolean' && typeof deleted === 'boolean' ? summary : null;
}
// Capy's answers about models and runs are cut down to fixed fields: no billing connection, routing, run thread
// or failure text. An answer that is not in the expected shape is not passed on.
const STATUS = /^[a-z_]{1,32}$/, time = value => typeof value === 'string' ? value : null;
function dockCatalog({ docks, pools }) {
  if (!Array.isArray(docks) || !docks.every(d => isId(d?.id) && typeof d.name === 'string'
    && (d.poolId === undefined || isId(d.poolId)) && ['added', 'connected', 'verified', 'revoked'].includes(d.state)
    && ['online', 'available', 'paused', 'verified', 'default'].every(key => typeof d[key] === 'boolean')
    && Array.isArray(d.sources) && d.sources.every(s => typeof s === 'string' && STATUS.test(s)))) return null;
  if (pools !== undefined && (!Array.isArray(pools) || !pools.every(p => isId(p?.id) && typeof p.name === 'string'
    && Array.isArray(p.dockIds) && p.dockIds.every(isId) && Number.isSafeInteger(p.onlineCount)
    && p.onlineCount >= 0 && typeof p.default === 'boolean'))) return null;
  const result = { docks: docks.map(({ id, name, poolId, state, online, available, paused, verified, sources, default: primary }) =>
    ({ id, name, ...(poolId ? { poolId } : {}), state, online, available, paused, verified, sources, default: primary })) };
  if (pools) result.pools = pools.map(({ id, name, dockIds, onlineCount, default: primary }) => ({ id, name, dockIds, onlineCount, default: primary }));
  return result;
}
function modelCatalog(data) {
  if (!Array.isArray(data.items) || !data.items.every(model => typeof model?.id === 'string' && typeof model.name === 'string')) return null;
  return { items: data.items.map(({ id, name }) => ({ id, name })), default: typeof data.default?.modelId === 'string' ? { modelId: data.default.modelId } : null };
}
const isRun = (run, automationId) => typeof run?.id === 'string' && run.automationId === automationId && typeof run.status === 'string' && STATUS.test(run.status);
const runSummary = ({ id, automationId, status, startedAt, completedAt, createdAt }) =>
  ({ id, automationId, status, startedAt: time(startedAt), completedAt: time(completedAt), createdAt: time(createdAt) });
const runsPage = (data, { automationId }) => Array.isArray(data.items) && data.items.every(run => isRun(run, automationId)) ? { items: data.items.map(runSummary) } : null;
const cancelReceipt = (data, { automationId, runId }) => isRun(data, automationId) && data.id === runId ? runSummary(data) : null;
const CURRENT_OPERATIONS = [
  { operation_id: 'models.list', name: 'capy_models_list', method: 'GET', path: '/api/v1/models', category: 'read',
    description: 'List the IDs and names of models available to this Capy connection, and the ID of its default model', parameters: [], selectResult: modelCatalog },
  { operation_id: 'reviews.pull', name: 'capy_review_pull', method: 'GET', path: '/api/v1/reviews/pulls', category: 'read',
    description: 'Read existing Capy review rounds and findings for a GitHub pull request, without starting a review',
    parameters: [
      { name: 'repo', in: 'query', required: true, schema: REPO },
      { name: 'prNumber', in: 'query', required: true, schema: PR_NUMBER },
    ] },
  { operation_id: 'automations.get', name: 'capy_automation_get', method: 'GET', path: '/api/v1/automations/{automationId}', category: 'read',
    description: 'Read an automation’s name, description and enabled or deleted state, plus its dock when available', parameters: [AUTOMATION], selectResult: automationRead },
  { operation_id: 'automations.listRuns', name: 'capy_automation_runs_list', method: 'GET', path: '/api/v1/automations/{automationId}/runs', category: 'read',
    description: 'List the IDs, statuses and times of recent runs of a Capy automation', parameters: [AUTOMATION, { name: 'limit', in: 'query', required: false }], selectResult: runsPage },
  { operation_id: 'automations.update', name: 'capy_automation_update', method: 'PATCH', path: '/api/v1/automations/{automationId}', category: 'write',
    description: 'Change an automation’s name or description', parameters: [AUTOMATION], selectResult: automationEditReceipt,
    body: { properties: { name: { type: 'string', minLength: 1 }, description: { type: 'string' } } } },
  { operation_id: 'automations.cancelRun', name: 'capy_automation_run_cancel', method: 'POST', path: '/api/v1/automations/{automationId}/runs/{runId}/cancel', category: 'write',
    description: 'Cancel a specific automation run without changing its automation', parameters: [AUTOMATION, pathId('runId')], selectResult: cancelReceipt },
  { operation_id: 'captains.addCrew', name: 'capy_captain_crew_add', method: 'POST', path: '/api/v1/captains/{captainId}/crew', category: 'write',
    description: 'Add or move an existing root thread to a Captain’s crew without confirming an access change', parameters: [CAPTAIN],
    body: { properties: { threadId: ID_INPUT }, required: ['threadId'] } },
  { operation_id: 'captains.removeCrew', name: 'capy_captain_crew_remove', method: 'DELETE', path: '/api/v1/captains/{captainId}/crew/{threadId}', category: 'write',
    description: 'Remove a thread from a Captain’s crew', parameters: [CAPTAIN, pathId('threadId')] },
  { operation_id: 'reviews.updateFindingStatuses', name: 'capy_review_update_finding_statuses', method: 'POST', path: '/api/v1/reviews/findings/status', category: 'write',
    description: 'Triage existing Capy review findings without starting another review', parameters: [],
    body: { required: ['repo', 'prNumber', 'updates'], properties: { repo: REPO, prNumber: PR_NUMBER,
      updates: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'object', additionalProperties: false, required: ['findingId', 'status'],
        properties: { findingId: ID_INPUT, status: { type: 'string', enum: ['open', 'resolved', 'irrelevant'] }, reason: { type: 'string', maxLength: 2000 } } } } } } },
];

// The five newer writes are switched on per Worker: only those named in CAPY_OPTIONAL_WRITES are listed or
// callable there, and a Worker without the setting has none. A name that is not one of the five switches all of
// them off, so a mistyped setting cannot enable anything.
export const OPTIONAL_WRITES = CURRENT_OPERATIONS.filter(op => op.category === 'write').map(op => op.name);
export function offered(env, name) {
  if (name === 'capy_docks_list') return targetsEnabled(env);
  if (!OPTIONAL_WRITES.includes(name)) return true;
  const named = String(env.CAPY_OPTIONAL_WRITES ?? '').split(',').map(part => part.trim()).filter(Boolean);
  return named.every(part => OPTIONAL_WRITES.includes(part)) && named.includes(name);
}

function definitions(value, found = {}) {
  if (Array.isArray(value)) for (const item of value) definitions(item, found);
  else if (value && typeof value === 'object') {
    const name = typeof value.$ref === 'string' && value.$ref.replace('#/$defs/', '');
    if (name && !(name in found)) { found[name] = contract.schemas[name]; definitions(found[name], found); }
    for (const child of Object.values(value)) definitions(child, found);
  }
  return found;
}

// One flat input object per tool: the request body's fields plus the path and query parameters.
function inputSchema(op) {
  let properties = structuredClone(op.body?.properties ?? {}), required = [...(op.body?.required ?? [])];
  for (const parameter of op.parameters) {
    properties[parameter.name] = parameter.name === 'limit' ? { type: 'integer', minimum: 1, maximum: 50 }
      : parameter.name === 'offset' ? { type: 'integer', minimum: 0 } : structuredClone(parameter.schema);
    if (parameter.required) required.push(parameter.name);
  }
  for (const key of ['requestId', 'clientKey', 'idempotencyKey']) if (key in properties && !required.includes(key)) required.push(key);
  for (const key of GATED[op.operation_id] ?? []) delete properties[key];
  if (op.operation_id === 'threads.create') {
    properties.captainId = { ...ID_INPUT, description: 'Start a new crew thread under this Captain in projectId. It inherits the Captain’s visibility. To continue the Captain’s chat use capy_message_send with its ID as threadId.' };
  }
  if (op.operation_id === 'messages.send') {
    properties.delivery = { type: 'string', enum: DELIVERY, default: 'queue', description: 'queue waits until the current work finishes; steer lands at the agent\'s next step with nothing cancelled.' };
    properties.files.maxItems = 10;
  }
  if (op.operation_id === 'files.upload') properties.files.maxItems = 10;
  return { type: 'object', properties, required, additionalProperties: false, $defs: definitions(properties),
    ...(op.operation_id === 'automations.update' ? { anyOf: EDIT_AUTOMATION.map(name => ({ required: [name] })) } : {}) };
}

// Derive both the advertised fields and the dispatch allowlist from the resolved identity.
// Never mutate a cached schema shared by another connection.
function configuredSchema(env, operation, schema) {
  if (operation !== 'threads.create' && operation !== 'automations.update') return schema;
  const targets = targetsEnabled(env);
  if (operation === 'automations.update') {
    return targets ? { ...schema, properties: { ...schema.properties, dock: DOCK_INPUT },
      anyOf: [...schema.anyOf, { required: ['dock'] }] } : schema;
  }
  if (!targets && env.OWNERSHIP_ENABLED !== 'true') return schema;
  const properties = { ...schema.properties };
  // Creation under an existing parent is outside the current ownership protocol.
  if (env.OWNERSHIP_ENABLED === 'true') delete properties.captainId;
  if (targets) return { ...schema, properties: { ...properties, dock: DOCK_INPUT, device: DEVICE_INPUT }, not: { required: ['dock', 'device'] } };
  return { ...schema, properties };
}

export function configuredCapyTool(env, tool) {
  const operation = capyOperation(tool.name), inputSchema = configuredSchema(env, operation, tool.inputSchema);
  if (inputSchema === tool.inputSchema) return tool;
  const description = operation === 'automations.update' ? tool.description + ' You can also select a dock or pool for future runs.' : tool.description;
  return { ...tool, inputSchema, description };
}

const result = data => ({ content: [{ type: 'text', text: JSON.stringify(data) }], ...(data && typeof data === 'object' && !Array.isArray(data) ? { structuredContent: data } : {}) });
export const failure = (code, more = {}) => ({ ...result({ error: { code, ...more } }), isError: true });

function labelled(text, name) {
  let rest = text;
  for (let found; (found = ASSISTANT.exec(rest));) {
    if (found[1].trim() !== name) return null;
    rest = rest.slice(found[0].length);
  }
  return '[' + name + ' · assistant]' + (rest ? '\n\n' + rest : '');
}

// Pass through only fixed error fields, never Capy's messages.
async function refusal(response, write) {
  let tag, details, readable = false, retry = Number(response.headers.get('Retry-After'));
  try {
    const text = await boundedText(response, MAX_ERROR_BYTES, { fatal: true });
    const body = text === null ? undefined : JSON.parse(text);
    readable = text !== null;
    if (ERROR_TAGS.has(body?._tag)) tag = body._tag;
    if (response.status === 409 && tag === 'capy/CrewRefused' && CREW_REASONS.has(body.reason)) {
      details = { reason: body.reason, ...(typeof body.confirmable === 'boolean' ? { confirmable: body.confirmable } : {}) };
    }
    if (response.status === 409 && tag === 'capy/DockRefused' && DOCK_REASONS.has(body.reason)) details = { reason: body.reason };
    if (response.status === 403 && tag === 'capy/DeviceAccessDenied') {
      details = {};
      if (['requested', 'denied', 'revoked', 'none'].includes(body.status)) details.deviceAccessStatus = body.status;
      if (typeof body.held === 'boolean') details.held = body.held;
    }
    if (Number.isInteger(body?.retryAfterSeconds)) retry = Math.max(retry || 0, body.retryAfterSeconds);
  } catch { /* an unreadable error body leaves only the status */ }
  const status = response.status;
  const uncertain = write && (status < 400 || status >= 500 || status === 408 || status === 425
    || (status === 403 && (!readable || (tag === 'capy/DeviceAccessDenied' && details?.held !== false))));
  return failure('upstream_http_error', { status, ...(tag ? { tag } : {}), ...details, ...(retry > 0 && retry <= 604800 ? { retryAfterSeconds: retry } : {}),
    ...(uncertain ? { writeMayHaveSucceeded: true } : {}) });
}

// One request to Capy with the agent's key, never retried. Gives { data } or { failed }.
async function send(env, method, path, body) {
  const write = method !== 'GET', maybe = write ? { writeMayHaveSucceeded: true } : {};
  let response;
  try {
    response = await fetch(ORIGIN + path, { method, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS), body: body && JSON.stringify(body),
      headers: { Authorization: 'Bearer ' + env.CAPY_API_KEY, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) } });
  } catch { return { failed: failure('transport_error', maybe) }; }
  if (!response.ok) return { failed: await refusal(response, write) };
  // Capy has accepted the request by now. If its answer cannot be read, a write may still have gone through.
  let text;
  try { text = await boundedText(response, MAX_BYTES); } catch { return { failed: failure('response_unreadable', maybe) }; }
  if (text === null) return { failed: failure('response_too_large', maybe) };
  try { return { data: text ? JSON.parse(text) : { ok: true } }; } catch { return { failed: failure('invalid_upstream_json', maybe) }; }
}

// A place Capy says a file's bytes go: an https address at one of the storage services Capy uses, and nothing else.
function storage(target) {
  let url;
  try { url = new URL(target.url); } catch { return false; }
  const host = url.hostname, s3 = host.endsWith('.amazonaws.com') && host.split('.').some(label => label === 's3' || label.startsWith('s3-'));
  return typeof target.fileId === 'string' && RESOURCE_ID.test(target.fileId) && url.protocol === 'https:' && !url.port && !url.username && !url.password && !url.hash
    && (host.endsWith('.r2.cloudflarestorage.com') || host.endsWith('.capy.ai') || host === 'storage.googleapis.com' || s3);
}

// The checks here do not rely on the caller having validated the input against the tool's schema.
async function call(env, op, schema, input) {
  if (!offered(env, op.name) || !projectOperationOffered(env, op.operation_id)) return failure('tool_not_enabled');
  if (!env.CAPY_API_KEY) return failure('bridge_has_no_capy_key');
  schema = configuredSchema(env, op.operation_id, schema);
  if (Object.keys(input).some(key => !Object.hasOwn(schema.properties, key))) return failure('field_not_permitted');
  if (!validReadPage(op, input)) return failure('invalid_arguments');
  if (op.operation_id === 'threads.create' && Object.hasOwn(input, 'captainId') && !isId(input.captainId)) return failure('invalid_arguments');
  if (Object.hasOwn(input, 'dock') && !isId(input.dock)) return failure('invalid_arguments');
  if (Object.hasOwn(input, 'device') && (Object.hasOwn(input, 'dock') || !validDevice(input.device).valid)) return failure('invalid_arguments');
  const args = structuredClone(input), field = MESSAGE_FIELD[op.operation_id];
  if (field) {
    args[field] = labelled(args[field], env.BRIDGE_PROFILE_NAME || env.TARGET[0].toUpperCase() + env.TARGET.slice(1));
    if (args[field] === null) return failure('assistant_identity_conflict');
  }
  // Checked here as well as in the tool's schema, because leaving delivery out means interrupt to Capy.
  if (op.operation_id === 'messages.send' && !DELIVERY.includes(args.delivery ??= 'queue')) return failure('delivery_not_permitted');
  if (op.operation_id === 'automations.update' && !Object.keys(args).some(key => key !== 'automationId')) return failure('invalid_arguments');
  if (op.operation_id === 'captains.addCrew') args.confirmAccess = false;
  let path = op.path;
  const query = new URLSearchParams();
  for (const parameter of op.parameters) {
    if (!(parameter.name in args) && parameter.name === 'limit' && !READ_UPDATES[op.operation_id]) args.limit = 10;
    if (!(parameter.name in args)) continue;
    const value = args[parameter.name];
    delete args[parameter.name];
    if (parameter.in === 'query') for (const item of [].concat(value)) query.append(parameter.name, String(item));
    else if (parameter.in !== 'path' || typeof value !== 'string' || !RESOURCE_ID.test(value)) return failure('invalid_resource_id');
    else path = path.replace('{' + parameter.name + '}', value);
  }
  const answer = await send(env, op.method, path + (query.size ? '?' + query : ''), op.body ? args : undefined);
  if (answer.failed) return answer.failed;
  if (op.operation_id === 'files.upload' && !(Array.isArray(answer.data?.targets) && answer.data.targets.every(storage))) return failure('unsafe_upload_target');
  if (!op.selectResult) return result(answer.data);
  const selected = answer.data && typeof answer.data === 'object' && !Array.isArray(answer.data) ? op.selectResult(answer.data, input, env) : null;
  return selected === null ? failure('unverifiable_answer', op.method === 'GET' ? {} : { writeMayHaveSucceeded: true }) : result(selected);
}

// Uploads one file whose content came in the tool call: asks Capy where it goes, puts the bytes there, and
// answers with the file id only once storage has accepted them.
async function upload(env, args) {
  if (!env.CAPY_API_KEY) return failure('bridge_has_no_capy_key');
  let bytes;
  try {
    if ('base64' in args && (!/^[A-Za-z0-9+/]*={0,2}$/.test(args.base64) || args.base64.length % 4)) throw new Error();
    bytes = 'base64' in args ? unb64(args.base64) : new TextEncoder().encode(args.text);
  } catch { return failure('invalid_upload_content'); }
  if (!bytes.length || bytes.length > MAX_UPLOAD) return failure('upload_size_limit', { maxBytes: MAX_UPLOAD });
  const prepared = await send(env, 'POST', '/api/v1/files', { files: [{ name: args.name, mediaType: args.mediaType, sizeBytes: bytes.length }] });
  if (prepared.failed) return prepared.failed;
  const targets = prepared.data?.targets, target = Array.isArray(targets) && targets.length === 1 && targets[0];
  if (!target || !storage(target)) return failure('unsafe_upload_target');
  let stored;
  try {
    // The length is the body's own; the key is never sent to storage.
    stored = await fetch(target.url, { method: 'PUT', redirect: 'manual', signal: AbortSignal.timeout(UPLOAD_MS), headers: { 'Content-Type': args.mediaType }, body: bytes });
    await stored.body?.cancel();
  } catch { return failure('storage_upload_uncertain'); }
  if (!stored.ok) return failure('storage_upload_failed', { status: stored.status });
  return result({ fileId: target.fileId, name: args.name, sizeBytes: bytes.length, uploaded: true });
}

const NOTES = {
  'files.upload': 'For a file too large for capy_file_upload: answers with a url per file, to which you PUT the bytes with exactly the declared Content-Type and Content-Length and no Authorization header. The bridge does not see that PUT and cannot confirm it. ',
  'threads.create': 'Starts new work. Use a unique requestId and reuse it only for the same request. ',
  'captains.get': 'The Captain’s id is its conversation threadId. Check needsYou and ask for pending requests. ',
  'messages.list': 'Use the Captain’s ID as threadId for its conversation. Without a cursor this starts at the oldest page. Pass cursor as after to read newer messages or beforeCursor as before for older ones. Null ends paging. If the cursor repeats, pause until messages settle. ',
  'messages.send': 'To continue a Captain’s conversation, use its ID as threadId. Use the same clientKey only for an identical send. Attach a file with files: [{ fileId, name }] after uploading it. ',
};

const EXPOSED_OPERATIONS = contract.operations.filter(op => OPERATIONS.has(op.operation_id)).map(currentPinnedRead).concat(CURRENT_OPERATIONS);
// Server-only metadata for project policy and ownership admission. Never accepted from a caller.
const OPERATION_IDS = new Map([...EXPOSED_OPERATIONS.map(op => [op.name, op.operation_id]), ['capy_file_upload', 'files.upload']]);
export const capyOperation = name => OPERATION_IDS.get(name);
export const capyTools = [...EXPOSED_OPERATIONS.map(op => [op, inputSchema(op)]).map(([op, schema]) => ({
  name: op.name,
  description: op.description + '. ' + (NOTES[op.operation_id] ?? '') + 'Permission: ' + op.category + '. No automatic retries.',
  inputSchema: schema,
  annotations: { readOnlyHint: op.category === 'read', destructiveHint: op.category !== 'read', openWorldHint: true,
    idempotentHint: op.method === 'GET' || ['threads.create', 'messages.send'].includes(op.operation_id) },
  run: (env, args) => call(env, op, schema, args),
})), {
  name: 'capy_file_upload',
  description: 'Upload one file given as UTF-8 text or standard base64, at most ' + MAX_UPLOAD + ' bytes decoded. Answers with a fileId only after storage has accepted the bytes; pass it in files on a message, an issue or an issue comment. Never reads local paths or fetches URLs. Permission: write. No automatic retries.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['name', 'mediaType'], oneOf: [{ required: ['text'] }, { required: ['base64'] }], properties: {
    name: { type: 'string', minLength: 1, maxLength: 1024 }, mediaType: { type: 'string', minLength: 1, maxLength: 255, pattern: '^[ -~]+$' },
    text: { type: 'string', minLength: 1, maxLength: MAX_UPLOAD }, base64: { type: 'string', minLength: 1, maxLength: Math.ceil(MAX_UPLOAD / 3) * 4 } } },
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: false },
  run: upload,
}];
