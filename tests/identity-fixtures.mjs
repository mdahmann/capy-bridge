import { environment } from './d1.mjs';
import { REDIRECT, rpc } from './helpers.mjs';
import { randomToken, sha256hex } from '../src/crypto.mjs';
import { resolveIdentityEnvironment } from '../src/identities.mjs';

export const HARBOR = 'project_harbor', LAGOON = 'project_lagoon', HOME = 'project_home';
export function identityEnvironment(ownership = true) {
  const env = { ...environment(), TARGET: 'tundra', ACTOR_ID: 'user_tundra', CAPY_API_KEY: 'test_tundra',
    TUNDRA_CREW_KEY: 'test_tundra_crew', KIWI_CREW_KEY: 'test_kiwi_crew',
    DOT_ROUTING_ENABLED: 'true', BRIDGE_PROFILE_ENABLED: 'true', CAPY_USAGE_ENABLED: 'true',
    CAPY_USAGE_SCOPE_JSON: '{"mode":"fleet"}', OWNERSHIP_ENABLED: String(ownership), OWNERSHIP_NAMESPACE: 'capy:test-org' };
  env.BRIDGE_IDENTITIES_JSON = JSON.stringify({
    legacy: { name: 'Tundra', credential_binding: 'CAPY_API_KEY', actor_id: 'user_tundra', target: 'tundra', project_ids: '*', enabled: true },
    tundra_crew: { name: 'Tundra Crew', credential_binding: 'TUNDRA_CREW_KEY', actor_id: 'user_tundra_crew', target: 'tundra', project_ids: '*', enabled: true },
    kiwi_crew: { name: 'Kiwi Crew', credential_binding: 'KIWI_CREW_KEY', actor_id: 'user_kiwi_crew', target: 'kiwi', project_ids: [HARBOR, LAGOON], enabled: true },
  });
  return env;
}
export async function connection(env, identity) {
  const grant = 'grant_' + randomToken(18), client = 'client_' + randomToken(18), access = randomToken(), at = Date.now();
  await env.DB.prepare('INSERT INTO oauth_clients (id,redirect_uris,created_at) VALUES (?,?,?)').bind(client, JSON.stringify([REDIRECT]), at).run();
  await env.DB.prepare('INSERT INTO oauth_tokens (hash,kind,client_id,grant_id,created_at,expires_at) VALUES (?,?,?,?,?,?)')
    .bind(await sha256hex(access), 'access', client, grant, at, at + 3_600_000).run();
  await env.DB.prepare('INSERT INTO oauth_grant_identities (grant_id,identity_id,approved_at) VALUES (?,?,?)').bind(grant, identity, at).run();
  const resolved = await resolveIdentityEnvironment(env, grant);
  const tool = async (name, args = {}) => (await rpc(env, access, 'tools/call', { name, arguments: args })).body.result;
  const worker = async name => (await tool('bridge_worker_register', { name, role: 'orchestrator' })).structuredContent;
  return { grant, access, resolved, tool, worker, catalog: async () => (await rpc(env, access, 'tools/list')).body.result.tools };
}

export function fakeIdentityCapy(t) {
  const calls = [], callbacks = [], threads = new Map(), comments = new Map();
  let intercept;
  t.mock.method(globalThis, 'fetch', async (address, init = {}) => {
    const url = new URL(address), body = init.body ? JSON.parse(init.body) : undefined;
    if (url.hostname !== 'api.capy.ai') {
      callbacks.push({ url: url.href, body, headers: init.headers });
      return body?.type === 'verification' ? Response.json({ challenge: body.challenge }) : new Response(null, { status: 202 });
    }
    calls.push({ path: url.pathname, query: url.search, method: init.method ?? 'GET', auth: init.headers.Authorization, body });
    const injected = await intercept?.(calls.at(-1));
    if (injected) return injected;
    const path = url.pathname.replace('/api/v1', ''), thread = /^\/threads\/([^/]+)(.*)$/.exec(path);
    if (thread) {
      const item = threads.get(thread[1]);
      if (!item) return Response.json({}, { status: 404 });
      if (thread[2] === '/messages') {
        const after = url.searchParams.get('after');
        return Response.json({ items: item.messages.filter(m => !after || m.id > after).slice(0, 50), cursor: null });
      }
      if (thread[2] === '/message') return Response.json({ id: 'message_sent', deduped: false });
      return Response.json({ id: thread[1], projectId: item.projectId, title: item.title ?? 'Thread' });
    }
    const issue = /^\/issues\/([^/]+)(.*)$/.exec(path);
    if (issue) {
      const item = comments.get(issue[1]);
      if (!item) return Response.json({}, { status: 404 });
      return Response.json(issue[2] === '/comments' ? { items: item.comments } : { id: item.id, code: issue[1], projectId: item.projectId });
    }
    if (path === '/projects') return Response.json({ items: [HARBOR, LAGOON, HOME].map(id => ({ id, name: id })) });
    if (path === '/issues') return Response.json({ items: [], cursor: null });
    return Response.json({}, { status: 404 });
  });
  return { calls, callbacks, threads, comments, intercept: fn => { intercept = fn; } };
}
