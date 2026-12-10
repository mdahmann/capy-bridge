// Trusted deployment configuration selects Capy principals. OAuth approval pins one identity to a
// grant; chat labels, tool arguments, request headers, and MCP metadata never select a principal.
// All profiles share the SAME D1 so token revocation remains authoritative at every SQL fence.
const LEGACY = 'legacy', MAX_PROFILES = 8, MAX_PROJECTS = 16, MAX_CONFIG_BYTES = 16_384, MAX_GRANTS = 4096;
const ID = /^[a-z][a-z0-9_]{0,47}$/;
const BINDING = /^[A-Z][A-Z0-9_]{0,63}$/;
const ACTOR = /^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/;
const PROJECT = /^project_[A-Za-z0-9_-]{1,120}$/;
// The agent's name in event subscriptions and payloads. It is operator configuration, bounded here and
// used unchanged in event identities, so a deployed value must never be renamed.
const TARGET = /^[a-z][a-z0-9_-]{0,31}$/;
export const validTarget = value => typeof value === 'string' && TARGET.test(value);
const displayName = target => validTarget(target) ? target[0].toUpperCase() + target.slice(1) : 'Agent';
const RESERVED_BINDINGS = new Set(['DB', 'TARGET', 'ACTOR_ID', 'IDENTITY_ID', 'BRIDGE_IDENTITIES_JSON', 'CAPY_PROJECT_IDS',
  'OWNERSHIP_IDENTITY_ID', 'OWNERSHIP_NAMESPACE', 'CAPY_USAGE_SCOPE_JSON', 'SUBSCRIPTION_ENCRYPTION_KEY',
  'ACCESS_TEAM_DOMAIN', 'ACCESS_AUD', 'OWNER_EMAIL', 'CALLBACK_HOSTS', 'WORKSPACE_AGENT_TOKEN']);
const binding = value => typeof value === 'string' && BINDING.test(value) && !RESERVED_BINDINGS.has(value);
const actor = value => typeof value === 'string' && ACTOR.test(value);
const FIELDS = new Set(['name', 'nickname', 'credential_binding', 'actor_id', 'target', 'project_ids', 'enabled']);
const resolved = new WeakMap();
const record = value => value && typeof value === 'object' && !Array.isArray(value);
const text = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max &&
  value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
const credential = value => typeof value === 'string' && value.length > 0 && value.length <= 8192 && !/[\s\u0000-\u001f\u007f]/.test(value);
const source = env => resolved.get(env)?.source ?? env;

export const identityId = env => resolved.get(env)?.id ?? (env?.IDENTITY_ID === undefined ? LEGACY
  : typeof env.IDENTITY_ID === 'string' && ID.test(env.IDENTITY_ID) ? env.IDENTITY_ID : null);

function registry(env) {
  env = source(env);
  if (!record(env)) return null;
  if (env?.BRIDGE_IDENTITIES_JSON === undefined) {
    return { [LEGACY]: { name: env.BRIDGE_PROFILE_NAME || displayName(env.TARGET), nickname: env.BRIDGE_PROFILE_NICKNAME,
      credential_binding: 'CAPY_API_KEY', actor_id: env.ACTOR_ID, target: env.TARGET, project_ids: '*', enabled: true } };
  }
  if (typeof env.BRIDGE_IDENTITIES_JSON !== 'string' || !env.BRIDGE_IDENTITIES_JSON.length || env.BRIDGE_IDENTITIES_JSON.length > MAX_CONFIG_BYTES) return null;
  try {
    const entries = JSON.parse(env.BRIDGE_IDENTITIES_JSON);
    if (!record(entries) || !Object.keys(entries).length || Object.keys(entries).length > MAX_PROFILES ||
        !Object.keys(entries).every(id => ID.test(id) && id !== '__proto__' && id !== 'constructor' && id !== 'prototype')) return null;
    // A misspelled field or malformed profile is a configuration error, never a request for wider access.
    for (const profile of Object.values(entries)) {
      if (!record(profile) || Object.keys(profile).some(key => !FIELDS.has(key)) || typeof profile.enabled !== 'boolean') return null;
      if (!text(profile.name, 100) || (profile.nickname !== undefined && !text(profile.nickname, 100)) ||
          !binding(profile.credential_binding) || !actor(profile.actor_id) ||
          !validTarget(profile.target)) return null;
      if (profile.project_ids !== '*' && (!Array.isArray(profile.project_ids) || !profile.project_ids.length ||
          profile.project_ids.length > MAX_PROJECTS || !profile.project_ids.every(id => typeof id === 'string' && PROJECT.test(id)) ||
          new Set(profile.project_ids).size !== profile.project_ids.length)) return null;
    }
    return entries;
  } catch { return null; }
}

// Returns server-only configuration without the credential value, or null. A missing secret disables
// that profile; a malformed registry disables every profile. Other valid profiles can remain enabled
// while an intentionally disabled profile waits for its credential binding to be provisioned.
export function resolveProfile(env, id) {
  if (typeof id !== 'string' || !ID.test(id)) return null;
  const root = source(env), entries = registry(root), configured = entries && Object.hasOwn(entries, id) ? entries[id] : null;
  if (!configured || configured.enabled !== true || !text(configured.name, 100) ||
      !binding(configured.credential_binding) || !actor(configured.actor_id) ||
      !validTarget(configured.target) || !credential(root[configured.credential_binding])) return null;
  const projects = configured.project_ids === '*' ? '*' : Object.freeze([...configured.project_ids]);
  return Object.freeze({ id, name: configured.name, ...(configured.nickname ? { nickname: configured.nickname } : {}),
    credentialBinding: configured.credential_binding, actorId: configured.actor_id, target: configured.target, projectIds: projects });
}

function profileKey(profile) {
  return JSON.stringify([profile.id, profile.credentialBinding, profile.actorId, profile.target,
    profile.projectIds === '*' ? '*' : [...profile.projectIds].sort()]);
}

function environmentForProfile(env, profile) {
  const root = source(env), result = { ...root };
  // An individual tool receives only its selected Capy credential. Other profile credentials are
  // kept in the original Worker environment, reachable here only through the private WeakMap.
  for (const item of Object.values(registry(root) ?? {})) if (binding(item.credential_binding)) delete result[item.credential_binding];
  result.CAPY_API_KEY = root[profile.credentialBinding];
  result.ACTOR_ID = profile.actorId;
  result.TARGET = profile.target;
  result.IDENTITY_ID = profile.id;
  result.OWNERSHIP_IDENTITY_ID = profile.id;
  result.CAPY_PROJECT_IDS = profile.projectIds;
  result.BRIDGE_PROFILE_NAME = profile.name;
  if (profile.nickname) result.BRIDGE_PROFILE_NICKNAME = profile.nickname;
  else delete result.BRIDGE_PROFILE_NICKNAME;
  if (profile.projectIds !== '*') result.CAPY_USAGE_SCOPE_JSON = JSON.stringify({ mode: 'projects', projectIds: profile.projectIds });
  resolved.set(result, { source: root, id: profile.id, key: profileKey(profile), credential: result.CAPY_API_KEY });
  return result;
}

export function identityEnabled(env) {
  const saved = resolved.get(env), profile = resolveProfile(env, identityId(env));
  if (!profile) return false;
  if (!saved) {
    // A base environment is usable directly only for its implicit legacy identity. Configured
    // profiles must first be resolved, so arbitrary IDENTITY_ID properties cannot select credentials.
    return env.BRIDGE_IDENTITIES_JSON === undefined && identityId(env) === LEGACY && env.CAPY_PROJECT_IDS === undefined;
  }
  return saved.key === profileKey(profile) && saved.credential === source(env)[profile.credentialBinding] &&
    env.CAPY_API_KEY === saved.credential && env.ACTOR_ID === profile.actorId && env.TARGET === profile.target &&
    env.IDENTITY_ID === profile.id && env.OWNERSHIP_IDENTITY_ID === profile.id &&
    JSON.stringify(env.CAPY_PROJECT_IDS) === JSON.stringify(profile.projectIds);
}

export function projectAllowed(env, projectId) {
  if (!identityEnabled(env) || typeof projectId !== 'string' || !PROJECT.test(projectId)) return false;
  const profile = resolveProfile(env, identityId(env));
  return profile.projectIds === '*' || profile.projectIds.includes(projectId);
}

export function allIdentityEnvironments(env) {
  const root = source(env), entries = registry(root);
  if (!entries) return [];
  return Object.keys(entries).map(id => resolveProfile(root, id)).filter(Boolean).map(profile => environmentForProfile(root, profile));
}

// Automatic feedback must recognize historical bridge-authored messages even if that
// profile is now disabled or its credential has been removed. Only the validated,
// server-owned registry supplies these actor IDs; display names and message text do not.
export function configuredBridgeActorIds(env) {
  const entries = registry(source(env));
  return Object.freeze([...new Set(Object.values(entries ?? {}).map(profile => profile.actor_id).filter(actor))]);
}

// Public health reports fixed configuration labels only, never names, project scopes or keys.
// An intentionally disabled profile is excluded; an enabled profile with a missing credential
// must not disappear from fleet health merely because another profile can still run.
export function identityConfigurationProblems(env) {
  const root = source(env), entries = registry(root);
  if (!entries) return ['identity_configuration_invalid'];
  return Object.entries(entries).some(([id, profile]) => profile.enabled && !resolveProfile(root, id))
    ? ['identity_unavailable'] : [];
}

// Unknown/unmapped grants fail closed, including after the registry is removed. The explicit SQL
// migration preserves existing connections; runtime routing never guesses which identity they own.
export async function resolveIdentityEnvironment(env, grant, now = Date.now()) {
  if (typeof grant !== 'string' || !grant.length || grant.length > 200) return null;
  const root = source(env);
  const row = await root.DB.prepare("SELECT gi.identity_id, MAX(t.expires_at) AS expires_at FROM oauth_grant_identities gi " +
    "JOIN oauth_tokens t ON t.grant_id = gi.grant_id WHERE gi.grant_id = ? AND t.kind IN ('access','refresh') AND t.expires_at > ? GROUP BY gi.identity_id")
    .bind(grant, now).first();
  if (!row || row.expires_at <= Date.now() || (resolved.has(env) && identityId(env) !== row.identity_id)) return null;
  const profile = resolveProfile(root, row.identity_id);
  return profile ? environmentForProfile(root, profile) : null;
}

// Called only after owner authentication (or by an operator's explicit database workflow). The
// browser requesting authorization cannot create or choose this immutable mapping.
// The owner's page also names the request it showed: the write then approves that request and no other, even
// if the code came to stand for a different one in between.
export async function approveIdentity(env, pairingCode, id, now = Date.now(), requestId = null) {
  if (!resolveProfile(env, id)) return false;
  const root = source(env);
  const [, , approved] = await root.DB.batch([
    root.DB.prepare('DELETE FROM oauth_grant_identities WHERE NOT EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.grant_id = oauth_grant_identities.grant_id) ' +
      'AND NOT EXISTS (SELECT 1 FROM oauth_requests r WHERE r.id = oauth_grant_identities.grant_id) ' +
      'AND NOT EXISTS (SELECT 1 FROM oauth_spent_refresh s WHERE s.grant_id = oauth_grant_identities.grant_id)'),
    root.DB.prepare('INSERT OR IGNORE INTO oauth_grant_identities (grant_id, identity_id, approved_at) ' +
      'SELECT id, ?, ? FROM oauth_requests WHERE pairing_code = ? AND approved = 0 AND code_hash IS NULL AND expires_at > ? ' +
      'AND (? IS NULL OR id = ?) AND (SELECT count(*) FROM oauth_grant_identities) < ?')
      .bind(id, now, pairingCode, now, requestId, requestId, MAX_GRANTS),
    root.DB.prepare('UPDATE oauth_requests SET approved = 1 WHERE pairing_code = ? AND approved = 0 AND code_hash IS NULL AND expires_at > ? ' +
      'AND (? IS NULL OR id = ?) ' +
      'AND EXISTS (SELECT 1 FROM oauth_grant_identities gi WHERE gi.grant_id = oauth_requests.id AND gi.identity_id = ?)')
      .bind(pairingCode, now, requestId, requestId, id),
  ]);
  return approved.meta.changes === 1;
}
