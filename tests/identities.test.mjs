import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { environment } from './d1.mjs';
import { call, ORIGIN, REDIRECT, signIn } from './helpers.mjs';
import { allIdentityEnvironments, approveIdentity, identityEnabled, identityId, projectAllowed,
  resolveIdentityEnvironment, resolveProfile } from '../src/identities.mjs';
import { grantOf } from '../src/oauth.mjs';
import { profileTools } from '../src/profile.mjs';
import { sha256hex } from '../src/crypto.mjs';

const HARBOR = 'project_01EXAMPLE00000000000000001', LAGOON = 'project_01EXAMPLE00000000000000002';
const schema = readFileSync(new URL('../identities-schema.sql', import.meta.url), 'utf8');
const profiles = env => ({
  legacy: { name: 'Tundra', credential_binding: 'CAPY_API_KEY', actor_id: env.ACTOR_ID, target: env.TARGET, project_ids: '*', enabled: true },
  tundra_crew: { name: 'Tundra Crew', credential_binding: 'CAPY_TUNDRA_CREW_API_KEY', actor_id: 'user_tundra_crew', target: 'tundra', project_ids: '*', enabled: true },
  kiwi: { name: 'Kiwi', credential_binding: 'CAPY_KIWI_API_KEY', actor_id: 'user_kiwi', target: 'kiwi', project_ids: [HARBOR, LAGOON], enabled: true },
  kiwi_crew: { name: 'Kiwi Crew', credential_binding: 'CAPY_KIWI_CREW_API_KEY', actor_id: 'user_kiwi_crew', target: 'kiwi', project_ids: [HARBOR, LAGOON], enabled: true },
});
function configured() {
  const env = { ...environment(), CAPY_TUNDRA_CREW_API_KEY: 'crew_tundra_test', CAPY_KIWI_API_KEY: 'kiwi_test',
    CAPY_KIWI_CREW_API_KEY: 'crew_kiwi_test', CAPY_USAGE_ENABLED: 'true', CAPY_USAGE_SCOPE_JSON: '{"mode":"fleet"}',
    BRIDGE_PROFILE_ENABLED: 'true', OWNERSHIP_NAMESPACE: 'same_organization' };
  env.DB.raw.exec(schema);
  env.BRIDGE_IDENTITIES_JSON = JSON.stringify(profiles(env));
  return env;
}
function seed(env, grant, id = 'legacy', expires = Date.now() + 60_000) {
  env.DB.raw.prepare('INSERT INTO oauth_tokens (hash,kind,client_id,grant_id,created_at,expires_at) VALUES (?,\'refresh\',\'client_test\',?,1,?)').run('hash_' + grant, grant, expires);
  if (id !== null) env.DB.raw.prepare('INSERT INTO oauth_grant_identities (grant_id,identity_id,approved_at) VALUES (?,?,1)').run(grant, id);
}
const change = (env, mutate) => { const entries = JSON.parse(env.BRIDGE_IDENTITIES_JSON); mutate(entries); env.BRIDGE_IDENTITIES_JSON = JSON.stringify(entries); };
async function approvedCode(env, identity = 'legacy') {
  const request = await signIn(env);
  assert.equal(await approveIdentity(env, request.pairing, identity), true);
  const response = await call(env, '/authorize/continue?request=' + request.request, { headers: { Cookie: request.cookie } });
  assert.equal(response.status, 302);
  return { ...request, code: new URL(response.headers.get('Location')).searchParams.get('code') };
}
const exchange = (env, s, extra = {}) => call(env, '/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code',
  code: s.code, code_verifier: s.verifier, client_id: s.clientId, redirect_uri: REDIRECT, ...extra }) });
const refresh = (env, s, body, extra = {}) => call(env, '/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token',
  refresh_token: body.refresh_token, client_id: s.clientId, ...extra }) });

test('one shared database resolves four distinct profiles with only the selected Capy credential', async () => {
  const env = configured();
  for (const id of Object.keys(profiles(env))) seed(env, 'grant_' + id, id);
  const envs = allIdentityEnvironments(env);
  assert.deepEqual(envs.map(identityId), ['legacy', 'tundra_crew', 'kiwi', 'kiwi_crew']);
  for (const selected of envs) {
    assert.equal(selected.DB, env.DB);
    assert.equal(identityEnabled(selected), true);
    assert.equal(selected.OWNERSHIP_NAMESPACE, 'same_organization');
    assert.equal(selected.OWNERSHIP_IDENTITY_ID, identityId(selected));
    for (const binding of ['CAPY_TUNDRA_CREW_API_KEY', 'CAPY_KIWI_API_KEY', 'CAPY_KIWI_CREW_API_KEY']) assert.equal(selected[binding], undefined);
    const connection = await resolveIdentityEnvironment(env, 'grant_' + identityId(selected));
    assert.equal(connection.CAPY_API_KEY, selected.CAPY_API_KEY);
    assert.equal(connection.ACTOR_ID, selected.ACTOR_ID);
    assert.equal(connection.IDENTITY_ID, identityId(selected));
  }
  assert.equal(env.CAPY_KIWI_API_KEY, 'kiwi_test', 'source credentials are not mutated');
  assert.equal(identityEnabled(env), false, 'the configured base environment cannot be used as an implicit selected profile');
});

test('project restrictions and usage scope follow owner configuration and cannot be widened by a caller', async () => {
  const env = configured(); seed(env, 'kiwi', 'kiwi_crew'); seed(env, 'tundra', 'tundra_crew');
  const kiwi = await resolveIdentityEnvironment(env, 'kiwi'), tundra = await resolveIdentityEnvironment(env, 'tundra');
  assert.deepEqual(kiwi.CAPY_PROJECT_IDS, [HARBOR, LAGOON]);
  assert.equal(Object.isFrozen(kiwi.CAPY_PROJECT_IDS), true);
  assert.deepEqual(JSON.parse(kiwi.CAPY_USAGE_SCOPE_JSON), { mode: 'projects', projectIds: [HARBOR, LAGOON] });
  assert.equal(projectAllowed(kiwi, HARBOR), true);
  assert.equal(projectAllowed(kiwi, LAGOON), true);
  assert.equal(projectAllowed(kiwi, 'project_other'), false);
  assert.equal(projectAllowed(kiwi, ''), false);
  assert.equal(projectAllowed(tundra, 'project_other'), true);
  kiwi.CAPY_PROJECT_IDS = '*';
  assert.equal(identityEnabled(kiwi), false);
  assert.equal(projectAllowed(kiwi, 'project_other'), false);
});

test('unknown, unmapped, expired and revoked grants never acquire a profile', async () => {
  const env = configured(); seed(env, 'unmapped', null); seed(env, 'unknown', 'missing'); seed(env, 'expired', 'kiwi', Date.now() - 1);
  for (const grant of ['absent', 'unmapped', 'unknown', 'expired', '', null]) assert.equal(await resolveIdentityEnvironment(env, grant), null, grant);
  seed(env, 'live', 'kiwi');
  assert.equal((await resolveIdentityEnvironment(env, 'live')).IDENTITY_ID, 'kiwi');
  env.DB.raw.prepare('DELETE FROM oauth_tokens WHERE grant_id=?').run('live');
  assert.equal(await resolveIdentityEnvironment(env, 'live'), null);
  delete env.BRIDGE_IDENTITIES_JSON;
  assert.equal(await resolveIdentityEnvironment(env, 'unmapped'), null, 'removing the registry does not turn an unknown grant into legacy');
  assert.equal(await resolveIdentityEnvironment(env, 'unknown'), null);
});

test('a resolved environment cannot be reused to resolve another identity grant', async () => {
  const env = configured(); seed(env, 'left', 'legacy'); seed(env, 'right', 'kiwi');
  const left = await resolveIdentityEnvironment(env, 'left');
  assert.equal(await resolveIdentityEnvironment(left, 'right'), null);
  assert.equal((await resolveIdentityEnvironment(left, 'left')).IDENTITY_ID, 'legacy');
  assert.equal(identityEnabled({ ...left, IDENTITY_ID: 'kiwi', CAPY_API_KEY: 'kiwi_test' }), false, 'copying properties cannot create trusted resolved context');
});

test('disabled and missing-secret profiles fail closed without disabling other valid profiles', async () => {
  const env = configured(); seed(env, 'kiwi', 'kiwi'); seed(env, 'crew', 'kiwi_crew');
  change(env, entries => { entries.kiwi.enabled = false; });
  delete env.CAPY_KIWI_CREW_API_KEY;
  assert.equal(resolveProfile(env, 'kiwi'), null);
  assert.equal(await resolveIdentityEnvironment(env, 'kiwi'), null);
  assert.equal(await resolveIdentityEnvironment(env, 'crew'), null);
  assert.deepEqual(allIdentityEnvironments(env).map(identityId), ['legacy', 'tundra_crew']);
});

test('malformed or overly broad registry entries fail closed', () => {
  const cases = [null, '', '[]', '{}', 'not-json', 'x'.repeat(16385)];
  for (const value of cases) { const env = configured(); env.BRIDGE_IDENTITIES_JSON = value; assert.deepEqual(allIdentityEnvironments(env), [], String(value).slice(0, 20)); }
  const mutations = [
    entries => { entries.kiwi.project_ids = []; },
    entries => { entries.kiwi.project_ids = [HARBOR, HARBOR]; },
    entries => { entries.kiwi.project_ids = ['*']; },
    entries => { entries.kiwi.project_ids = Array.from({ length: 17 }, (_, i) => 'project_' + i); },
    entries => { entries.kiwi.project_ids = null; },
    entries => { entries.kiwi.projects = '*'; },
    entries => { entries.kiwi.enabled = 'true'; },
    entries => { delete entries.kiwi.enabled; },
    entries => { entries.kiwi.actor_id = ''; },
    entries => { entries.kiwi.actor_id = 42; },
    entries => { entries.kiwi.actor_id = ['user_kiwi']; },
    entries => { entries.kiwi.credential_binding = 'not a binding'; },
    entries => { entries.kiwi.credential_binding = ['CAPY_API_KEY']; },
    entries => { entries.kiwi.credential_binding = 'DB'; },
    entries => { entries.kiwi.credential_binding = 'SUBSCRIPTION_ENCRYPTION_KEY'; },
    entries => { entries.kiwi.target = 'External'; },
    entries => { entries.kiwi.target = ''; },
    entries => { entries.kiwi.target = 'two words'; },
    entries => { entries.kiwi.target = 'a'.repeat(33); },
    entries => { entries.kiwi.target = ['kiwi']; },
    entries => { delete entries.kiwi.target; },
    entries => { entries.kiwi.name = 'Bad\nname'; },
    entries => { entries['bad-id'] = entries.kiwi; },
    entries => { for (let i = 0; i < 8; i++) entries['extra_' + i] = entries.kiwi; },
  ];
  for (const mutate of mutations) { const env = configured(); change(env, mutate); assert.deepEqual(allIdentityEnvironments(env), []); }
  assert.equal(resolveProfile(configured(), ['kiwi']), null);
  assert.equal(identityEnabled({ ...environment(), IDENTITY_ID: 'bad-id' }), false);
});

test('the final identity fence observes disabling, credential rotation and scope changes after resolution', async () => {
  const mutations = [env => change(env, e => { e.kiwi.enabled = false; }), env => { delete env.CAPY_KIWI_API_KEY; },
    env => { env.CAPY_KIWI_API_KEY = 'rotated_test'; }, env => change(env, e => { e.kiwi.project_ids = [HARBOR]; }),
    env => change(env, e => { e.kiwi.actor_id = 'user_other'; }), env => { delete env.BRIDGE_IDENTITIES_JSON; }];
  for (const mutate of mutations) {
    const env = configured(); seed(env, 'test', 'kiwi'); const selected = await resolveIdentityEnvironment(env, 'test');
    assert.equal(identityEnabled(selected), true); mutate(env); assert.equal(identityEnabled(selected), false);
    assert.equal(projectAllowed(selected, HARBOR), false);
  }
});

test('profile disable while the database lookup is pending cannot return a usable selected environment', async () => {
  const env = configured(); seed(env, 'test', 'kiwi');
  const prepare = env.DB.prepare;
  env.DB.prepare = sql => {
    const statement = prepare(sql), bind = statement.bind;
    statement.bind = (...args) => {
      const bound = bind(...args), first = bound.first;
      bound.first = async () => { const row = await first(); change(env, e => { e.kiwi.enabled = false; }); return row; };
      return bound;
    };
    return statement;
  };
  assert.equal(await resolveIdentityEnvironment(env, 'test'), null);
});

test('migration preserves old approved connections as legacy and cannot overwrite an existing selection', () => {
  const env = configured();
  seed(env, 'migrated', null); seed(env, 'chosen', 'kiwi');
  env.DB.raw.prepare('INSERT INTO oauth_requests (id,browser_hash,pairing_code,client_id,redirect_uri,code_challenge,approved,created_at,expires_at) VALUES (?,?,?,?,?,?,1,1,?)')
    .run('old_pending', 'browser_hash', 'ABCDEFGH', 'client_test', REDIRECT, 'challenge', Date.now() + 60_000);
  env.DB.raw.exec(schema);
  assert.deepEqual(env.DB.raw.prepare('SELECT grant_id,identity_id FROM oauth_grant_identities ORDER BY grant_id').all().map(r => ({ ...r })),
    [{ grant_id: 'chosen', identity_id: 'kiwi' }, { grant_id: 'migrated', identity_id: 'legacy' }, { grant_id: 'old_pending', identity_id: 'legacy' }]);
  assert.throws(() => env.DB.raw.prepare('UPDATE oauth_grant_identities SET identity_id=? WHERE grant_id=?').run('tundra_crew', 'chosen'), /grant_identity_immutable/);
  assert.throws(() => env.DB.raw.prepare('UPDATE oauth_grant_identities SET grant_id=? WHERE grant_id=?').run('another', 'chosen'), /grant_identity_immutable/);
});

test('owner approval atomically chooses one immutable profile when approvals race', async () => {
  const env = configured(), request = await signIn(env);
  const results = await Promise.all([approveIdentity(env, request.pairing, 'kiwi'), approveIdentity(env, request.pairing, 'tundra_crew')]);
  assert.deepEqual(results, [true, false]);
  assert.equal(env.DB.raw.prepare('SELECT identity_id FROM oauth_grant_identities WHERE grant_id=?').get(request.request).identity_id, 'kiwi');
  assert.equal(await approveIdentity(env, request.pairing, 'legacy'), false);
});

test('an approval that names a request approves only that request, in the write itself', async () => {
  const env = configured(), request = await signIn(env), other = await signIn(env, 'w'.repeat(50));
  const state = () => [env.DB.raw.prepare('SELECT count(*) n FROM oauth_requests WHERE approved = 1').get().n, env.DB.raw.prepare('SELECT count(*) n FROM oauth_grant_identities').get().n];
  for (const wrong of [other.request, 'x'.repeat(24), '']) {
    assert.equal(await approveIdentity(env, request.pairing, 'kiwi', Date.now(), wrong), false);
    assert.deepEqual(state(), [0, 0], 'neither the binding nor the approval is written');
  }
  assert.equal(await approveIdentity(env, request.pairing, 'kiwi', Date.now(), request.request), true);
  assert.deepEqual(state(), [1, 1]);
  assert.equal(env.DB.raw.prepare('SELECT approved FROM oauth_requests WHERE id=?').get(other.request).approved, 0);
});

test('approval failure rolls back identity binding and approval together', async () => {
  const env = configured(), request = await signIn(env);
  env.DB.raw.exec("CREATE TRIGGER fail_approval BEFORE UPDATE OF approved ON oauth_requests BEGIN SELECT RAISE(ABORT,'approval_failed'); END");
  await assert.rejects(approveIdentity(env, request.pairing, 'kiwi'), /approval_failed/);
  assert.equal(env.DB.raw.prepare('SELECT approved FROM oauth_requests WHERE id=?').get(request.request).approved, 0);
  assert.equal(env.DB.raw.prepare('SELECT count(*) n FROM oauth_grant_identities').get().n, 0);
});

test('identity storage is capped without evicting active connections', async () => {
  const env = configured(), request = await signIn(env);
  env.DB.raw.exec('BEGIN');
  for (let i = 0; i < 4096; i++) seed(env, 'grant_' + i);
  env.DB.raw.exec('COMMIT');
  assert.equal(await approveIdentity(env, request.pairing, 'kiwi'), false);
  assert.equal(env.DB.raw.prepare('SELECT count(*) n FROM oauth_grant_identities').get().n, 4096);
  env.DB.raw.prepare('DELETE FROM oauth_tokens WHERE grant_id=?').run('grant_1');
  assert.equal(await approveIdentity(env, request.pairing, 'kiwi'), true, 'an orphaned binding makes room; active bindings are not evicted');
  assert.equal(env.DB.raw.prepare('SELECT count(*) n FROM oauth_grant_identities').get().n, 4096);
});

test('code exchange and refresh preserve the approved identity despite caller profile arguments', async () => {
  const env = configured(), s = await approvedCode(env, 'kiwi_crew');
  const issued = await exchange(env, s, { identity_id: 'tundra_crew', actor_id: 'user_tundra_crew', profile: 'legacy' });
  assert.equal(issued.status, 200); const body = await issued.json();
  const grant = await grantOf(new Request(ORIGIN + '/mcp', { headers: { Authorization: 'Bearer ' + body.access_token, 'X-Identity': 'legacy' } }), env);
  assert.equal(grant, s.request);
  assert.equal((await resolveIdentityEnvironment(env, grant)).IDENTITY_ID, 'kiwi_crew');
  const renewed = await refresh(env, s, body, { identity_id: 'legacy', target: 'tundra' });
  assert.equal(renewed.status, 200);
  assert.equal(env.DB.raw.prepare('SELECT identity_id FROM oauth_grant_identities WHERE grant_id=?').get(grant).identity_id, 'kiwi_crew');
  const next = await renewed.json();
  assert.equal(await grantOf(new Request(ORIGIN + '/mcp', { headers: { Authorization: 'Bearer ' + next.access_token } }), env), grant);
});

test('a disabled profile cannot redeem a code, use access credentials or refresh', async () => {
  const env = configured(), s = await approvedCode(env, 'kiwi');
  change(env, entries => { entries.kiwi.enabled = false; });
  assert.equal((await exchange(env, s)).status, 400);
  change(env, entries => { entries.kiwi.enabled = true; });
  assert.equal((await exchange(env, s)).status, 400, 'the code presented while disabled is spent');
  const other = await approvedCode(env, 'kiwi'), body = await (await exchange(env, other)).json();
  change(env, entries => { entries.kiwi.enabled = false; });
  assert.equal(await grantOf(new Request(ORIGIN + '/mcp', { headers: { Authorization: 'Bearer ' + body.access_token } }), env), null);
  assert.equal((await refresh(env, other, body)).status, 400);
  assert.ok(env.DB.raw.prepare('SELECT count(*) n FROM oauth_tokens WHERE grant_id=?').get(other.request).n > 0, 'policy disable is checked without relying on token deletion');
});

test('missing identity binding cannot be healed by the caller during code exchange or refresh', async () => {
  const env = configured(), s = await approvedCode(env, 'kiwi');
  env.DB.raw.prepare('DELETE FROM oauth_grant_identities WHERE grant_id=?').run(s.request);
  assert.equal((await exchange(env, s, { identity_id: 'legacy' })).status, 400);
  const other = await approvedCode(env, 'kiwi'), body = await (await exchange(env, other)).json();
  env.DB.raw.prepare('DELETE FROM oauth_grant_identities WHERE grant_id=?').run(other.request);
  assert.equal((await refresh(env, other, body, { identity_id: 'legacy' })).status, 400);
  assert.equal(env.DB.raw.prepare('SELECT count(*) n FROM oauth_grant_identities').get().n, 0);
});

test('the token transaction rechecks the exact mapping after preflight', async () => {
  const env = configured(), s = await approvedCode(env, 'kiwi');
  const batch = env.DB.batch;
  env.DB.batch = async statements => { env.DB.raw.prepare('DELETE FROM oauth_grant_identities WHERE grant_id=?').run(s.request); return batch(statements); };
  assert.equal((await exchange(env, s)).status, 400);
  env.DB.batch = batch;
  const next = await approvedCode(env, 'kiwi'), body = await (await exchange(env, next)).json();
  env.DB.batch = async statements => { env.DB.raw.prepare('DELETE FROM oauth_grant_identities WHERE grant_id=?').run(next.request); return batch(statements); };
  assert.equal((await refresh(env, next, body)).status, 400);
  assert.equal(env.DB.raw.prepare("SELECT count(*) n FROM oauth_tokens WHERE grant_id=? AND kind='access'").get(next.request).n, 1, 'a failed refresh leaves its old access row alone, but it cannot authenticate without its binding');
});

test('identity-aware refresh retains same-client replay revocation and isolates another grant', async () => {
  const env = configured(), first = await approvedCode(env, 'kiwi'), other = await approvedCode(env, 'tundra_crew');
  const body = await (await exchange(env, first)).json(), otherBody = await (await exchange(env, other)).json();
  const results = await Promise.all([refresh(env, first, body), refresh(env, first, body)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 400]);
  assert.equal(env.DB.raw.prepare('SELECT count(*) n FROM oauth_tokens WHERE grant_id=?').get(first.request).n, 0);
  assert.equal(await grantOf(new Request(ORIGIN + '/mcp', { headers: { Authorization: 'Bearer ' + otherBody.access_token } }), env), other.request);
});

function expireWhileHashing(t, target, start, end) {
  let now = start, observed = false;
  const original = crypto.subtle.digest.bind(crypto.subtle);
  t.mock.method(Date, 'now', () => now);
  t.mock.method(crypto.subtle, 'digest', async (algorithm, bytes) => {
    if (new TextDecoder().decode(bytes) === target) { observed = true; now = end; }
    return original(algorithm, bytes);
  });
  return () => assert.equal(observed, true, 'the intended asynchronous digest was reached');
}

test('access expiry during hashing cannot authenticate using the grant’s still-live refresh token', async t => {
  const env = configured(), s = await approvedCode(env, 'kiwi'), body = await (await exchange(env, s)).json(), start = Date.now();
  env.DB.raw.prepare("UPDATE oauth_tokens SET expires_at=? WHERE grant_id=? AND kind='access'").run(start + 5, s.request);
  const observed = expireWhileHashing(t, body.access_token, start, start + 5);
  assert.equal(await grantOf(new Request(ORIGIN + '/mcp', { headers: { Authorization: 'Bearer ' + body.access_token } }), env), null);
  observed();
  assert.equal((await resolveIdentityEnvironment(env, s.request)).IDENTITY_ID, 'kiwi', 'the grant remains renewable, but its expired access credential does not authenticate');
});

test('a code expiring during PKCE verification cannot mint either token', async t => {
  const env = configured(), s = await approvedCode(env, 'kiwi'), start = Date.now();
  env.DB.raw.prepare('UPDATE oauth_requests SET expires_at=? WHERE id=?').run(start + 5, s.request);
  const observed = expireWhileHashing(t, s.verifier, start, start + 5);
  const response = await exchange(env, s);
  assert.equal(response.status, 400); assert.deepEqual(await response.json(), { error: 'invalid_grant' }); observed();
  assert.equal(env.DB.raw.prepare('SELECT count(*) n FROM oauth_tokens').get().n, 0);
});

test('refresh expiry during hashing cannot mint descendants or consume a valid access credential', async t => {
  const env = configured(), s = await approvedCode(env, 'kiwi'), body = await (await exchange(env, s)).json(), start = Date.now();
  env.DB.raw.prepare("UPDATE oauth_tokens SET expires_at=? WHERE grant_id=? AND kind='refresh'").run(start + 5, s.request);
  const observed = expireWhileHashing(t, body.refresh_token, start, start + 5);
  assert.equal((await refresh(env, s, body)).status, 400); observed();
  assert.equal(env.DB.raw.prepare("SELECT count(*) n FROM oauth_tokens WHERE grant_id=? AND kind='access'").get(s.request).n, 1);
  assert.equal(env.DB.raw.prepare('SELECT count(*) n FROM oauth_spent_refresh').get().n, 0);
});

test('an approval expiring while the browser cookie is hashed cannot issue an authorization code', async t => {
  const env = configured(), s = await signIn(env), start = Date.now();
  assert.equal(await approveIdentity(env, s.pairing, 'kiwi'), true);
  env.DB.raw.prepare('UPDATE oauth_requests SET expires_at=? WHERE id=?').run(start + 5, s.request);
  const observed = expireWhileHashing(t, s.cookie.split('=')[1], start, start + 5);
  const response = await call(env, '/authorize/continue?request=' + s.request, { headers: { Cookie: s.cookie } });
  assert.equal(response.status, 200); assert.equal(response.headers.get('Location'), null);
  assert.match(await response.text(), /Sign-in expired/); observed();
  assert.equal(env.DB.raw.prepare('SELECT code_hash FROM oauth_requests WHERE id=?').get(s.request).code_hash, null);
});

test('public profiles keep the legacy ID and distinguish aliases of the same upstream actor', async () => {
  const env = configured(); change(env, entries => { entries.kiwi.actor_id = entries.legacy.actor_id; });
  seed(env, 'left', 'legacy'); seed(env, 'right', 'kiwi');
  const legacyHash = await sha256hex(JSON.stringify(['capy', env.ACTOR_ID]));
  env.DB.raw.prepare('INSERT INTO bridge_profiles (principal,id) VALUES (?,?)').run(legacyHash, 'prf_existing');
  const left = await resolveIdentityEnvironment(env, 'left'), right = await resolveIdentityEnvironment(env, 'right');
  const leftResult = await profileTools(left)[0].run(left, {}, 'left'), rightResult = await profileTools(right)[0].run(right, {}, 'right');
  assert.equal(leftResult.structuredContent.id, 'prf_existing');
  assert.notEqual(rightResult.structuredContent.id, 'prf_existing');
  assert.equal(rightResult.structuredContent.name, 'Kiwi');
  const result = JSON.stringify(rightResult);
  for (const secret of ['kiwi_test', 'crew_kiwi_test', 'capy_test', 'user_agent', HARBOR, LAGOON]) assert.equal(result.includes(secret), false, secret);
  const wrong = await profileTools(right)[0].run(right, {}, 'left');
  assert.equal(wrong.isError, true, 'a profile cannot be read using another identity grant');
  change(env, entries => { entries.kiwi.enabled = false; });
  assert.deepEqual(profileTools(right), []);
});
