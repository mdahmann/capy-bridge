// What the qualified API description may and may not change about the tools. The description itself is not in
// this repository; these tests run against the contract generated from it and against this project's own policy.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { environment } from './d1.mjs';
import { fakeCapy, rpc, tokens } from './helpers.mjs';
import { OPTIONAL_WRITES } from '../src/capytools.mjs';

const PLAIN_SHAPE = '2acad947b834b3184ee59aebd701a1630cf47cc10979b3425457f8572a7d2a71';
const WRITER_SHAPE = '6dfed481156154ba5f0fffca28e3bfcc90ec9419177394a8e49d8e1ebf13d0b7';
const ALL_SHAPE = '1bc22bdedb91d5ef7e3899ff281406a6d9348081680a5ca915d1bcf7d4290d26';
const sha = value => createHash('sha256').update(value).digest('hex');
async function connected(t, settings = {}) {
  const env = { ...environment(), ...settings }, access = (await tokens(env)).body.access_token, { capy } = fakeCapy(t), sent = [];
  capy.reply = request => { sent.push(request); return Response.json({ items: [], cursor: null }); };
  return { sent, tools: async () => (await rpc(env, access, 'tools/list')).body.result.tools,
    call: async (name, args) => (await rpc(env, access, 'tools/call', { name, arguments: args })).body };
}
const refusal = body => body.error ? ['protocol', body.error.code] : body.result?.isError ? ['tool', body.result.structuredContent.error.code] : ['accepted'];
// The shape of every tool that matters for what a caller may do: its name, each input field, which are required,
// and whether it is marked read-only. Validator details and wording are left out on purpose.
const shape = tools => sha(JSON.stringify(tools.map(tool => [tool.name, Object.keys(tool.inputSchema.properties ?? {}).sort(), [...(tool.inputSchema.required ?? [])].sort(), tool.annotations.readOnlyHint])
  .sort((a, b) => a[0].localeCompare(b[0]))));

test('the tools, their fields and their required fields are exactly the reviewed set, with and without the optional writes', async t => {
  const writes = { CAPY_OPTIONAL_WRITES: OPTIONAL_WRITES.join(',') };
  const plain = await (await connected(t)).tools(), writer = await (await connected(t, writes)).tools();
  const all = await (await connected(t, { ...writes, CAPY_EXECUTION_TARGETS_ENABLED: 'true' })).tools();
  assert.deepEqual([plain.length, writer.length, all.length], [70, 75, 76]);
  // Pinned from the reviewed catalogue. A new field on any existing tool, a field that stops being required, or a
  // tool that appears or disappears changes these, and has to be reviewed before the pin moves.
  assert.deepEqual([shape(plain), shape(writer), shape(all)], [PLAIN_SHAPE, WRITER_SHAPE, ALL_SHAPE]);
});

test('project scope is this project\'s own rule: threads cannot be listed or created without a project', async t => {
  const w = await connected(t);
  const tools = Object.fromEntries((await w.tools()).map(tool => [tool.name, tool.inputSchema]));
  assert.ok(tools.capy_threads_list.required.includes('projectId'));
  assert.ok(tools.capy_thread_create.required.includes('projectId'));
  assert.ok('captainId' in tools.capy_thread_create.properties);
  assert.notDeepEqual(refusal(await w.call('capy_threads_list', {})), ['accepted']);
  assert.notDeepEqual(refusal(await w.call('capy_thread_create', { requestId: 'request-1', message: 'hello' })), ['accepted']);
  assert.notDeepEqual(refusal(await w.call('capy_thread_create', { requestId: 'request-1', message: 'hello', captainId: 'captain_1' })), ['accepted']);
  assert.equal(w.sent.length, 0);
  assert.deepEqual(refusal(await w.call('capy_threads_list', { projectId: 'project_1' })), ['accepted']);
  assert.equal(w.sent.length, 1);
  assert.match(w.sent[0].search, /projectId=project_1/);
});

// The exhaustive denied-operation and optional-write behavior is exercised in capytools.test.mjs.
test('the reviewed field policy remains pinned', () => {
  const rows = readFileSync(new URL('../contracts/field-policy.csv', import.meta.url), 'utf8').trim().split('\n').slice(1);
  assert.deepEqual(rows, ['threads.list,projectId,require', 'threads.create,projectId,require', 'automations.create,dock,deny']);
});

test('optional write grants alone and unrecognized execution settings never enable target selection', async t => {
  for (const setting of [undefined, 'false', 'TRUE', true]) {
    const w = await connected(t, { CAPY_OPTIONAL_WRITES: OPTIONAL_WRITES.join(','), CAPY_EXECUTION_TARGETS_ENABLED: setting });
    const tools = await w.tools();
    assert.ok(!tools.some(tool => tool.name === 'capy_docks_list'));
    assert.notDeepEqual(refusal(await w.call('capy_docks_list', {})), ['accepted']);
    for (const { inputSchema } of tools) {
      assert.ok(!('dock' in inputSchema.properties) && !('device' in inputSchema.properties));
    }
    assert.deepEqual(refusal(await w.call('capy_automation_update', { automationId: 'automation_1', name: 'Edit', dock: 'dock_1' })), ['tool', 'invalid_arguments']);
    assert.equal(w.sent.length, 0);
  }
});
