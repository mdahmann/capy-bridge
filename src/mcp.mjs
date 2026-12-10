import { createMcpHandler, McpServer, ProtocolError } from '@modelcontextprotocol/server';
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/server/validators/cf-worker';
import { z } from 'zod';
import { definitions, Refused, status, subscribe, unsubscribe } from './events.mjs';
import { boundedText, sha256hex } from './crypto.mjs';
import { CapyError } from './capy.mjs';
import { capyTools, failure, offered } from './capytools.mjs';
import { addWatch, removeWatch, watches } from './threads.mjs';
import { crewTools } from './crew.mjs';
import { crewStatus } from './crew-status.mjs';
import { workerReadiness } from './worker-readiness.mjs';
import { resourcePlanningTools } from './resource-planning.mjs';
import { usageTools } from './usage.mjs';
import { chatRoutingTools, annotateCrewRegistration } from './chat-routing.mjs';
import { CREW_EVENT, crewEventDefinition, subscribeCrew, unsubscribeCrew, tickCrew } from './crew-events.mjs';
import { workspaceAgentTools } from './workspace-agents.mjs';
import { profileTools } from './profile.mjs';
import { clientProfileOfGrant, unauthorized } from './oauth.mjs';
import { guardedCapyTools } from './capy-gateway.mjs';
import { ownershipTools } from './ownership.mjs';
import { resolveWorkResource, restrictedIdentity } from './capy-access.mjs';
import { workFeedbackTools } from './work-feedback.mjs';
import { continuityTools, continuityInstructions } from './continuity.mjs';
import { connectionDelegationTools } from './crew-connection-delegation.mjs';

const object = z.record(z.string(), z.unknown());
const validator = new CfWorkerJsonSchemaValidator();
const input = (properties = {}) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const THREAD = input({ thread_id: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$' } });
const LOCAL = { destructiveHint: false, openWorldHint: false };

// The bridge's own tools. The three watch tools answer with the full list of watches, or with a fixed label
// saying why they could not.
const bridgeTools = [
  { name: 'bridge_status', description: 'Report legacy Capy event health, optional crew diagnostics, and read-only connection-delegated queue readiness. Configuration and queue permission are separate from proof that a chat woke or completed work.',
    inputSchema: input(), annotations: { readOnlyHint: true, ...LOCAL }, run: async (env, args, grant) => ({
      ...await status(env, grant), health_scope: 'legacy_capy_events', crew: await crewStatus(env, grant),
      readiness: await workerReadiness(env, grant),
    }) },
  { name: 'bridge_thread_watch_list', description: 'List the Capy threads this bridge watches for tags of the agent.',
    inputSchema: input(), annotations: { readOnlyHint: true, ...LOCAL }, run: env => watches(env) },
  { name: 'bridge_thread_watch_add', description: 'Start watching a Capy thread the agent can read. A later tag of the agent in it wakes the subscribed task; what the thread already holds does not.',
    inputSchema: THREAD, annotations: { readOnlyHint: false, ...LOCAL }, run: (env, args) => addWatch(env, args.thread_id) },
  { name: 'bridge_thread_watch_remove', description: 'Stop watching a Capy thread.',
    inputSchema: THREAD, annotations: { readOnlyHint: false, ...LOCAL }, run: (env, args) => removeWatch(env, args.thread_id) },
].map(tool => ({ ...tool, run: async (env, args, grant) => {
  try {
    const output = await tool.run(env, args, grant);
    return { content: [{ type: 'text', text: JSON.stringify(output) }], structuredContent: output };
  } catch (e) {
    if (!(e instanceof CapyError)) throw e;
    return { content: [{ type: 'text', text: e.reason }], isError: true };
  }
} }));

const WATCH_CHANGES = new Set(['bridge_thread_watch_add', 'bridge_thread_watch_remove']);

function server(env, grant, client, ctx) {
  // A write this Worker has not switched on is not listed, and calling it is the same as calling a tool that does not exist.
  const ordinaryTools = guardedCapyTools(env, capyTools.filter(tool => offered(env, tool.name)));
  const continuity = continuityTools(env, ordinaryTools);
  // Watching a thread only matters to a client that can subscribe to wakes, so only that client may change the list.
  const ownTools = bridgeTools.filter(tool => client === 'chatgpt' || !WATCH_CHANGES.has(tool.name));
  const tools = [...ownTools, ...ordinaryTools, ...continuity, ...crewTools(env), ...connectionDelegationTools(env),
    ...(client === 'chatgpt' ? chatRoutingTools(env) : []), ...resourcePlanningTools(env), ...usageTools(env),
    ...(!restrictedIdentity(env) ? workspaceAgentTools(env) : []), ...profileTools(env),
    ...ownershipTools(env, (e, g, reference) => resolveWorkResource(e, reference)), ...workFeedbackTools(env)];
  const mcp = new McpServer({ name: 'capy-wake-bridge', version: '0.3.0' },
    { capabilities: { tools: {}, ...(client === 'chatgpt' ? { events: {} } : {}) }, jsonSchemaValidator: validator,
      ...(continuity.length ? { instructions: continuityInstructions(continuity) } : {}) });
  mcp.server.setRequestHandler('tools/list', () => ({ tools: tools.map(({ run, ...tool }) => tool) }));
  // Only a tool on the list can be called, and only with input that fits its schema.
  mcp.server.setRequestHandler('tools/call', async request => {
    const tool = tools.find(t => t.name === request.params?.name), args = request.params?.arguments ?? {};
    if (!tool) throw new ProtocolError(-32602, 'Unknown tool', { reason: 'unknown_tool' });
    // Conversation metadata is a correlation hint inside this authenticated grant, never permission.
    // Keep it out of tool arguments, logs, ordinary Capy requests, and returned credentials.
    const context = { client, metadata: request.params?._meta };
    // A failure nobody planned for is answered in fixed words, never the error's own, and is not tried again.
    let result;
    try { result = validator.getValidator(tool.inputSchema)(args).valid ? await tool.run(env, args, grant, context) : failure('invalid_arguments'); }
    catch { result = failure('tool_failed', !tool.annotations.readOnlyHint ? { writeMayHaveSucceeded: true } : {}); }
    if (!result.isError && tool.name === 'bridge_worker_register') {
      result = await annotateCrewRegistration(env, grant, context, result);
    }
    // Which tool, and a fixed label for how it went. Never the arguments or the result.
    const failed = result.isError ? { code: result.structuredContent?.error.code ?? result.content[0].text, status: result.structuredContent?.error.status } : {};
    console.log(JSON.stringify({ event: 'tool', tool: tool.name, ok: !result.isError, ...failed }));
    if (!result.isError && !tool.annotations.readOnlyHint && /^bridge_(worker|task)_/.test(tool.name) && ctx?.waitUntil) {
      ctx.waitUntil(tickCrew(env).catch(() => console.error(JSON.stringify({ event: 'crew_tick_failed' }))));
    }
    return result;
  });
  const guarded = operation => async params => {
    try { return await operation(env, grant, params); }
    catch (e) {
      if (e instanceof Refused) throw new ProtocolError(e.code, 'Event request refused', { reason: e.reason });
      throw new ProtocolError(-32603, 'Event request failed', { reason: 'unclassified' });
    }
  };
  if (client === 'chatgpt') {
    mcp.server.setRequestHandler('events/list', { params: object, result: object }, async () => ({ events: [...definitions(), ...(env.DOT_ROUTING_ENABLED === 'true' ? [crewEventDefinition] : [])] }));
    mcp.server.setRequestHandler('events/subscribe', { params: object, result: object }, guarded((e, g, p) => p.name === CREW_EVENT ? subscribeCrew(e, g, p) : subscribe(e, g, p)));
    mcp.server.setRequestHandler('events/unsubscribe', { params: object, result: object }, guarded((e, g, p) => p.name === CREW_EVENT || p.id?.startsWith?.('crewsub_') ? unsubscribeCrew(e, g, p) : unsubscribe(e, g, p)));
  }
  mcp.server.registerCapabilities({ tools: { listChanged: false } });
  return mcp;
}

// Room for one file sent inside a tool call (1 MiB as base64) and no more. Only an approved connection gets this far.
const MAX_BODY = 1_500_000;
const METHODS = new Set(['server/discover', 'tools/list', 'tools/call', 'events/list', 'events/subscribe', 'events/unsubscribe', 'ping']);
const REASONS = new Set(['unknown_event', 'invalid_subscription_arguments', 'unsupported_delivery', 'invalid_signing_secret', 'callback_destination_blocked',
  'challenge_failed', 'admission_cap_reached', 'invalid_unsubscribe_arguments', 'unknown_target', 'unsupported_scope', 'unknown_tool', 'unclassified']);
// Ids come from the caller, so the log carries a short fingerprint of each instead of the value.
const fingerprint = async id => ['string', 'number'].includes(typeof id) ? (await sha256hex(String(id))).slice(0, 12) : null;

// One line per MCP request: what was asked and how it was answered. Every field is a fixed label, a number or
// a fingerprint, so nothing the caller sent (arguments, ids, credentials) and no result can appear in it.
async function outcome(asked, response) {
  const type = response.headers.get('Content-Type') ?? '';
  const row = { event: 'mcp', status: response.status, content_type: type.startsWith('application/json') ? 'json' : type.startsWith('text/event-stream') ? 'stream' : 'other', ...asked };
  if (row.content_type === 'json') {
    try {
      const body = await response.clone().json();
      row.answered = 'error' in body ? 'error' : 'result' in body ? 'result' : 'other';
      row.response_id = await fingerprint(body.id);
      if (body.error) {
        row.error_code = Number.isInteger(body.error.code) ? body.error.code : null;
        row.error_reason = REASONS.has(body.error.data?.reason) ? body.error.data.reason : 'unlisted';
      }
    } catch { row.answered = 'unreadable'; }
  }
  console.log(JSON.stringify(row));
}

export async function handleMcp(request, env, grant, ctx) {
  const client = await clientProfileOfGrant(env, grant);
  if (!client) return unauthorized(request);
  // Server-to-server MCP normally has no Origin. If a browser supplies it, validate it exactly.
  const origin = request.headers.get('Origin');
  const allowedOrigins = [new URL(request.url).origin, ...(client === 'claude' ? ['https://claude.ai'] : client === 'chatgpt' ? ['https://chatgpt.com'] : [])];
  if (origin !== null && !allowedOrigins.includes(origin)) return Response.json({ error: 'origin_not_allowed' }, { status: 403 });
  // Read once, within the limit, before anything parses it; the handler then gets the same bytes.
  const text = await boundedText(request, MAX_BODY);
  if (text === null) return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request too large' } }, { status: 413 });
  let asked = { method: 'unreadable' };
  try {
    const body = JSON.parse(text);
    asked = { method: METHODS.has(body?.method) ? body.method : 'other', request_id: await fingerprint(body?.id) };
  } catch { /* the handler reports the malformed body */ }
  request = new Request(request.url, { method: 'POST', headers: request.headers, body: text });
  const handler = createMcpHandler(() => server(env, grant, client, ctx), { legacy: client === 'chatgpt' ? 'reject' : 'stateless', responseMode: 'auto', maxRequestBodySize: MAX_BODY, maxSubscriptions: 0, keepAliveMs: 0 });
  const response = await handler.fetch(request);
  response.headers.set('Cache-Control', 'private, no-store');
  await outcome(asked, response);
  return response;
}
