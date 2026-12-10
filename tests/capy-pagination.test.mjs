import test from 'node:test';
import assert from 'node:assert/strict';
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/server/validators/cf-worker';
import { capyTools, OPTIONAL_WRITES, OPERATIONS } from '../src/capytools.mjs';
import { environment } from './d1.mjs';
import { rpc, tokens } from './helpers.mjs';

const names = ['capy_captains_list', 'capy_issue_labels'];
const tool = name => capyTools.find(t => t.name === name);
function fake(t, answer = () => ({ items: [], cursor: null })) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url: String(url), method: init.method, body: init.body, authorization: init.headers.Authorization });
    return Response.json(answer(new URL(url)));
  });
  return calls;
}

test('paged reads preserve zero-argument requests and keep response continuation fields', async t => {
  const env = environment(), answer = { items: [], cursor: '0:next', total: 125 }, calls = fake(t, () => answer);
  for (const name of names) {
    assert.deepEqual((await tool(name).run(env, {})).structuredContent, answer);
    assert.deepEqual(tool(name).inputSchema.required, []);
    assert.equal(tool(name).annotations.readOnlyHint, true);
    assert.equal(tool(name).annotations.destructiveHint, false);
  }
  assert.deepEqual(calls, [
    { url: 'https://api.capy.ai/api/v1/captains', method: 'GET', body: undefined, authorization: 'Bearer capy_test' },
    { url: 'https://api.capy.ai/api/v1/issue-labels', method: 'GET', body: undefined, authorization: 'Bearer capy_test' },
  ]);
});

test('captain continuation works through authenticated MCP with an exact bounded query', async t => {
  const env = environment(), access = (await tokens(env)).body.access_token;
  const cursor = '1796500000000:jam_captain_2';
  const calls = fake(t, url => url.searchParams.has('cursor') ? { items: [{ id: 'jam_last' }], cursor: null }
    : { items: [{ id: 'jam_first' }], cursor });
  const first = (await rpc(env, access, 'tools/call', { name: names[0], arguments: { limit: 25 } })).body.result.structuredContent;
  const last = (await rpc(env, access, 'tools/call', { name: names[0], arguments: { limit: 25, cursor: first.cursor } })).body.result.structuredContent;
  assert.equal(first.cursor, cursor);
  assert.equal(last.cursor, null);
  assert.equal(last.items[0].id, 'jam_last');
  assert.deepEqual(calls.map(c => c.url), [
    'https://api.capy.ai/api/v1/captains?limit=25',
    'https://api.capy.ai/api/v1/captains?limit=25&cursor=1796500000000%3Ajam_captain_2',
  ]);
});

test('label search and opaque cursor values are encoded as query data', async t => {
  const env = environment(), calls = fake(t);
  const args = { search: 'Bug & fix', limit: 50, cursor: 'label/with:opaque+cursor' };
  assert.equal((await tool(names[1]).run(env, args)).isError, undefined);
  assert.equal(calls[0].url, 'https://api.capy.ai/api/v1/issue-labels?search=Bug+%26+fix&limit=50&cursor=label%2Fwith%3Aopaque%2Bcursor');
  assert.equal(calls[0].body, undefined);
  assert.deepEqual(args, { search: 'Bug & fix', limit: 50, cursor: 'label/with:opaque+cursor' });
});

test('invalid page inputs fail schema and direct execution before any outbound request', async t => {
  const env = environment(), calls = fake(t), validator = new CfWorkerJsonSchemaValidator();
  for (const name of names) {
    const definition = tool(name), validate = validator.getValidator(definition.inputSchema);
    for (const invalid of [{ limit: 0 }, { limit: 51 }, { limit: 1.5 }, { limit: '10' }, { limit: null },
      { cursor: '' }, { cursor: 1 }, { cursor: ['0:next'] }, { cursor: '0:' + 'x'.repeat(2048) }]) {
      assert.equal(validate(invalid).valid, false, name + ' schema ' + JSON.stringify(invalid).slice(0,100));
      assert.equal((await definition.run(env, invalid)).structuredContent.error.code, 'invalid_arguments');
    }
  }
  for (const invalid of [{ cursor: 'missing_timestamp' }, { cursor: '1234567890123456:too-long' }, { cursor: '1:' }, { cursor: '1:bad\ncursor' }]) {
    assert.equal((await tool(names[0]).run(env, invalid)).structuredContent.error.code, 'invalid_arguments');
  }
  for (const invalid of [{ search: 'x'.repeat(65) }, { search: ['bug'] }, { search: 1 }]) {
    assert.equal((await tool(names[1]).run(env, invalid)).structuredContent.error.code, 'invalid_arguments');
  }
  assert.equal(calls.length, 0);
});

test('MCP rejects unsupported arguments, and read updates do not widen write or project policy', async t => {
  const env = environment(), access = (await tokens(env)).body.access_token, calls = fake(t);
  for (const [name,args] of [[names[0], { projectId: 'project_other' }], [names[1], { search: 'x'.repeat(65) }], [names[0], { limit: 51 }]]) {
    const response = await rpc(env, access, 'tools/call', { name, arguments: args });
    assert.equal(response.body.result.structuredContent.error.code, 'invalid_arguments');
  }
  assert.equal((await tool(names[0]).run(env, { projectId: 'project_other' })).structuredContent.error.code, 'field_not_permitted');
  assert.equal(calls.length, 0);
  assert.equal(OPERATIONS.size, 61);
  assert.deepEqual(OPTIONAL_WRITES, ['capy_automation_update', 'capy_automation_run_cancel', 'capy_captain_crew_add', 'capy_captain_crew_remove', 'capy_review_update_finding_statuses', 'capy_review_start']);
  for (const name of ['capy_thread_create', 'capy_threads_list']) assert.ok(tool(name).inputSchema.required.includes('projectId'));
  assert.equal(capyTools.some(t => t.name === 'capy_automation_trigger'), false);
});
