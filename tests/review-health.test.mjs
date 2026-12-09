import test from 'node:test';
import assert from 'node:assert/strict';
import { identityEnvironment, connection } from './identity-fixtures.mjs';
import { call } from './helpers.mjs';

const readHealth = async env => {
  const response = await call(env, '/health');
  return { status: response.status, body: await response.json() };
};

test('public health includes a degraded non-first identity while scoped status remains scoped', async t => {
  const env = identityEnvironment(false);
  t.after(() => env.DB.raw.close());
  env.DB.raw.prepare('INSERT INTO state(identity_id,key,value) VALUES(?,?,?)')
    .run('kiwi_crew', 'renew_by:capy.issue.activity', String(Date.now() - 1));
  const result = await readHealth(env);
  assert.equal(result.status, 503);
  assert.equal(result.body.status, 'degraded');
  assert.ok(result.body.problems.includes('subscription_lapsed'));
  const tundra = await connection(env, 'legacy');
  assert.deepEqual((await tundra.tool('bridge_status')).structuredContent.health, { status: 'ok', problems: [] });
  assert.equal(JSON.stringify(result.body).includes('kiwi_crew'), false);
  assert.equal(JSON.stringify(result.body).includes('test_kiwi_crew'), false);
});

test('enabled profiles with missing credentials degrade aggregate health', async t => {
  const env = identityEnvironment(false);
  t.after(() => env.DB.raw.close());
  delete env.KIWI_CREW_KEY;
  const result = await readHealth(env);
  assert.equal(result.status, 503);
  assert.deepEqual(result.body.problems, ['identity_unavailable']);
  const profiles = JSON.parse(env.BRIDGE_IDENTITIES_JSON);
  profiles.kiwi_crew.enabled = false;
  env.BRIDGE_IDENTITIES_JSON = JSON.stringify(profiles);
  assert.equal((await readHealth(env)).status, 200);
});

test('a failed health read for one identity cannot hide behind a healthy first identity', async t => {
  const env = identityEnvironment(false);
  t.after(() => env.DB.raw.close());
  const prepare = env.DB.prepare.bind(env.DB);
  env.DB.prepare = sql => {
    const statement = prepare(sql);
    return { ...statement, bind: (...values) => {
      const bound = statement.bind(...values);
      if (values[0] !== 'kiwi_crew') return bound;
      return { ...bound, all: async () => { throw new Error('private database detail'); } };
    } };
  };
  const result = await readHealth(env);
  assert.equal(result.status, 503);
  assert.ok(result.body.problems.includes('identity_health_unavailable'));
  assert.equal(JSON.stringify(result.body).includes('private database detail'), false);
});

test('disabled profile state does not make available profiles unhealthy', async t => {
  const env = identityEnvironment(false);
  t.after(() => env.DB.raw.close());
  const profiles = JSON.parse(env.BRIDGE_IDENTITIES_JSON);
  profiles.kiwi_crew.enabled = false;
  env.BRIDGE_IDENTITIES_JSON = JSON.stringify(profiles);
  env.DB.raw.prepare('INSERT INTO state(identity_id,key,value) VALUES(?,?,?)')
    .run('kiwi_crew', 'renew_by:capy.issue.activity', '1');
  assert.deepEqual(await readHealth(env), { status: 200, body: { service: 'capy-wake-bridge', status: 'ok', problems: [] } });
});
