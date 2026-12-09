import { grantOf, authorize, continueAuthorization, metadata, register, token, unauthorized } from './oauth.mjs';
import { handleMcp } from './mcp.mjs';
import { health, tick } from './events.mjs';
import { approve } from './approve.mjs';
import { tickCrew } from './crew-events.mjs';
import { allIdentityEnvironments, identityConfigurationProblems, resolveIdentityEnvironment } from './identities.mjs';
import { tickWorkFeedback } from './work-feedback.mjs';
import { ownerRecovery } from './ownership-recovery.mjs';

// Answers that are not a handler's own say so with no-store, like the handlers' answers do.
const plain = (body, status) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

const routes = {
  // 200 while the bridge is doing its job and 503 with the reasons while it is not, so one outside check sees both
  // a bridge that has stopped answering and one that answers but is not working.
  'GET /health': async (request, env) => {
    const identities = allIdentityEnvironments(env);
    if (!identities.length) return plain({ service: 'capy-wake-bridge', status: 'error', problems: ['no_enabled_identity'] }, 503);
    const checked = await Promise.allSettled(identities.map(identity => health(identity)));
    const problems = [...new Set([...identityConfigurationProblems(env), ...checked.flatMap(result =>
      result.status === 'fulfilled' ? result.value.problems : ['identity_health_unavailable'])])];
    const state = { status: problems.length ? 'degraded' : 'ok', problems };
    return plain({ service: 'capy-wake-bridge', ...state }, state.status === 'ok' ? 200 : 503);
  },
  'GET /.well-known/oauth-protected-resource': metadata,
  'GET /.well-known/oauth-protected-resource/mcp': metadata,
  'GET /.well-known/oauth-authorization-server': metadata,
  'POST /register': register,
  'GET /authorize': authorize,
  'GET /authorize/continue': continueAuthorization,
  'GET /approve': approve,
  'POST /approve': approve,
  'GET /owner-recovery': ownerRecovery,
  'POST /owner-recovery': ownerRecovery,
  'POST /token': token,
  'POST /mcp': async (request, env, ctx) => {
    const grant = await grantOf(request, env);
    const identity = grant && await resolveIdentityEnvironment(env, grant);
    return identity ? handleMcp(request, identity, grant, ctx) : unauthorized(request);
  },
};

export default {
  async fetch(request, env, ctx) {
    const path = new URL(request.url).pathname, route = routes[request.method + ' ' + path];
    if (!route) return plain({ error: 'not_found' }, Object.keys(routes).some(k => k.endsWith(' ' + path)) ? 405 : 404);
    // Only MCP consumes the platform execution context. OAuth/approval handlers use their
    // optional third argument as a test clock; forwarding ctx there breaks real D1 bindings.
    try { return await (path === '/mcp' ? route(request, env, ctx) : route(request, env)); }
    catch { console.error(JSON.stringify({ event: 'request_failed', path })); return plain({ error: 'service_unavailable' }, 503); }
  },
  async scheduled(controller, env, ctx) {
    // A principal is resolved once per iteration. No mutable shared credential is switched
    // between requests, and a disabled/missing-key profile starts no scans or callbacks.
    ctx.waitUntil(Promise.allSettled(allIdentityEnvironments(env).map(async identity => {
        await tick(identity);
        if (identity.DOT_ROUTING_ENABLED === 'true') await tickCrew(identity);
        if (identity.OWNERSHIP_ENABLED === 'true') await tickWorkFeedback(identity);
      })).then(results => {
        for (const result of results) if (result.status === 'rejected') console.error(JSON.stringify({ event: 'identity_tick_failed' }));
      }));
  },
};
