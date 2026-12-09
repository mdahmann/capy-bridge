// Optional conversation correlation. Host metadata is a routing hint, never authentication.
// The existing OAuth grant and worker/lease capabilities remain the authorization boundary.
import { canonical, sha256hex } from './crypto.mjs';
import { authenticateCrewWorker, CREW_LIMITS, CrewError } from './crew.mjs';

const MAX_SESSION_CHARS = 256, MAX_SESSION_BYTES = 1024, MAX_ROUTES = 1024;
const encoder = new TextEncoder();
const statement = (env, sql, ...values) => env.DB.prepare(sql).bind(...values);
const enabled = env => env.DOT_ROUTING_ENABLED === 'true';
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const unavailable = reason => ({ status: 'unavailable', reason });
const result = output => ({ content: [{ type: 'text', text: JSON.stringify(output) }], structuredContent: output });
const clockFrom = now => { const started = Date.now(); return () => now + Date.now() - started; };

async function routeFor(env, grant, context) {
  if (!enabled(env)) return unavailable('routing_disabled');
  if (typeof grant !== 'string' || !grant || grant.length > 200) return unavailable('connection_unavailable');
  // context.client is supplied by the authenticated server path, not by MCP clientInfo or metadata.
  if (context?.client !== 'chatgpt') return unavailable('client_not_supported');
  const metadata = context.metadata;
  if (!object(metadata) || !Object.hasOwn(metadata, 'openai/session')) return unavailable('session_metadata_unavailable');
  const session = metadata['openai/session'];
  if (typeof session !== 'string' || !session.trim() || session.length > MAX_SESSION_CHARS ||
      encoder.encode(session).byteLength > MAX_SESSION_BYTES || /[\x00-\x1f\x7f]/.test(session)) return unavailable('session_metadata_invalid');
  // Preserve exact opaque session bytes; do not merge different values by trimming or normalizing them.
  // The grant makes the same metadata value in another approved connection a different route.
  return { status: 'available', route_id: 'chat_' + await sha256hex(canonical({ version: 1, grant, session })) };
}

export async function cleanupChatRoutes(env, now = Date.now()) {
  if (!enabled(env)) return 0;
  const deleted = await statement(env, `DELETE FROM crew_chat_routes WHERE
    NOT EXISTS (SELECT 1 FROM crew_workers w WHERE w.id = crew_chat_routes.worker_id
      AND w.grant_id = crew_chat_routes.grant_id AND w.revoked_at IS NULL AND w.expires_at > ?)
    OR NOT EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.grant_id = crew_chat_routes.grant_id AND t.expires_at > ?)`, now, now).run();
  return deleted.meta.changes;
}

function annotated(original, chatRoute) {
  const before = original.structuredContent;
  const structuredContent = { ...before, chat_route: chatRoute };
  const previousText = JSON.stringify(before);
  let replaced = false;
  const content = (original.content ?? []).map(block => {
    if (block.type !== 'text' || block.text !== previousText) return block;
    replaced = true;
    return { ...block, text: JSON.stringify(structuredContent) };
  });
  if (!replaced) content.push({ type: 'text', text: JSON.stringify({ chat_route: chatRoute }) });
  return { ...original, content, structuredContent };
}

/** Call only after successful bridge_worker_register. Optional correlation never undoes enrollment. */
export async function annotateCrewRegistration(env, grant, context, original) {
  if (!object(original) || original.isError || !object(original.structuredContent)) return original;
  const worker = original.structuredContent;
  let chatRoute;
  try {
    const route = await routeFor(env, grant, context);
    if (route.status !== 'available') return annotated(original, route);
    // Do not trust a shape that merely resembles a registration result. Check its capability, then
    // repeat that check in the actual insertion and confirmation queries after all awaited work.
    await authenticateCrewWorker(env, grant, worker.worker_id, worker.worker_token);
    const tokenHash = await sha256hex(worker.worker_token);
    await cleanupChatRoutes(env);
    const now = Date.now();
    await statement(env, `INSERT INTO crew_chat_routes (worker_id, grant_id, route_id, created_at)
      SELECT ?, ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM crew_workers w WHERE w.id = ? AND w.grant_id = ? AND w.token_hash = ?
        AND w.revoked_at IS NULL AND w.expires_at > ?)
        AND EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.grant_id = ? AND t.expires_at > ?)
        AND (SELECT COUNT(*) FROM crew_chat_routes WHERE grant_id = ? AND worker_id != ?) < ?
        AND (SELECT COUNT(*) FROM crew_chat_routes WHERE worker_id != ?) < ?
      ON CONFLICT(worker_id) DO NOTHING`, worker.worker_id, grant, route.route_id, now,
    worker.worker_id, grant, tokenHash, now, grant, now, grant, worker.worker_id, CREW_LIMITS.workers, worker.worker_id, MAX_ROUTES).run();
    const checkedAt = Date.now();
    const binding = await statement(env, `SELECT r.route_id, MIN(w.expires_at,
        (SELECT MAX(t.expires_at) FROM oauth_tokens t WHERE t.grant_id = r.grant_id)) AS valid_until
      FROM crew_chat_routes r JOIN crew_workers w ON w.id = r.worker_id AND w.grant_id = r.grant_id
      WHERE r.worker_id = ? AND r.grant_id = ? AND w.token_hash = ? AND w.revoked_at IS NULL
        AND w.expires_at > ? AND EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.grant_id = r.grant_id AND t.expires_at > ?)`,
    worker.worker_id, grant, tokenHash, checkedAt, checkedAt).first();
    if (!binding || binding.valid_until <= Date.now()) chatRoute = unavailable('route_association_unavailable');
    else if (binding.route_id !== route.route_id) chatRoute = unavailable('worker_already_associated');
    else chatRoute = { status: 'associated', route_id: route.route_id };
  } catch (error) {
    chatRoute = unavailable(error instanceof CrewError ? 'worker_unavailable' : 'route_storage_unavailable');
  }
  return annotated(original, chatRoute);
}

async function currentChat(env, args, grant, context) {
  if (!object(args) || Object.keys(args).length) return { ...result({ error: { code: 'invalid_arguments' } }), isError: true };
  try {
    const route = await routeFor(env, grant, context);
    if (route.status !== 'available') return result({ ...route, workers: [] });
    const clock = clockFrom(Date.now()), now = clock();
    // One query distinguishes a live connection with no matching workers from an expired connection.
    // The metadata can narrow this public list, but cannot recover a token or authorize another tool.
    const rows = (await statement(env, `SELECT live.valid_until, workers.* FROM
      (SELECT MAX(expires_at) AS valid_until FROM oauth_tokens WHERE grant_id = ? AND expires_at > ?) live
      LEFT JOIN (
        SELECT w.id, w.name, w.role, w.created_at, w.expires_at FROM crew_chat_routes r
        JOIN crew_workers w ON w.id = r.worker_id AND w.grant_id = r.grant_id
        WHERE r.grant_id = ? AND r.route_id = ? AND w.revoked_at IS NULL AND w.expires_at > ?
      ) workers ON 1 = 1
      WHERE live.valid_until > ? ORDER BY workers.created_at, workers.id LIMIT ?`,
    grant, now, grant, route.route_id, now, now, CREW_LIMITS.workers).all()).results;
    const at = clock();
    if (!rows.length || rows[0].valid_until <= at) return result({ ...unavailable('connection_unavailable'), workers: [] });
    const workers = rows.filter(row => row.id && row.expires_at > at).map(row => ({
      worker_id: row.id, name: row.name, role: row.role, expires_at: new Date(row.expires_at).toISOString(), revoked: false,
    }));
    return result({ status: 'available', route_id: route.route_id, correlation_only: true, workers });
  } catch { return result({ ...unavailable('route_storage_unavailable'), workers: [] }); }
}

export function chatRoutingTools(env) {
  if (!enabled(env)) return [];
  return [{
    name: 'bridge_current_chat',
    description: 'Show this ChatGPT conversation\'s opaque route and its active public worker labels when host session metadata is available. Correlation only: it does not authenticate a chat, recover capabilities, create a thread, or authorize tasks. Multiple matches are returned as a list.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
    run: (currentEnv, args, grant, context) => currentChat(currentEnv, args, grant, context),
  }];
}
