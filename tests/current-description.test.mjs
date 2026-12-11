// What the qualified API description may and may not change about the tools. The description itself is not in
// this repository; these tests run against the contract generated from it and against this project's own policy.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { environment } from './d1.mjs';
import { fakeCapy, rpc, tokens } from './helpers.mjs';
import { OPTIONAL_WRITES } from '../src/capytools.mjs';

const PLAIN_SHAPE = 'f64cdae1acf91a66c753fc348ca85f296d4597c3850d9de21286cceb55bd31cd', ALL_SHAPE = '45e5dc897951043e167f9f1b548e9905d447cedb49503f342371efdf5663924c';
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
  const plain = await (await connected(t)).tools(), all = await (await connected(t, { CAPY_OPTIONAL_WRITES: OPTIONAL_WRITES.join(',') })).tools();
  assert.deepEqual([plain.length, all.length], [70, 75]);
  // Pinned from the reviewed catalogue. A new field on any existing tool, a field that stops being required, or a
  // tool that appears or disappears changes these, and has to be reviewed before the pin moves.
  assert.deepEqual([shape(plain), shape(all)], [PLAIN_SHAPE, ALL_SHAPE]);
});

test('project scope is this project\'s own rule: threads cannot be listed or created without a project', async t => {
  const w = await connected(t);
  const tools = Object.fromEntries((await w.tools()).map(tool => [tool.name, tool.inputSchema]));
  assert.ok(tools.capy_threads_list.required.includes('projectId'));
  assert.ok(tools.capy_thread_create.required.includes('projectId'));
  assert.equal('captainId' in tools.capy_thread_create.properties, false);
  assert.notDeepEqual(refusal(await w.call('capy_threads_list', {})), ['accepted']);
  assert.notDeepEqual(refusal(await w.call('capy_thread_create', { requestId: 'request-1', message: 'hello' })), ['accepted']);
  assert.notDeepEqual(refusal(await w.call('capy_thread_create', { requestId: 'request-1', projectId: 'project_1', message: 'hello', captainId: 'captain_1' })), ['accepted']);
  assert.equal(w.sent.length, 0);
  assert.deepEqual(refusal(await w.call('capy_threads_list', { projectId: 'project_1' })), ['accepted']);
  assert.equal(w.sent.length, 1);
  assert.match(w.sent[0].search, /projectId=project_1/);
});

test('operations the description added are not offered by being published', async t => {
  const w = await connected(t), names = (await w.tools()).map(tool => tool.name);
  for (const name of ['capy_automation_trigger', 'capy_automation_webhook_rotate', 'capy_thread_project_attach', 'capy_thread_project_detach', ...OPTIONAL_WRITES]) {
    assert.equal(names.includes(name), false, name);
    assert.notDeepEqual(refusal(await w.call(name, {})), ['accepted'], name);
  }
  assert.equal(w.sent.length, 0);
  const rows = readFileSync(new URL('../contracts/field-policy.csv', import.meta.url), 'utf8').trim().split('\n').slice(1);
  assert.deepEqual(rows, ['threads.list,projectId,require', 'threads.create,projectId,require', 'threads.create,captainId,deny',
    'threads.create,dock,deny', 'automations.create,dock,deny', 'automations.update,dock,deny']);
});

test('the operation that lists docks is not offered, and where work runs cannot be chosen through any tool', async t => {
  for (const settings of [{}, { CAPY_OPTIONAL_WRITES: OPTIONAL_WRITES.join(',') }]) {
    const w = await connected(t, settings), tools = await w.tools();
    assert.equal(tools.some(tool => /dock/i.test(tool.name)), false);
    assert.deepEqual(tools.filter(tool => Object.keys(tool.inputSchema.properties ?? {}).some(field => /dock/i.test(field))).map(tool => tool.name), []);
    assert.notDeepEqual(refusal(await w.call('capy_docks_list', {})), ['accepted']);
    assert.notDeepEqual(refusal(await w.call('capy_thread_create', { requestId: 'request-1', projectId: 'project_1', message: 'hello', dock: 'dock_1' })), ['accepted']);
    assert.equal(w.sent.length, 0);
    assert.deepEqual(refusal(await w.call('capy_thread_create', { requestId: 'request-1', projectId: 'project_1', message: 'hello' })), ['accepted']);
    assert.equal(w.sent.length, 1);
  }
});
