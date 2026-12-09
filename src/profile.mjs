import { randomToken, sha256hex } from './crypto.mjs';
import { identityEnabled, identityId } from './identities.mjs';

const outputSchema = {
  $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object',
  properties: {
    id: { type: 'string', minLength: 1, pattern: '\\S', description: 'Persisted opaque identifier for the authenticated Capy principal; never a worker name or OAuth token.' },
    name: { type: 'string' }, email: { type: 'string' }, nickname: { type: 'string' },
  }, required: ['id'], additionalProperties: false,
};

export function profileTools(env) {
  if (env.BRIDGE_PROFILE_ENABLED !== 'true' || !identityEnabled(env)) return [];
  return [{
    name: 'bridge_profile', description: 'Identify the owner-approved Capy connection profile. Worker roles and chat names do not change its account or project access.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }, outputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    securitySchemes: [{ type: 'oauth2', scopes: ['wake'] }], _meta: { 'openai/profile': true },
    run: async (env, args, grant) => {
      const expired = () => ({ isError: true, content: [{ type: 'text', text: 'connection_expired' }], structuredContent: { error: { code: 'connection_expired' } } });
      if (!identityEnabled(env)) return expired();
      const identity = identityId(env), parts = [env.BRIDGE_PROFILE_NAMESPACE ?? 'capy', env.ACTOR_ID];
      // Preserve the existing public ID for legacy connections. New profiles get separate IDs even
      // when an operator temporarily configures the same upstream actor for two approved profiles.
      if (identity !== 'legacy') parts.push(identity);
      const principal = await sha256hex(JSON.stringify(parts));
      if (!identityEnabled(env)) return expired();
      const live = 'EXISTS (SELECT 1 FROM oauth_tokens t JOIN oauth_grant_identities gi ON gi.grant_id = t.grant_id ' +
        'WHERE t.grant_id = ? AND t.expires_at > ? AND gi.identity_id = ?)';
      await env.DB.prepare('INSERT OR IGNORE INTO bridge_profiles (principal, id) SELECT ?, ? WHERE ' + live)
        .bind(principal, 'prf_' + randomToken(24), grant, Date.now(), identity).run();
      const row = await env.DB.prepare('SELECT id FROM bridge_profiles WHERE principal = ? AND ' + live)
        .bind(principal, grant, Date.now(), identity).first();
      if (!row || !identityEnabled(env)) return expired();
      const result = { id: row.id };
      for (const [field, key] of [['name', 'BRIDGE_PROFILE_NAME'], ['nickname', 'BRIDGE_PROFILE_NICKNAME']]) {
        if (typeof env[key] === 'string' && env[key].trim() && env[key].length <= 200) result[field] = env[key].trim();
      }
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
    },
  }];
}
