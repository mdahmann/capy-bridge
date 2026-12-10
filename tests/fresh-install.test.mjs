// The documented new install, end to end on stand-ins: schema.sql alone, the example settings, one approved
// connection, tool calls. Nothing optional is set, and nothing optional is observed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../src/worker.mjs';
import { environment } from './d1.mjs';
import { call, fakeCapy, rpc, tokens } from './helpers.mjs';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const example = JSON.parse(read('wrangler.example.jsonc').split('\n').filter(line => !line.trim().startsWith('//')).join('\n'));
const OFF = ['BRIDGE_IDENTITIES_JSON', 'DOT_ROUTING_ENABLED', 'OWNERSHIP_ENABLED', 'CONTINUITY_ENABLED', 'CONTINUITY_V2_WRITES_ENABLED',
  'CREW_CONNECTION_DELEGATION_ENABLED', 'WORKSPACE_AGENTS_JSON', 'CAPY_OPTIONAL_WRITES', 'CAPY_USAGE_ENABLED', 'RESOURCE_PLANNING_ENABLED',
  'BRIDGE_PROFILE_ENABLED', 'OAUTH_CLIENTS', 'OAUTH_REDIRECT_URIS', 'CREW_RENEW_ON_SUBSCRIBE', 'IDENTITY_ID'];
// The stand-in database is built from schema.sql only, as INSTALL.md says; the settings are the example's.
const install = () => ({ DB: environment().DB, ...example.vars, CAPY_API_KEY: 'capy_test',
  SUBSCRIPTION_ENCRYPTION_KEY: Buffer.alloc(32, 3).toString('base64') });

test('the example configuration has no schedule, no callback host, no optional setting and no secret', () => {
  assert.deepEqual(Object.keys(example).sort(), ['compatibility_date', 'd1_databases', 'main', 'name', 'vars']);
  assert.deepEqual(Object.keys(example.vars).sort(), ['ACCESS_AUD', 'ACCESS_TEAM_DOMAIN', 'ACTOR_ID', 'CALLBACK_HOSTS', 'OWNER_EMAIL', 'TARGET']);
  assert.equal(example.vars.CALLBACK_HOSTS, '');
  // The shipped example admits ChatGPT alone; naming Claude is a line the operator uncomments on purpose.
  assert.match(read('wrangler.example.jsonc'), /^\s*\/\/ "OAUTH_CLIENTS": "chatgpt,claude"$/m);
  for (const name of OFF) assert.equal(name in example.vars, false, name);
  assert.equal(example.d1_databases[0].database_id, '00000000-0000-0000-0000-000000000000');
  assert.match(read('.gitignore'), /^wrangler\.jsonc$/m);
});

test('schema.sql alone creates the whole schema on an empty database and can be run twice', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(read('schema.sql'));
  const tables = () => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map(row => row.name);
  const first = tables();
  db.exec(read('schema.sql'));
  assert.deepEqual(tables(), first);
  assert.equal(first.length, 25);
  for (const table of ['oauth_clients', 'oauth_requests', 'oauth_tokens', 'oauth_grant_identities', 'oauth_spent_refresh', 'subscriptions', 'deliveries', 'state']) assert.ok(first.includes(table), table);
  for (const table of ['crew_connection_delegations', 'crew_connection_claims']) assert.equal(first.includes(table), false, table);
});

test('a new install is healthy, refuses the unauthenticated, and serves an approved connection the v0.1 tools only', async t => {
  const env = install(), { capy } = fakeCapy(t);
  assert.deepEqual([(await call(env, '/health')).status, await (await call(env, '/health')).json()], [200, { service: 'capy-wake-bridge', status: 'ok', problems: [] }]);
  assert.equal((await rpc(env, null, 'tools/list')).status, 401);
  assert.equal((await rpc(env, 'not-a-token', 'tools/list')).status, 401);
  const access = (await tokens(env)).body.access_token;
  const names = (await rpc(env, access, 'tools/list')).body.result.tools.map(tool => tool.name);
  assert.equal(names.length, 70);
  assert.deepEqual(names.filter(name => !name.startsWith('capy_')), ['bridge_status', 'bridge_thread_watch_list', 'bridge_thread_watch_add', 'bridge_thread_watch_remove']);
  const sent = [];
  capy.reply = request => { sent.push([request.method, request.path, request.headers.Authorization]); return Response.json({ items: [], cursor: null }); };
  const listed = await rpc(env, access, 'tools/call', { name: 'capy_projects_list', arguments: {} });
  assert.equal(listed.body.result.isError ?? false, false);
  assert.deepEqual(sent, [['GET', '/api/v1/projects', 'Bearer capy_test']]);
  delete capy.reply;
  const status = (await rpc(env, access, 'tools/call', { name: 'bridge_status', arguments: {} })).body.result.structuredContent;
  assert.deepEqual([status.active_subscriptions, status.target], [0, example.vars.TARGET]);
});

test('with no callback host no subscription is accepted and nothing is posted', async t => {
  const env = install(), { seen } = fakeCapy(t), access = (await tokens(env)).body.access_token;
  const refused = await rpc(env, access, 'events/subscribe', { name: 'capy.issue.activity', arguments: { target: example.vars.TARGET, scope: ['capy:accessible-projects'] },
    delivery: { mode: 'webhook', url: 'https://connectors.api.openai.com/callbacks/abc', secret: 'whsec_' + Buffer.alloc(32, 7).toString('base64') } });
  assert.ok(refused.body.error);
  assert.equal(seen.length, 0);
  assert.equal(env.DB.raw.prepare('SELECT count(*) AS n FROM subscriptions').get().n, 0);
});

test('a scheduled run on a new install, were one configured, reads nothing from Capy and sends nothing', async t => {
  const env = install(), { seen, capy } = fakeCapy(t), waits = [];
  await tokens(env);
  capy.calls.length = 0;
  await worker.scheduled({}, env, { waitUntil: promise => waits.push(promise) });
  await Promise.all(waits);
  assert.equal(capy.calls.length, 0);
  assert.equal(seen.length, 0);
});
