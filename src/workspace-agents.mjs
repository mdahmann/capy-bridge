import { boundedText, canonical, randomToken, sha256hex } from './crypto.mjs';

// This API runs a published workspace agent. It is not the personal ChatGPT UI
// or the OpenAI Responses API, and its bearer credential is a different token.
const ORIGIN = 'https://api.chatgpt.com';
const TIMEOUT_MS = 15_000;
const LEASE_MS = 45_000;
const MAX_RESPONSE_BYTES = 65_536;
const MAX_INPUT_BYTES = 32_768;
const MAX_REQUESTS_PER_GRANT = 128;
const MAX_REQUESTS_TOTAL = 2_048;
// The upstream docs specify idempotency behavior but no retention period. Do
// not keep attempting an uncertain write indefinitely on that assumption.
const RECOVERY_MS = 15 * 60_000;
const ALIAS = /^[a-z][a-z0-9_-]{0,47}$/;
const TRIGGER_ID = /^agtch_[A-Za-z0-9_-]{1,160}$/;
const RUN_ID = /^apirun_[A-Za-z0-9_-]{1,160}$/;
const REQUEST_KEY = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const RUN_STATES = new Set(['queued', 'in_progress', 'suspended', 'completed', 'failed']);
const TERMINAL = new Set(['completed', 'failed']);
const RUN_ERRORS = new Set(['dispatch_failed', 'run_failed']);
const encoder = new TextEncoder();
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const keys = (value, allowed) => object(value) && Object.keys(value).every(key => allowed.includes(key));
const result = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value });
const failure = (code, details = {}) => ({ ...result({ error: { code, ...details } }), isError: true });

// Configuration is deliberately all-or-nothing. A misspelled alias or malformed
// channel never falls back to another agent, principal, or endpoint.
function configuration(env) {
  if (typeof env.WORKSPACE_AGENTS_JSON !== 'string' || env.WORKSPACE_AGENTS_JSON.length > 16_384 ||
      typeof env.WORKSPACE_AGENT_TOKEN !== 'string' || env.WORKSPACE_AGENT_TOKEN.length < 1 ||
      env.WORKSPACE_AGENT_TOKEN.length > 8_192 || /\s/.test(env.WORKSPACE_AGENT_TOKEN) || !env.DB) return null;
  let agents;
  try { agents = JSON.parse(env.WORKSPACE_AGENTS_JSON); } catch { return null; }
  if (!object(agents) || Object.keys(agents).length < 1 || Object.keys(agents).length > 16) return null;
  for (const [alias, value] of Object.entries(agents)) {
    if (!ALIAS.test(alias) || !keys(value, ['id']) || !TRIGGER_ID.test(value.id)) return null;
  }
  return agents;
}

const schema = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });
const requestKey = { type: 'string', pattern: REQUEST_KEY.source };
const annotate = readOnlyHint => ({ readOnlyHint, destructiveHint: false, openWorldHint: true, idempotentHint: true });

function validArguments(name, args, agents) {
  if (name === 'workspace_agents_list') return keys(args, []) && Object.keys(args).length === 0;
  if (name === 'workspace_agent_run_get') return keys(args, ['request_id']) && typeof args.request_id === 'string' && REQUEST_KEY.test(args.request_id);
  return keys(args, ['agent', 'request_id', 'input', 'conversation_key']) && typeof args.agent === 'string' &&
    Object.hasOwn(agents, args.agent) && typeof args.request_id === 'string' && REQUEST_KEY.test(args.request_id) &&
    typeof args.input === 'string' && args.input.trim().length > 0 && encoder.encode(args.input).byteLength <= MAX_INPUT_BYTES &&
    (!Object.hasOwn(args, 'conversation_key') || typeof args.conversation_key === 'string' && REQUEST_KEY.test(args.conversation_key));
}

function conversationUrl(value) {
  if (value === null) return null;
  if (typeof value !== 'string' || value.length > 512) return undefined;
  let url;
  try { url = new URL(value); } catch { return undefined; }
  if (url.origin !== 'https://chatgpt.com' || url.username || url.password || url.search || url.hash ||
      !/^\/c\/[A-Za-z0-9_-]{1,160}$/.test(url.pathname)) return undefined;
  return url.href;
}

function acceptedResponse(value) {
  if (!object(value) || !RUN_ID.test(value.agent_trigger_run_id)) return null;
  const url = conversationUrl(value.conversation_url);
  return url === undefined ? null : { run_id: value.agent_trigger_run_id, conversation_url: url };
}

function statusResponse(value, row) {
  if (!object(value) || value.object !== 'workspace_agent.trigger_run' || value.id !== row.run_id ||
      value.api_trigger_id !== row.api_trigger_id || !/^agt_[A-Za-z0-9_-]{1,160}$/.test(value.agent_id) ||
      !RUN_STATES.has(value.status)) return null;
  const url = conversationUrl(value.conversation_url);
  if (url === undefined || (value.status === 'failed' ? !RUN_ERRORS.has(value.error?.code) : value.error !== null)) return null;
  return { run_status: value.status, conversation_url: url, error_code: value.status === 'failed' ? value.error.code : null };
}

function receipt(row) {
  return {
    request_id: row.request_id, agent: row.agent_alias, dispatch_state: row.state,
    run_id: row.run_id ?? null, run_status: row.run_status ?? null,
    conversation_url: row.conversation_url ?? null,
    terminal: TERMINAL.has(row.run_status), result_available: false,
    ...(row.error_code ? { error_code: row.error_code } : {}),
  };
}

async function load(env, grant, requestId) {
  return env.DB.prepare('SELECT * FROM workspace_agent_runs WHERE grant_id=? AND request_id=?').bind(grant, requestId).first();
}

// Never follow redirects and never retry here. A caller may deliberately repeat
// the same request after uncertainty; the durable row supplies the same key.
async function upstream(env, path, body, idempotencyKey) {
  const headers = { Authorization: 'Bearer ' + env.WORKSPACE_AGENT_TOKEN, Accept: 'application/json' };
  if (body !== undefined) Object.assign(headers, {
    'Content-Type': 'application/json', 'OpenAI-Beta': 'workspace_agent_runs=v1', 'Idempotency-Key': idempotencyKey,
  });
  let response;
  try {
    response = await fetch(ORIGIN + path, {
      method: body === undefined ? 'GET' : 'POST', headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch { return { code: 'workspace_transport_error', uncertain: body !== undefined }; }
  let text;
  try { text = await boundedText(response, MAX_RESPONSE_BYTES); }
  catch { return { code: 'workspace_response_unreadable', status: response.status, uncertain: body !== undefined }; }
  if (text === null) {
    try { await response.body?.cancel(); } catch { /* the bounded reader may already have cancelled it */ }
    return { code: 'workspace_response_too_large', status: response.status, uncertain: body !== undefined };
  }
  let value;
  try { value = JSON.parse(text); } catch { value = null; }
  const expected = body === undefined ? 200 : 202;
  if (response.status !== expected) {
    let code = ({ 400: 'workspace_request_rejected', 401: 'workspace_token_rejected', 403: 'workspace_access_denied',
      404: 'workspace_agent_not_found', 409: 'workspace_conflict', 422: 'workspace_request_rejected', 429: 'workspace_rate_limited' })[response.status];
    if (response.status === 409 && value?.error?.code === 'insufficient_workspace_credits') code = 'insufficient_workspace_credits';
    return { code: code ?? (response.status >= 300 && response.status < 400 ? 'workspace_redirect_refused' : 'workspace_http_error'),
      status: response.status, uncertain: body !== undefined && ![400, 401, 403, 404, 409, 422, 429].includes(response.status) };
  }
  return { value, status: response.status };
}

async function trigger(env, args, grant, agents) {
  const channel = agents[args.agent].id;
  const conversationKey = 'capy-dot-' + await sha256hex(canonical([grant, channel,
    Object.hasOwn(args, 'conversation_key') ? ['conversation', args.conversation_key] : ['request', args.request_id]]));
  const inputHash = await sha256hex(canonical({ input: args.input, agent: args.agent, channel, conversationKey }));
  const id = 'war_' + await sha256hex(canonical([grant, args.request_id]));
  const idempotencyKey = 'capy-dot-' + await sha256hex(canonical([grant, channel, args.request_id]));
  const now = Date.now();
  let row;
  try {
    await env.DB.prepare(`INSERT OR IGNORE INTO workspace_agent_runs
      (id,grant_id,request_id,agent_alias,api_trigger_id,input_hash,idempotency_key,conversation_key,state,created_at,updated_at)
      SELECT ?,?,?,?,?,?,?,?,'uncertain',?,?
      WHERE (SELECT COUNT(*) FROM workspace_agent_runs WHERE grant_id=?)<?
        AND (SELECT COUNT(*) FROM workspace_agent_runs)<?`)
      .bind(id, grant, args.request_id, args.agent, channel, inputHash, idempotencyKey, conversationKey, now, now,
        grant, MAX_REQUESTS_PER_GRANT, MAX_REQUESTS_TOTAL).run();
    row = await load(env, grant, args.request_id);
  } catch { return failure('workspace_storage_unavailable', { writeMayHaveSucceeded: false }); }
  if (!row) return failure('workspace_admission_cap_reached', { writeMayHaveSucceeded: false });
  if (row.api_trigger_id !== channel || row.agent_alias !== args.agent) return failure('workspace_request_target_changed');
  if (row.input_hash !== inputHash) return failure('workspace_request_conflict');
  if (row.state === 'accepted') return result(receipt(row));
  if (now - row.created_at >= RECOVERY_MS) return failure('workspace_recovery_requires_review', {
    request_id: args.request_id, writeMayHaveSucceeded: row.state !== 'rejected', retryWithSameRequest: false,
  });

  const lease = randomToken();
  const claimedAt = Date.now();
  let claimed;
  try {
    claimed = await env.DB.prepare(`UPDATE workspace_agent_runs SET state='dispatching',lease=?,lease_expires_at=?,updated_at=?
      WHERE id=? AND (state IN ('uncertain','rejected') OR (state='dispatching' AND lease_expires_at<=?))`)
      .bind(lease, claimedAt + LEASE_MS, claimedAt, row.id, claimedAt).run();
  } catch { return failure('workspace_storage_unavailable', { writeMayHaveSucceeded: false }); }
  if (!claimed.meta.changes) return failure('workspace_request_in_progress', { request_id: args.request_id, writeMayHaveSucceeded: true, retryWithSameRequest: true });

  // The request was authenticated at entry. Check the live enrollment again
  // after the database/hash awaits and immediately before the paid dispatch.
  let enrollment;
  try { enrollment = await env.DB.prepare('SELECT MAX(expires_at) AS expires_at FROM oauth_tokens WHERE grant_id=?').bind(grant).first(); }
  catch { return failure('workspace_storage_unavailable', { writeMayHaveSucceeded: false }); }
  if (Date.now() >= claimedAt + LEASE_MS) return failure('workspace_request_in_progress', { request_id: args.request_id, writeMayHaveSucceeded: true, retryWithSameRequest: true });
  if (!enrollment || !Number.isSafeInteger(enrollment.expires_at) || enrollment.expires_at <= Date.now()) {
    try {
      await env.DB.prepare("UPDATE workspace_agent_runs SET state='uncertain',lease=NULL,lease_expires_at=0,error_code='workspace_grant_revoked',updated_at=? WHERE id=? AND lease=?")
        .bind(Date.now(), row.id, lease).run();
    } catch { /* no upstream request was sent */ }
    return failure('workspace_grant_revoked', { writeMayHaveSucceeded: false });
  }
  const answer = await upstream(env, '/v1/workspace_agents/' + channel + '/trigger',
    { input: args.input, conversation_key: row.conversation_key }, row.idempotency_key);
  const accepted = answer.code ? null : acceptedResponse(answer.value);
  const code = answer.code ?? (accepted ? null : 'workspace_response_unverifiable');
  const uncertain = answer.code ? answer.uncertain : !accepted;
  const state = accepted ? 'accepted' : uncertain ? 'uncertain' : 'rejected';
  try {
    const saved = await env.DB.prepare(`UPDATE workspace_agent_runs SET state=?,run_id=?,conversation_url=?,run_status=?,
      error_code=?,http_status=?,lease=NULL,lease_expires_at=0,updated_at=? WHERE id=? AND lease=?`)
      .bind(state, accepted?.run_id ?? null, accepted?.conversation_url ?? null, accepted ? 'queued' : null,
        code, answer.status ?? null, Date.now(), row.id, lease).run();
    if (!saved.meta.changes) return failure('workspace_receipt_uncertain', { request_id: args.request_id, writeMayHaveSucceeded: true, retryWithSameRequest: true });
    row = await load(env, grant, args.request_id);
  } catch { return failure('workspace_receipt_uncertain', { request_id: args.request_id, writeMayHaveSucceeded: true, retryWithSameRequest: true }); }
  if (code) return failure(code, { request_id: args.request_id, ...(answer.status ? { status: answer.status } : {}), writeMayHaveSucceeded: uncertain, retryWithSameRequest: true });
  return result(receipt(row));
}

async function runGet(env, args, grant, agents) {
  let row;
  try { row = await load(env, grant, args.request_id); }
  catch { return failure('workspace_storage_unavailable'); }
  if (!row) return failure('workspace_request_not_found');
  if (agents[row.agent_alias]?.id !== row.api_trigger_id) return failure('workspace_agent_configuration_changed');
  if (row.state !== 'accepted' || !row.run_id || TERMINAL.has(row.run_status)) return result(receipt(row));
  const answer = await upstream(env, '/v1/workspace_agents/' + row.api_trigger_id + '/runs/' + row.run_id);
  if (answer.code) return failure(answer.code, answer.status ? { status: answer.status } : {});
  const status = statusResponse(answer.value, row);
  if (!status) return failure('workspace_response_unverifiable');
  try {
    // A slower overlapping poll may not overwrite a terminal result.
    await env.DB.prepare(`UPDATE workspace_agent_runs SET run_status=?,conversation_url=?,error_code=?,updated_at=?
      WHERE id=? AND run_id=? AND state='accepted' AND run_status NOT IN ('completed','failed')`)
      .bind(status.run_status, status.conversation_url, status.error_code, Date.now(), row.id, row.run_id).run();
    row = await load(env, grant, args.request_id);
  } catch { return failure('workspace_storage_unavailable'); }
  return result(receipt(row));
}

// Empty by default: production must explicitly configure both channel aliases
// and a Workspace Agent token. These three functions perform no polling loops.
export function workspaceAgentTools(env) {
  const agents = configuration(env);
  if (!agents) return [];
  const tools = [
    { name: 'workspace_agents_list', description: 'List the published ChatGPT workspace agents this bridge is configured to trigger. These runs follow workspace eligibility, permissions, and credit rules.',
      inputSchema: schema({}), annotations: annotate(true) },
    { name: 'workspace_agent_trigger', description: 'Queue a run of a configured published ChatGPT workspace agent. A new request ID starts a separate conversation unless a conversation key is supplied. May use workspace credits. Reuse the exact request ID and input to recover an uncertain request; never change the ID merely to retry. Returns a receipt and possibly a conversation link, not the answer. No automatic retries.',
      inputSchema: schema({ agent: { type: 'string', enum: Object.keys(agents) }, request_id: requestKey,
        input: { type: 'string', minLength: 1, maxLength: MAX_INPUT_BYTES }, conversation_key: requestKey }, ['agent', 'request_id', 'input']), annotations: annotate(false) },
    { name: 'workspace_agent_run_get', description: 'Read the status of a workspace agent request made by this authenticated connection. Does not retrieve the agent answer or start a run. A completed run is separate from a work result submitted to the bridge.',
      inputSchema: schema({ request_id: requestKey }), annotations: annotate(true) },
  ];
  return tools.map(tool => ({ ...tool, run: async (currentEnv, args, grant) => {
    const current = configuration(currentEnv);
    if (!current) return failure('workspace_agents_not_configured');
    if (typeof grant !== 'string' || !grant.trim() || grant.length > 512) return failure('workspace_authentication_required');
    if (!validArguments(tool.name, args, current)) return failure('invalid_arguments');
    if (tool.name === 'workspace_agents_list') return result({ agents: Object.keys(current).map(agent => ({ agent })) });
    try { return await (tool.name === 'workspace_agent_trigger' ? trigger : runGet)(currentEnv, args, grant, current); }
    catch { return failure('workspace_tool_failed', tool.name === 'workspace_agent_trigger' ? { writeMayHaveSucceeded: true, retryWithSameRequest: true } : {}); }
  } }));
}
