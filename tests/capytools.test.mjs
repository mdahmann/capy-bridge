import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/server/validators/cf-worker';
import { environment } from './d1.mjs';
import { fakeCapy, rpc, tokens } from './helpers.mjs';
import { capyTools, MAX_UPLOAD, OPERATIONS, OPTIONAL_WRITES } from '../src/capytools.mjs';
import { projectOperationOffered } from '../src/capy-access.mjs';

const contract = JSON.parse(readFileSync(new URL('../contracts/contract.json', import.meta.url), 'utf8'));
// Written out here, not read from the source, so a change to what the agent may do has to be made twice.
const KEPT = ['attachments.download', 'attachments.list', 'captains.crew', 'captains.digest', 'captains.get', 'captains.list', 'files.upload', 'folders.file', 'folders.list',
  'folders.pin', 'folders.threads', 'folders.unfile', 'folders.unpin', 'issues.comment', 'issues.comments', 'issues.create', 'issues.createLabel', 'issues.deleteLabel',
  'issues.fileDownload', 'issues.get', 'issues.labels', 'issues.link', 'issues.list', 'issues.prefix', 'issues.relate', 'issues.relations', 'issues.states', 'issues.timeline',
  'issues.unlink', 'issues.unrelate', 'issues.update', 'issues.updateLabel', 'messages.cancel', 'messages.interrupt', 'messages.list', 'messages.send', 'messages.sendNow',
  'messages.versions', 'projects.get', 'projects.list', 'reviews.round', 'subagents.get', 'subagents.list', 'subagents.messages', 'tasks.get', 'tasks.list', 'tasks.messages',
  'threads.archive', 'threads.create', 'threads.get', 'threads.join', 'threads.leave', 'threads.list', 'threads.read', 'threads.regenerateTitle', 'threads.rename',
  'threads.subscribe', 'threads.unarchive', 'threads.unread', 'threads.unsubscribe', 'users.list'];
const WRITES = ['files.upload', 'folders.file', 'folders.pin', 'folders.unfile', 'folders.unpin', 'issues.comment', 'issues.create', 'issues.createLabel', 'issues.deleteLabel',
  'issues.link', 'issues.relate', 'issues.unlink', 'issues.unrelate', 'issues.update', 'issues.updateLabel', 'messages.cancel', 'messages.interrupt', 'messages.send',
  'messages.sendNow', 'threads.archive', 'threads.create', 'threads.join', 'threads.leave', 'threads.read', 'threads.regenerateTitle', 'threads.rename', 'threads.subscribe',
  'threads.unarchive', 'threads.unread', 'threads.unsubscribe'];
// Still not taken from the pinned description: shared board structure, taking a thread over, and what spends money or
// starts standing work. Starting a review is offered only as the narrower current operation capy_review_start.
const STILL_OFF = ['threads.takeover', 'issues.createState', 'issues.updateState', 'issues.deleteState', 'issues.reorderStates', 'issues.setDefaultState', 'issues.setPrefix',
  'captains.create', 'reviews.start', 'reviews.settings', 'reviews.configure'];
const EVENT = 'e'.repeat(26);
const TARGET = { fileId: 'file_1', url: 'https://bucket.r2.cloudflarestorage.com/uploads/1?signature=abc', expiresAt: '2026-11-11T13:00:00.000Z' };
const error = body => body.result.isError && body.result.structuredContent.error;
// Written out here, not read from the source, so a change to what the agent may do has to be made twice.
const CURRENT_READS = ['capy_models_list', 'capy_review_pull', 'capy_automation_get', 'capy_automation_runs_list'];
const CURRENT_WRITES = ['capy_automation_update', 'capy_automation_run_cancel', 'capy_captain_crew_add', 'capy_captain_crew_remove', 'capy_review_update_finding_statuses', 'capy_review_start'];
// A Worker set up as Tundra's is, with all five newer writes switched on. Without it a Worker has none of them.
const WRITER = { CAPY_OPTIONAL_WRITES: CURRENT_WRITES.join(',') };

// A connected bridge whose stand-in Capy records every request and answers with w.answer.
async function bridge(t, target = 'kiwi', settings = {}) {
  const env = { ...environment(), TARGET: target, ...settings }, access = (await tokens(env)).body.access_token, { capy } = fakeCapy(t);
  const w = { env, access, capy, sent: [], puts: [], answer: () => Response.json({ ok: true }), stored: () => new Response(null, { status: 200 }),
    tool: async (name, args = {}) => (await rpc(env, access, 'tools/call', { name, arguments: args })).body,
    listed: async () => (await rpc(env, access, 'tools/list')).body.result.tools,
    direct: (name, args) => capyTools.find(tool => tool.name === name).run(env, args) };
  capy.reply = request => { w.sent.push(request); return w.answer(request); };
  capy.storage = put => { w.puts.push(put); return w.stored(put); };
  return w;
}

test('offers the bridge tools, the kept Capy operations and the inline upload, and nothing else', async t => {
  const w = await bridge(t, 'tundra', WRITER), listed = await w.listed();
  const currentReads = CURRENT_READS, currentWrites = CURRENT_WRITES;
  assert.deepEqual(OPTIONAL_WRITES, CURRENT_WRITES);
  assert.deepEqual([...OPERATIONS].sort(), KEPT);
  const kept = contract.operations.filter(op => KEPT.includes(op.operation_id));
  assert.equal(kept.length, 61);
  assert.deepEqual(listed.map(tool => tool.name), ['bridge_status', 'bridge_thread_watch_list', 'bridge_thread_watch_add', 'bridge_thread_watch_remove', ...kept.map(op => op.name), ...currentReads, ...currentWrites, 'capy_file_upload']);
  for (const name of ['capy_issue_comment', 'capy_message_send', 'capy_thread_create', 'capy_users_list', 'capy_files_prepare_upload']) assert.ok(listed.some(tool => tool.name === name), name);
  const validator = new CfWorkerJsonSchemaValidator();
  for (const tool of listed.slice(4)) {
    validator.getValidator(tool.inputSchema);
    for (const [, name] of JSON.stringify(tool.inputSchema.properties).matchAll(/"#\/\$defs\/([^"]+)"/g)) assert.ok(tool.inputSchema.$defs[name], tool.name + ' ' + name);
    const op = kept.find(o => o.name === tool.name);
    assert.equal(tool.annotations.readOnlyHint, op ? op.method === 'GET' : currentReads.includes(tool.name), tool.name);
    assert.equal(tool.annotations.destructiveHint, !tool.annotations.readOnlyHint, tool.name);
  }
  assert.deepEqual(kept.filter(op => op.method !== 'GET').map(op => op.operation_id).sort(), WRITES);
});

test('reads the model catalog and an existing pull request review without starting work', async t => {
  const w = await bridge(t);
  const model = { id: 'model_example', name: 'Example', billing: 'private connection name', route: 'member_seat', reasoningModes: ['low'], fast: false, pro: false, ultrafast: false };
  let modelCatalog = { items: [model], default: { modelId: 'model_example', source: 'platform', skipped: [{ source: 'personal' }] } };
  const review = { threadId: 'jam_review', reviewedHeadSha: null, currentRequestId: 'req_existing', rounds: [], findings: [] };
  w.answer = request => Response.json(request.path.endsWith('/models') ? modelCatalog : review);
  const catalog = { items: [{ id: 'model_example', name: 'Example' }], default: { modelId: 'model_example' } };
  const models = await w.tool('capy_models_list');
  assert.deepEqual(models.result.structuredContent, catalog);
  assert.deepEqual(JSON.parse(models.result.content[0].text), catalog);
  for (const malformed of [{ items: null }, { items: [{ ...model, name: null }] }, { items: [{ name: 'no id' }] }]) {
    modelCatalog = malformed;
    assert.deepEqual(error(await w.tool('capy_models_list')), { code: 'unverifiable_answer' });
  }
  const args = { repo: 'owner/repo', prNumber: 42 };
  assert.deepEqual((await w.tool('capy_review_pull', args)).result.structuredContent, review);
  w.answer = () => Response.json(null);
  assert.equal((await w.tool('capy_review_pull', args)).result.content[0].text, 'null');
  for (const invalid of [{ ...args, repo: 'https://github.com/owner/repo' }, { ...args, prNumber: 0 }, { ...args, prNumber: 1.5 }]) {
    assert.equal(error(await w.tool('capy_review_pull', invalid)).code, 'invalid_arguments');
  }
  assert.deepEqual(w.sent.map(request => [request.method, request.path, request.search, request.headers.Authorization]), [
    ...Array(4).fill(['GET', '/api/v1/models', '', 'Bearer capy_test']),
    ['GET', '/api/v1/reviews/pulls', '?repo=owner%2Frepo&prNumber=42', 'Bearer capy_test'],
    ['GET', '/api/v1/reviews/pulls', '?repo=owner%2Frepo&prNumber=42', 'Bearer capy_test'],
  ]);
});

test('reads automation metadata and runs, and omits unrelated or sensitive automation configuration', async t => {
  const w = await bridge(t), automationId = 'automation_1', base = '/api/v1/automations/' + automationId;
  const summary = { id: automationId, projectId: 'project_1', name: 'Triage', description: 'Daily', enabled: true, deleted: false };
  const run = { id: 'run_1', automationId, status: 'failed', jamId: 'jam_private', failure: 'private run output', startedAt: '2026-11-25T00:00:00Z', completedAt: null, createdAt: '2026-11-24T23:59:00Z' };
  const runs = { items: [{ id: 'run_1', automationId, status: 'failed', startedAt: run.startedAt, completedAt: null, createdAt: run.createdAt }] };
  let listing = { items: [run] };
  w.answer = request => Response.json(request.path === base ? { ...summary, prompt: 'private', runAsId: 'user_1', webhookUrl: 'private' } : listing);
  assert.deepEqual((await w.tool('capy_automation_get', { automationId })).result.structuredContent, summary);
  const listed = await w.tool('capy_automation_runs_list', { automationId });
  assert.deepEqual(listed.result.structuredContent, runs);
  assert.deepEqual(JSON.parse(listed.result.content[0].text), runs);
  assert.deepEqual((await w.tool('capy_automation_runs_list', { automationId, limit: 50 })).result.structuredContent, runs);
  for (const malformed of [{ items: null }, { items: [{ ...run, automationId: 'automation_other' }] }, { items: [{ ...run, status: 'Free text, not a status' }] }, { items: [{ ...run, id: 7 }] }]) {
    listing = malformed;
    assert.deepEqual(error(await w.tool('capy_automation_runs_list', { automationId })), { code: 'unverifiable_answer' });
  }
  w.sent.splice(3);
  assert.equal(error(await w.tool('capy_automation_get', { automationId: '../other' })).code, 'invalid_arguments');
  assert.equal(error(await w.tool('capy_automation_runs_list', { automationId, limit: 51 })).code, 'invalid_arguments');
  assert.deepEqual(w.sent.map(({ method, path, search }) => [method, path, search]), [
    ['GET', base, ''], ['GET', base + '/runs', '?limit=10'], ['GET', base + '/runs', '?limit=50'],
  ]);
});

test('scopes new writes to metadata edits, run cancellation, unconfirmed crew changes and finding triage', async t => {
  const w = await bridge(t, 'tundra', WRITER), automationId = 'automation_1', captainId = 'jam_captain', threadId = 'jam_thread';
  const base = '/api/v1/automations/' + automationId, crew = '/api/v1/captains/' + captainId + '/crew';
  const cancelled = { id: 'run_1', automationId, status: 'cancelled', startedAt: null, completedAt: '2026-11-25T00:00:01Z', createdAt: '2026-11-25T00:00:00Z' };
  const finding = { repo: 'owner/repo', prNumber: 42, updates: [{ findingId: 'finding_1', status: 'resolved', reason: 'Verified' }] };
  const summary = { id: automationId, projectId: 'project_1', name: 'New name', description: null, enabled: false, deleted: false };
  w.answer = ({ method, path }) => Response.json(method === 'PATCH' ? { ...summary, webhookUrl: 'private', prompt: 'private', runAsId: 'user_1' }
    : path.endsWith('/cancel') ? { ...cancelled, jamId: 'jam_private', failure: 'private run output' } : { ok: true });
  for (const [name, args] of [
    ['capy_automation_update', { automationId }],
    ...['prompt', 'model', 'runAs', 'repos', 'triggers', 'webhookUrl'].map(field => ['capy_automation_update', { automationId, name: 'New', [field]: 'not allowed' }]),
    ['capy_automation_run_cancel', { automationId, runId: '../other' }],
    ['capy_captain_crew_add', { captainId, threadId, confirmAccess: true }],
    ['capy_captain_crew_remove', { captainId, threadId: '../other' }],
    ['capy_review_update_finding_statuses', { ...finding, updates: [] }],
    ['capy_review_update_finding_statuses', { ...finding, updates: [{ ...finding.updates[0], status: 'ignored' }] }],
  ]) assert.equal(error(await w.tool(name, args)).code, 'invalid_arguments', name);
  assert.equal((await w.direct('capy_captain_crew_add', { captainId, threadId, confirmAccess: true })).structuredContent.error.code, 'field_not_permitted');
  assert.equal((await w.direct('capy_automation_update', { automationId, runAs: {} })).structuredContent.error.code, 'field_not_permitted');
  assert.equal(w.sent.length, 0);
  const edited = await w.tool('capy_automation_update', { automationId, name: 'New name' });
  assert.deepEqual(edited.result.structuredContent, summary);
  assert.deepEqual(JSON.parse(edited.result.content[0].text), summary);
  const stopped = await w.tool('capy_automation_run_cancel', { automationId, runId: 'run_1' });
  assert.deepEqual(stopped.result.structuredContent, cancelled);
  assert.deepEqual(JSON.parse(stopped.result.content[0].text), cancelled);
  for (const [name, args] of [
    ['capy_captain_crew_add', { captainId, threadId }],
    ['capy_captain_crew_remove', { captainId, threadId }],
    ['capy_review_update_finding_statuses', finding],
  ]) assert.ok(!(await w.tool(name, args)).result.isError, name);
  assert.deepEqual(w.sent.map(({ method, path, body }) => [method, path, body]), [
    ['PATCH', base, { name: 'New name' }],
    ['POST', base + '/runs/run_1/cancel', undefined],
    ['POST', crew, { threadId, confirmAccess: false }],
    ['DELETE', crew + '/' + threadId, undefined],
    ['POST', '/api/v1/reviews/findings/status', finding],
  ]);
});

test('a run cancellation whose receipt is not that run does not confirm success or cause a retry', async t => {
  const w = await bridge(t, 'tundra', WRITER), automationId = 'automation_1', args = { automationId, runId: 'run_1' };
  const run = { id: 'run_1', automationId, status: 'cancelled', startedAt: null, completedAt: null, createdAt: 'x' };
  const receipts = [{ ok: true }, { ...run, id: 'run_other' }, { ...run, automationId: 'automation_other' }, { ...run, status: 'Free text, not a status' }, { ...run, status: undefined }];
  for (const receipt of receipts) {
    w.answer = () => Response.json(receipt);
    assert.deepEqual(error(await w.tool('capy_automation_run_cancel', args)), { code: 'unverifiable_answer', writeMayHaveSucceeded: true });
  }
  assert.equal(w.sent.length, receipts.length);
});

test('a Worker lists and performs only the newer writes its setting names, and none without it', async t => {
  const calls = [
    ['capy_automation_update', { automationId: 'automation_1', name: 'New name' }],
    ['capy_automation_run_cancel', { automationId: 'automation_1', runId: 'run_1' }],
    ['capy_captain_crew_add', { captainId: 'jam_captain', threadId: 'jam_thread' }],
    ['capy_captain_crew_remove', { captainId: 'jam_captain', threadId: 'jam_thread' }],
    ['capy_review_update_finding_statuses', { repo: 'owner/repo', prNumber: 42, updates: [{ findingId: 'finding_1', status: 'resolved' }] }],
    ['capy_review_start', { repo: 'owner/repo', prNumber: 42, headSha: 'a'.repeat(40), idempotencyKey: 'k1' }],
  ];
  assert.deepEqual(calls.map(([name]) => name), CURRENT_WRITES);
  const reader = await bridge(t), writer = await bridge(t, 'tundra', WRITER);
  const names = async w => (await w.listed()).map(tool => tool.name);
  const readerNames = await names(reader), writerNames = await names(writer);
  assert.equal(readerNames.length, 70);
  assert.equal(writerNames.length, 76);
  assert.deepEqual(writerNames.filter(name => !readerNames.includes(name)), CURRENT_WRITES);
  assert.deepEqual(readerNames, writerNames.filter(name => !CURRENT_WRITES.includes(name)));
  for (const name of CURRENT_READS) assert.ok(readerNames.includes(name), name);

  // Off by default, and off for every setting that is empty, misspelt or names anything but the five.
  const off = [{}, { CAPY_OPTIONAL_WRITES: '' }, { CAPY_OPTIONAL_WRITES: ' , ' }, { CAPY_OPTIONAL_WRITES: '*' }, { CAPY_OPTIONAL_WRITES: 'all' }, { CAPY_OPTIONAL_WRITES: 'true' },
    { CAPY_OPTIONAL_WRITES: WRITER.CAPY_OPTIONAL_WRITES + ',capy_automation_trigger' }, { CAPY_OPTIONAL_WRITES: 'capy_issue_comment' }, { CAPY_OPTIONAL_WRITES: 'CAPY_AUTOMATION_UPDATE' }];
  for (const settings of off) {
    const w = await bridge(t, 'kiwi', settings);
    assert.deepEqual(await names(w), readerNames, JSON.stringify(settings));
    for (const [name, args] of calls) {
      assert.equal((await w.tool(name, args)).error?.data?.reason, 'unknown_tool', name);
      assert.equal((await w.direct(name, args)).structuredContent.error.code, 'tool_not_enabled', name);
    }
    // What the Worker already offered is untouched: an existing write and a newer read still go through.
    assert.ok(!(await w.tool('capy_issue_comment', { code: 'ABC-1', body: 'x' })).result.isError);
    assert.ok(!(await w.tool('capy_review_pull', { repo: 'owner/repo', prNumber: 42 })).result.isError);
    assert.deepEqual(w.sent.map(request => [request.method, request.path]), [['POST', '/api/v1/issues/ABC-1/comments'], ['GET', '/api/v1/reviews/pulls']], JSON.stringify(settings));
  }

  // One name switches on that write alone.
  const one = await bridge(t, 'kiwi', { CAPY_OPTIONAL_WRITES: ' capy_review_update_finding_statuses ' });
  assert.deepEqual((await names(one)).filter(name => !readerNames.includes(name)), ['capy_review_update_finding_statuses']);
  for (const [name, args] of calls.slice(0, 4)) assert.equal((await one.tool(name, args)).error?.data?.reason, 'unknown_tool', name);
  assert.ok(!(await one.tool(...calls[4])).result.isError);
  assert.deepEqual(one.sent.map(request => [request.method, request.path]), [['POST', '/api/v1/reviews/findings/status']]);
});

test('an unreadable automation edit receipt does not confirm success or cause a retry', async t => {
  const w = await bridge(t, 'tundra', WRITER), automationId = 'automation_1';
  const summary = { id: automationId, projectId: 'project_1', name: 'New name', description: null, enabled: true, deleted: false };
  const receipts = [{ ok: true }, { ...summary, id: 'automation_other' }, { ...summary, projectId: null },
    { ...summary, name: 0 }, { ...summary, description: undefined }, { ...summary, enabled: 1 }, { ...summary, deleted: null }];
  for (const receipt of receipts) {
    w.answer = () => Response.json(receipt);
    assert.deepEqual(error(await w.tool('capy_automation_update', { automationId, name: 'New name' })),
      { code: 'unverifiable_answer', writeMayHaveSucceeded: true });
  }
  assert.equal(w.sent.length, receipts.length);
});

test('crew refusals preserve documented reasons but never upstream wording', async t => {
  const w = await bridge(t, 'tundra', WRITER), args = { captainId: 'jam_captain', threadId: 'jam_thread' };
  const tag = 'capy/CrewRefused', generic = { code: 'upstream_http_error', status: 409, tag };
  for (const [tool, reason, confirmable, details] of [
    ['capy_captain_crew_add', 'not_root', false, { reason: 'not_root', confirmable: false }],
    ['capy_captain_crew_add', 'narrowing', true, { reason: 'narrowing', confirmable: true }],
    ['capy_captain_crew_remove', 'not_in_crew', false, { reason: 'not_in_crew', confirmable: false }],
    ['capy_captain_crew_add', 'private unknown reason', true, {}],
  ]) {
    w.answer = () => Response.json({ _tag: tag, reason, confirmable, message: 'private' }, { status: 409 });
    assert.deepEqual(error(await w.tool(tool, args)), { ...generic, ...details });
  }
  assert.equal(w.sent.length, 4);
  assert.ok(w.sent.filter(request => request.method === 'POST').every(request => request.body.confirmAccess === false));
});

test('every operation off the list is refused by name, whatever its method, and nothing is sent to Capy', async t => {
  // Nine operations newer than the allowlist have their own reviewed definitions in the Worker and their own tests;
  // the contract's rows for them are never used. Everything else off the allowlist must be refused by name.
  const REVIEWED = ['models.list', 'reviews.pull', 'automations.get', 'automations.listRuns', 'automations.update', 'automations.cancelRun',
    'captains.addCrew', 'captains.removeCrew', 'reviews.updateFindingStatuses'];
  const w = await bridge(t), offList = contract.operations.filter(op => !KEPT.includes(op.operation_id)), ids = offList.map(op => op.operation_id);
  const off = offList.filter(op => !REVIEWED.includes(op.operation_id));
  assert.deepEqual([contract.operations.length, offList.length, off.length], [121, 60, 51]);
  for (const id of REVIEWED) assert.ok(ids.includes(id), id);
  for (const id of ['automations.trigger', 'automations.rotateWebhook', 'threads.attachProject', 'threads.detachProject']) assert.ok(off.some(op => op.operation_id === id), id);
  assert.deepEqual([...new Set(off.map(op => op.method))].sort(), ['DELETE', 'GET', 'PATCH', 'POST', 'PUT']);
  for (const op of contract.operations) {
    const administrative = /^(automations|usage|reviewFilters|reviewRules|streams)\./.test(op.operation_id) || /EnvironmentVariable|billingTransfer/i.test(op.operation_id);
    if (administrative) assert.ok(ids.includes(op.operation_id), op.operation_id + ' must be off');
  }
  for (const id of STILL_OFF) assert.ok(ids.includes(id), id);
  for (const op of off) {
    const body = await w.tool(op.name, {});
    assert.deepEqual([body.error?.code, body.error?.data?.reason], [-32602, 'unknown_tool'], op.name);
  }
  for (const name of ['capy_automation_trigger', 'capy_automation_webhook_rotate']) {
    assert.equal((await w.tool(name)).error?.data?.reason, 'unknown_tool', name);
  }
  assert.equal(w.capy.calls.length, 0);
});

test('a read goes to Capy with the agent\'s key and comes back as Capy answered', async t => {
  const w = await bridge(t);
  w.answer = () => Response.json({ code: 'ABC-383', title: 'Own the bridge' });
  const got = await w.tool('capy_issue_get', { code: 'ABC-383' });
  assert.deepEqual(got.result.structuredContent, { code: 'ABC-383', title: 'Own the bridge' });
  assert.deepEqual(JSON.parse(got.result.content[0].text), { code: 'ABC-383', title: 'Own the bridge' });
  const { headers, ...request } = w.sent[0];
  assert.deepEqual(request, { method: 'GET', path: '/api/v1/issues/ABC-383', search: '', body: undefined });
  assert.deepEqual(headers, { Authorization: 'Bearer capy_test', Accept: 'application/json' });
  w.answer = () => Response.json([1, 2]);
  const list = await w.tool('capy_issues_list', { assignee: ['user_a', 'user_b'], status: 'open' });
  assert.deepEqual([list.result.content[0].text, list.result.structuredContent], ['[1,2]', undefined]);
  const query = new URLSearchParams(w.sent[1].search);
  assert.deepEqual([query.getAll('assignee'), query.get('status'), query.get('limit')], [['user_a', 'user_b'], 'open', '10'], 'ten at a time unless asked');
  assert.equal(error(await w.tool('capy_issues_list', { limit: 51 })).code, 'invalid_arguments');
  assert.equal(w.sent.length, 2);
});

test('an id that is not a plain id never becomes part of the address', async t => {
  const w = await bridge(t);
  for (const code of ['../projects', 'a/b', 'ABC-1?x=1', 'FOR 1', '', 'x'.repeat(192)]) assert.equal(error(await w.tool('capy_issue_get', { code })).code, 'invalid_resource_id', code);
  assert.equal(w.sent.length, 0);
});

test('housekeeping, undoing a link and message control go to Capy as the contract describes them', async t => {
  const w = await bridge(t);
  const calls = [
    ['capy_thread_rename', { threadId: 'jam_1', title: 'A clearer title' }, 'PATCH', '/api/v1/threads/jam_1', { title: 'A clearer title' }],
    ['capy_thread_archive', { threadId: 'jam_1' }, 'POST', '/api/v1/threads/jam_1/archive', undefined],
    ['capy_thread_mark_read', { threadId: 'jam_1', eventId: EVENT }, 'PUT', '/api/v1/threads/jam_1/read', { eventId: EVENT }],
    ['capy_folder_unfile', { folderId: 'folder_1', threadIds: ['jam_1'] }, 'DELETE', '/api/v1/folders/folder_1/threads', { threadIds: ['jam_1'] }],
    ['capy_issue_unrelate', { code: 'ABC-1', issue: 'ABC-2' }, 'DELETE', '/api/v1/issues/ABC-1/relations', { issue: 'ABC-2' }],
    ['capy_thread_interrupt', { threadId: 'jam_1' }, 'POST', '/api/v1/threads/jam_1/interrupt', undefined],
    ['capy_message_cancel', { threadId: 'jam_1', eventId: EVENT }, 'POST', '/api/v1/threads/jam_1/messages/' + EVENT + '/cancel', undefined],
    ['capy_issue_delete_label', { labelId: 'label_1' }, 'DELETE', '/api/v1/issue-labels/label_1', undefined],
  ];
  for (const [name, args] of calls) assert.equal((await w.tool(name, args)).result.isError, undefined, name);
  assert.deepEqual(w.sent.map(s => [s.method, s.path, s.body]), calls.map(([, , method, path, body]) => [method, path, body]));
  assert.equal(error(await w.tool('capy_message_cancel', { threadId: 'jam_1', eventId: '../'.repeat(8) + 'xx' })).code, 'invalid_resource_id');
  assert.equal(error(await w.tool('capy_thread_rename', { threadId: 'jam_1' })).code, 'invalid_arguments');
  assert.equal(w.sent.length, calls.length);
});

test('a message is labelled with the agent\'s name, queued unless steered, and may carry files', async t => {
  const w = await bridge(t);
  await w.tool('capy_message_send', { threadId: 'jam_1', text: 'hello', clientKey: 'k1' });
  await w.tool('capy_message_send', { threadId: 'jam_1', text: '[Kiwi · assistant] already labelled', clientKey: 'k2', delivery: 'steer', files: [{ fileId: 'file_1', name: 'report.md' }] });
  assert.deepEqual(w.sent.map(s => [s.method, s.path, s.body]), [
    ['POST', '/api/v1/threads/jam_1/message', { text: '[Kiwi · assistant]\n\nhello', clientKey: 'k1', delivery: 'queue' }],
    ['POST', '/api/v1/threads/jam_1/message', { text: '[Kiwi · assistant]\n\nalready labelled', clientKey: 'k2', delivery: 'steer', files: [{ fileId: 'file_1', name: 'report.md' }] }]]);
  assert.equal(error(await w.tool('capy_message_send', { threadId: 'jam_1', text: '[Tundra · assistant] not me', clientKey: 'k3' })).code, 'assistant_identity_conflict');
  assert.equal(error(await w.tool('capy_message_send', { threadId: 'jam_1', text: 'no key' })).code, 'invalid_arguments', 'a send needs its own key, so a repeat posts nothing new');
  assert.equal(w.sent.length, 2);
  const tundra = await bridge(t, 'tundra');
  await tundra.tool('capy_thread_create', { requestId: 'r1', projectId: 'project_1', title: 'Check the build', message: 'please look' });
  assert.deepEqual(tundra.sent[0].body, { requestId: 'r1', projectId: 'project_1', title: 'Check the build', message: '[Tundra · assistant]\n\nplease look' });
  assert.equal(error(await tundra.tool('capy_thread_create', { projectId: 'project_1', message: 'no request id' })).code, 'invalid_arguments');
});

test('checking a message for an existing label takes linear time on long runs of spaces', async t => {
  const w = await bridge(t);
  const texts = ['[' + ' '.repeat(1_000_000), '[' + ' ·'.repeat(400_000), ' '.repeat(1_000_000) + '[', '[Kiwi · assistant]'.repeat(50_000) + 'end'];
  for (const [i, text] of texts.entries()) {
    const started = performance.now();
    const { result } = await w.tool('capy_message_send', { threadId: 'jam_1', text, clientKey: 'slow' + i });
    assert.equal(result.isError, undefined);
    assert.ok(performance.now() - started < 1000, `input ${i} took ${Math.round(performance.now() - started)} ms`);
  }
  assert.equal(w.sent[0].body.text, '[Kiwi · assistant]\n\n[' + ' '.repeat(1_000_000));
  assert.equal(w.sent[3].body.text, '[Kiwi · assistant]\n\nend');
});

// Each of these is something Capy accepts on a kept operation that the agent may not set.
const GATED = [
  ['capy_message_send', { threadId: 'jam_1', text: 'hi', clientKey: 'k' }, [{ delivery: 'interrupt' }, { editOf: 'm'.repeat(26) }, { switchTo: 'm'.repeat(26) }, { model: { modelId: 'x' } }, { pullRequestAuthor: 'capy' }]],
  ['capy_thread_create', { requestId: 'r', projectId: 'project_1', message: 'go' }, [{ environmentVariables: [{ name: 'TOKEN', value: 'secret' }] }, { authorId: 'user_person' }, { visibility: 'private' },
    { personal: true }, { device: { deviceId: 'device_1' } }, { machineSize: 'hyper' }, { model: { modelId: 'x' } }, { pullRequestAuthor: 'user' }]],
  ['capy_issue_create', { projectId: 'project_1', title: 'An issue' }, [{ visibility: 'private' }, { createdAt: '2020-01-01T00:00:00Z' }, { updatedAt: '2020-01-01T00:00:00Z' }]],
  ['capy_issue_update', { code: 'ABC-1', title: 'Renamed' }, [{ visibility: 'org' }]],
  ['capy_threads_pin', { threadIds: ['jam_1'] }, [{ userId: 'user_person' }]],
  ['capy_threads_unpin', { threadIds: ['jam_1'] }, [{ userId: 'user_person' }]],
];

test('fields the agent may not set are absent from each tool, refused through MCP, and refused behind the schema check', async t => {
  const w = await bridge(t), listed = await w.listed();
  for (const [name, base, extras] of GATED) {
    const op = contract.operations.find(o => o.name === name), schema = listed.find(tool => tool.name === name).inputSchema;
    assert.equal(schema.additionalProperties, false);
    for (const extra of extras) {
      const [field] = Object.keys(extra), label = name + ' ' + field;
      assert.ok(field in op.body.properties, label + ' is a field Capy accepts');
      if (field !== 'delivery') assert.equal(field in schema.properties, false, label);
      assert.equal(error(await w.tool(name, { ...base, ...extra })).code, 'invalid_arguments', label);
      const direct = await w.direct(name, { ...base, ...extra });
      assert.equal(direct.structuredContent.error.code, field === 'delivery' ? 'delivery_not_permitted' : 'field_not_permitted', label);
    }
    assert.equal((await w.direct(name, base)).isError, undefined, name + ' without them goes through');
  }
  assert.deepEqual(listed.find(tool => tool.name === 'capy_message_send').inputSchema.properties.delivery.enum, ['queue', 'steer']);
  assert.deepEqual(Object.keys(listed.find(tool => tool.name === 'capy_thread_create').inputSchema.properties).sort(), ['message', 'projectId', 'requestId', 'title']);
  assert.deepEqual(Object.keys(listed.find(tool => tool.name === 'capy_message_send').inputSchema.properties).sort(), ['clientKey', 'delivery', 'files', 'text', 'threadId']);
  assert.equal(w.sent.length, GATED.length, 'only the calls without a gated field reached Capy');
  assert.equal((await w.direct('capy_message_send', { threadId: 'jam_1', text: 'hi', clientKey: 'k' })).isError, undefined);
  assert.equal(w.sent.at(-1).body.delivery, 'queue', 'a send with no delivery is queued, never left to Capy\'s interrupt default');
});

test('an issue comment, a new issue and an issue update may carry uploaded files', async t => {
  const w = await bridge(t), files = [{ fileId: 'file_1', name: 'patch.diff' }];
  await w.tool('capy_issue_comment', { code: 'ABC-1', body: 'patch attached', files });
  await w.tool('capy_issue_create', { projectId: 'project_1', title: 'With a file', files });
  await w.tool('capy_issue_update', { code: 'ABC-1', files });
  assert.deepEqual(w.sent.map(s => [s.method, s.path, s.body]), [
    ['POST', '/api/v1/issues/ABC-1/comments', { body: 'patch attached', files }],
    ['POST', '/api/v1/issues', { projectId: 'project_1', title: 'With a file', files }],
    ['PATCH', '/api/v1/issues/ABC-1', { files }]]);
});

test('without a Capy key no tool reaches Capy', async t => {
  const w = await bridge(t);
  w.env.CAPY_API_KEY = '';
  for (const [name, args] of [['capy_issue_get', { code: 'ABC-1' }], ['capy_file_upload', { name: 'a.txt', mediaType: 'text/plain', text: 'a' }]]) {
    const response = await rpc(w.env, w.access, 'tools/call', { name, arguments: args });
    assert.equal(response.status, 401, 'a profile without its credential is unavailable before a tool is invoked');
    assert.deepEqual(response.body, { error: 'unauthorized' });
    assert.equal((await w.direct(name, args)).structuredContent.error.code, 'bridge_has_no_capy_key', 'the underlying operation also refuses a missing credential');
  }
  assert.equal(w.capy.calls.length + w.puts.length, 0);
});

test('a refusal from Capy comes back as its status and documented tag, never its wording', async t => {
  const w = await bridge(t);
  w.answer = () => Response.json({ _tag: 'capy/Forbidden', message: 'private detail' }, { status: 403 });
  const refused = await w.tool('capy_issue_get', { code: 'ABC-1' });
  assert.deepEqual(error(refused), { code: 'upstream_http_error', status: 403, tag: 'capy/Forbidden' });
  assert.equal(JSON.stringify(refused).includes('private detail'), false);
  w.answer = () => Response.json({ _tag: 'something/Else' }, { status: 429, headers: { 'Retry-After': '30' } });
  assert.deepEqual(error(await w.tool('capy_issue_get', { code: 'ABC-1' })), { code: 'upstream_http_error', status: 429, retryAfterSeconds: 30 });
  w.answer = () => new Response('gateway down', { status: 502 });
  assert.deepEqual(error(await w.tool('capy_issue_get', { code: 'ABC-1' })), { code: 'upstream_http_error', status: 502 });
  assert.deepEqual(error(await w.tool('capy_issue_comment', { code: 'ABC-1', body: 'x' })), { code: 'upstream_http_error', status: 502, writeMayHaveSucceeded: true });
  w.answer = () => { throw new Error('connection reset'); };
  assert.deepEqual(error(await w.tool('capy_issue_get', { code: 'ABC-1' })), { code: 'transport_error' });
  assert.deepEqual(error(await w.tool('capy_issue_comment', { code: 'ABC-1', body: 'x' })), { code: 'transport_error', writeMayHaveSucceeded: true });
  w.answer = () => new Response('x'.repeat(1_000_001));
  assert.equal(error(await w.tool('capy_issue_get', { code: 'ABC-1' })).code, 'response_too_large');
  w.answer = () => new Response('<html>');
  assert.equal(error(await w.tool('capy_issue_get', { code: 'ABC-1' })).code, 'invalid_upstream_json');
  assert.equal(w.sent.length, 8, 'each call is tried once');
});

test('an inline upload puts the bytes in storage and answers with the file only once storage has accepted them', async t => {
  const w = await bridge(t);
  w.answer = () => Response.json({ targets: [TARGET] });
  const done = await w.tool('capy_file_upload', { name: 'report.md', mediaType: 'text/markdown', text: 'héllo' });
  assert.deepEqual(done.result.structuredContent, { fileId: 'file_1', name: 'report.md', sizeBytes: 6, uploaded: true });
  assert.deepEqual([w.sent[0].method, w.sent[0].path, w.sent[0].body], ['POST', '/api/v1/files', { files: [{ name: 'report.md', mediaType: 'text/markdown', sizeBytes: 6 }] }]);
  assert.deepEqual([w.puts[0].url, w.puts[0].headers, Buffer.from(w.puts[0].body).toString()], [TARGET.url, { 'Content-Type': 'text/markdown' }, 'héllo'], 'the key is not sent to storage');
  const bytes = Buffer.from([0, 255, 1, 2, 254]);
  await w.tool('capy_file_upload', { name: 'bundle.tgz', mediaType: 'application/gzip', base64: bytes.toString('base64') });
  assert.deepEqual([w.sent[1].body.files[0].sizeBytes, Buffer.from(w.puts[1].body).equals(bytes)], [5, true]);
  const full = await w.tool('capy_file_upload', { name: 'full.bin', mediaType: 'application/octet-stream', base64: Buffer.alloc(MAX_UPLOAD, 7).toString('base64') });
  assert.equal(full.result.structuredContent.sizeBytes, MAX_UPLOAD, 'a file of exactly the limit fits in one call');
});

test('an upload that is malformed or too large is refused before anything is asked of Capy', async t => {
  const w = await bridge(t), file = { name: 'a.bin', mediaType: 'application/octet-stream' };
  for (const base64 of ['not base64!', 'abc', 'ab=c', 'YQ==YQ==']) assert.equal(error(await w.tool('capy_file_upload', { ...file, base64 })).code, 'invalid_upload_content', base64);
  assert.deepEqual(error(await w.tool('capy_file_upload', { ...file, text: 'é'.repeat(MAX_UPLOAD / 2 + 1) })), { code: 'upload_size_limit', maxBytes: MAX_UPLOAD });
  assert.equal(error(await w.tool('capy_file_upload', { ...file, base64: Buffer.alloc(MAX_UPLOAD + 1).toString('base64') })).code, 'upload_size_limit');
  assert.equal(error(await w.tool('capy_file_upload', { ...file, text: 'a', base64: 'YQ==' })).code, 'invalid_arguments');
  assert.equal(error(await w.tool('capy_file_upload', file)).code, 'invalid_arguments');
  assert.equal(error(await w.tool('capy_file_upload', { ...file, text: 'a', path: '/etc/passwd' })).code, 'invalid_arguments');
  assert.equal(w.capy.calls.length + w.puts.length, 0);
});

test('bytes go only to an https address at a known storage service, and a storage failure is not reported as an upload', async t => {
  const w = await bridge(t), file = { name: 'a.txt', mediaType: 'text/plain', text: 'a' };
  const unsafe = [{ ...TARGET, url: 'http://bucket.r2.cloudflarestorage.com/x' }, { ...TARGET, url: 'https://files.example/x' }, { ...TARGET, url: 'https://r2.cloudflarestorage.com.files.example/x' },
    { ...TARGET, url: 'https://user:pw@bucket.r2.cloudflarestorage.com/x' }, { ...TARGET, url: 'https://bucket.r2.cloudflarestorage.com:8443/x' }, { ...TARGET, url: 'not an address' },
    { ...TARGET, url: 'https://169.254.169.254/latest' }, { ...TARGET, fileId: '../x' }, { ...TARGET, fileId: 7 }];
  for (const target of unsafe) {
    w.answer = () => Response.json({ targets: [target] });
    assert.equal(error(await w.tool('capy_file_upload', file)).code, 'unsafe_upload_target', target.url);
    const prepared = await w.tool('capy_files_prepare_upload', { files: [{ name: 'big.zip', mediaType: 'application/zip', sizeBytes: 5_000_000 }] });
    assert.equal(error(prepared).code, 'unsafe_upload_target', target.url);
    assert.equal(JSON.stringify(prepared).includes('files.example'), false);
  }
  for (const targets of [[], [TARGET, TARGET], null]) {
    w.answer = () => Response.json({ targets });
    assert.equal(error(await w.tool('capy_file_upload', file)).code, 'unsafe_upload_target');
  }
  assert.equal(w.puts.length, 0);
  for (const url of ['https://capy-uploads.s3.us-east-1.amazonaws.com/x', 'https://storage.googleapis.com/capy/x', 'https://uploads.capy.ai/x']) {
    w.answer = () => Response.json({ targets: [{ ...TARGET, url }] });
    assert.equal((await w.tool('capy_file_upload', file)).result.structuredContent.uploaded, true, url);
  }
  w.answer = () => Response.json({ targets: [TARGET] });
  for (const status of [403, 302, 500]) {
    w.stored = () => new Response(null, { status });
    const failed = await w.tool('capy_file_upload', file);
    assert.deepEqual(error(failed), { code: 'storage_upload_failed', status });
    assert.equal(JSON.stringify(failed).includes('file_1'), false, 'no file id is handed back for bytes storage did not take');
  }
  w.stored = () => { throw new Error('connection reset'); };
  assert.deepEqual(error(await w.tool('capy_file_upload', file)), { code: 'storage_upload_uncertain' });
});

test('a larger file is prepared through Capy and the agent is given where to put it', async t => {
  const w = await bridge(t);
  w.answer = () => Response.json({ targets: [TARGET] });
  const prepared = await w.tool('capy_files_prepare_upload', { files: [{ name: 'bundle.zip', mediaType: 'application/zip', sizeBytes: 50_000_000 }] });
  assert.deepEqual(prepared.result.structuredContent, { targets: [TARGET] });
  assert.deepEqual(w.sent[0].body, { files: [{ name: 'bundle.zip', mediaType: 'application/zip', sizeBytes: 50_000_000 }] });
  assert.equal(w.puts.length, 0, 'the bridge does not put these bytes itself');
  assert.equal(error(await w.tool('capy_files_prepare_upload', { files: Array(11).fill({ name: 'a', mediaType: 'text/plain', sizeBytes: 1 }) })).code, 'invalid_arguments');
});

test('a write whose answer cannot be read is reported as possibly done, once, in fixed words', async t => {
  const w = await bridge(t);
  const broken = () => new Response(new ReadableStream({ pull(controller) { controller.error(new Error('synthetic_private_body_error')); } }), { status: 200 });
  w.answer = broken;
  const wrote = await w.tool('capy_issue_comment', { code: 'ABC-1', body: 'posted once' });
  assert.deepEqual(error(wrote), { code: 'response_unreadable', writeMayHaveSucceeded: true });
  const read = await w.tool('capy_issue_get', { code: 'ABC-1' });
  assert.deepEqual(error(read), { code: 'response_unreadable' });
  assert.deepEqual(w.sent.map(s => s.method), ['POST', 'GET'], 'nothing is sent again');
  assert.equal(JSON.stringify([wrote, read]).includes('synthetic'), false);
});

test('a tool that fails in a way nobody planned for answers in fixed words, and a write says it may have gone through', async t => {
  const w = await bridge(t), lines = [];
  t.mock.method(console, 'log', line => lines.push(line));
  w.answer = () => ({ get ok() { throw new Error('private failure text'); } });
  const wrote = await w.tool('capy_issue_comment', { code: 'ABC-1', body: 'x' });
  assert.deepEqual(error(wrote), { code: 'tool_failed', writeMayHaveSucceeded: true });
  assert.deepEqual(error(await w.tool('capy_issue_get', { code: 'ABC-1' })), { code: 'tool_failed' });
  const prepare = w.env.DB.prepare;
  w.env.DB.prepare = sql => { if (sql.includes('FROM watches')) throw new Error('private database text'); return prepare(sql); };
  const listed = await w.tool('bridge_thread_watch_list');
  assert.deepEqual(error(listed), { code: 'tool_failed' });
  assert.equal(JSON.stringify([wrote, listed, lines]).includes('private'), false);
  assert.deepEqual(lines.map(line => JSON.parse(line)).filter(row => row.event === 'tool').map(row => [row.tool, row.ok, row.code]),
    [['capy_issue_comment', false, 'tool_failed'], ['capy_issue_get', false, 'tool_failed'], ['bridge_thread_watch_list', false, 'tool_failed']]);
});

// The three progress streams are not built. This is how the agent follows work without them: read the state,
// then read each lane's messages from where the last read stopped.
test('progress in a thread, its subagents and its tasks is followed by reading state and the messages after the last one read', async t => {
  const w = await bridge(t), id = n => 'm' + String(n).padStart(25, '0');
  const lanes = { '/threads/jam_1': { status: 'working', messages: [id(1), id(2)] }, '/subagents/sub_1': { status: 'working', messages: [id(3)] }, '/tasks/task_1': { status: 'working', messages: [id(4)] } };
  w.answer = ({ path, search }) => {
    const [, lane, kind] = /^\/api\/v1(\/(?:threads|subagents|tasks)\/[^/]+)(?:\/(messages|subagents|tasks))?$/.exec(path), q = new URLSearchParams(search);
    if (kind === 'subagents') return Response.json({ items: [{ id: 'sub_1' }], cursor: null });
    if (kind === 'tasks') return Response.json({ items: [{ id: 'task_1' }], cursor: null });
    if (!kind) return Response.json({ id: lane.split('/')[2], status: lanes[lane].status });
    const all = lanes[lane].messages, items = all.slice(q.get('after') ? all.indexOf(q.get('after')) + 1 : 0).slice(0, Number(q.get('limit')));
    return Response.json({ items: items.map(m => ({ id: m })), cursor: items.at(-1) ?? null });
  };
  const read = async (name, args) => (await w.tool(name, args)).result.structuredContent;
  const follow = async after => ({
    thread: (await read('capy_thread_get', { threadId: 'jam_1' })).status,
    said: (await read('capy_messages_list', { threadId: 'jam_1', ...(after.thread && { after: after.thread }) })).items.map(m => m.id),
    subagents: (await read('capy_subagents_list', { threadId: 'jam_1' })).items.map(s => s.id),
    subagent: (await read('capy_subagent_get', { subagentId: 'sub_1' })).status,
    subagentSaid: (await read('capy_subagent_messages', { subagentId: 'sub_1', ...(after.subagent && { after: after.subagent }) })).items.map(m => m.id),
    tasks: (await read('capy_tasks_list', { threadId: 'jam_1' })).items.map(s => s.id),
    task: (await read('capy_task_get', { taskId: 'task_1' })).status,
    taskSaid: (await read('capy_task_messages', { taskId: 'task_1', ...(after.task && { after: after.task }) })).items.map(m => m.id),
  });
  assert.deepEqual(await follow({}), { thread: 'working', said: [id(1), id(2)], subagents: ['sub_1'], subagent: 'working', subagentSaid: [id(3)], tasks: ['task_1'], task: 'working', taskSaid: [id(4)] });
  lanes['/threads/jam_1'] = { status: 'idle', messages: [id(1), id(2), id(5)] };
  lanes['/subagents/sub_1'] = { status: 'done', messages: [id(3), id(6), id(7)] };
  lanes['/tasks/task_1'].status = 'done';
  assert.deepEqual(await follow({ thread: id(2), subagent: id(3), task: id(4) }),
    { thread: 'idle', said: [id(5)], subagents: ['sub_1'], subagent: 'done', subagentSaid: [id(6), id(7)], tasks: ['task_1'], task: 'done', taskSaid: [] }, 'only what is new comes back');
  assert.deepEqual(w.sent.slice(8).map(s => s.method + ' ' + s.path + s.search), [
    'GET /api/v1/threads/jam_1', 'GET /api/v1/threads/jam_1/messages?after=' + id(2) + '&limit=10', 'GET /api/v1/threads/jam_1/subagents?limit=10',
    'GET /api/v1/subagents/sub_1', 'GET /api/v1/subagents/sub_1/messages?after=' + id(3) + '&limit=10', 'GET /api/v1/threads/jam_1/tasks?limit=10',
    'GET /api/v1/tasks/task_1', 'GET /api/v1/tasks/task_1/messages?after=' + id(4) + '&limit=10']);
  const streams = contract.operations.filter(op => op.operation_id.startsWith('streams.')).map(op => op.name), listed = (await w.listed()).map(tool => tool.name);
  assert.equal(streams.length, 3);
  for (const name of streams) assert.equal(listed.includes(name), false, name);
});

test('the log names the tool and how it went, and nothing that was sent or returned', async t => {
  const w = await bridge(t), lines = [];
  t.mock.method(console, 'log', line => lines.push(line));
  w.answer = () => Response.json({ id: 'msg_private_result' });
  await w.tool('capy_message_send', { threadId: 'jam_privatethread', text: 'private words', clientKey: 'private-key' });
  w.answer = () => Response.json({ _tag: 'capy/Forbidden', message: 'private detail' }, { status: 403 });
  await w.tool('capy_issue_get', { code: 'PRIV-1' });
  await w.tool('capy_issue_get', { code: 'not/an/id' });
  await w.tool('bridge_thread_watch_add', { thread_id: 'jam_privatethread' });
  assert.deepEqual(lines.map(line => JSON.parse(line)).filter(row => row.event === 'tool'), [
    { event: 'tool', tool: 'capy_message_send', ok: true },
    { event: 'tool', tool: 'capy_issue_get', ok: false, code: 'upstream_http_error', status: 403 },
    { event: 'tool', tool: 'capy_issue_get', ok: false, code: 'invalid_resource_id' },
    { event: 'tool', tool: 'bridge_thread_watch_add', ok: false, code: 'capy_forbidden' }]);
  for (const secret of ['private', 'PRIV-1', 'not/an/id', 'capy_test']) assert.equal(lines.join('\n').includes(secret), false, secret);
});

const HEAD = 'a'.repeat(40), REVIEW = { repo: 'owner/repo', prNumber: 42, headSha: HEAD, idempotencyKey: 'review-1' };
const STARTED = { reviewId: 'review_1', requestId: 'req_1', threadId: 'jam_review', headSha: HEAD, adopted: false };
const round = (status, headSha = HEAD, requestId = 'req_old') => ({ requestId, status, headSha, tier: 'low', trigger: 'manual' });
const state = rounds => ({ threadId: 'jam_review', reviewedHeadSha: null, currentRequestId: null, rounds, findings: [] });
// Capy answers the read of the pull request's reviews with `known` and the start with `start`.
async function reviewer(t, known, start = () => Response.json(STARTED)) {
  const w = await bridge(t, 'tundra', { CAPY_OPTIONAL_WRITES: 'capy_review_start' });
  w.answer = request => request.method === 'GET' ? Response.json(known) : start(request);
  w.requests = () => w.sent.map(({ method, path, search, body }) => method === 'GET' ? [method, path + search] : [method, path, body]);
  return w;
}
const READ = ['GET', '/api/v1/reviews/pulls?repo=owner%2Frepo&prNumber=42'];

test('a review starts once at the named head, with only the fields the bridge allows', async t => {
  const w = await reviewer(t, null);
  const tool = (await w.listed()).find(x => x.name === 'capy_review_start');
  assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ['headSha', 'idempotencyKey', 'prNumber', 'repo', 'tier']);
  assert.deepEqual(tool.inputSchema.required.sort(), ['headSha', 'idempotencyKey', 'prNumber', 'repo']);
  assert.deepEqual(tool.inputSchema.properties.tier.enum, ['low', 'medium']);
  assert.deepEqual([tool.annotations.readOnlyHint, tool.annotations.destructiveHint, tool.annotations.idempotentHint], [false, true, false]);
  assert.match(tool.description, /allowance or credits/);
  assert.deepEqual((await w.tool('capy_review_start', { ...REVIEW, tier: 'low' })).result.structuredContent,
    { status: 'started', started: true, reviewId: 'review_1', requestId: 'req_1', threadId: 'jam_review', headSha: HEAD });
  assert.deepEqual(w.requests(), [READ, ['POST', '/api/v1/reviews', { ...REVIEW, tier: 'low' }]]);
});

test('a review is refused before any request when it asks for more than one plain round', async t => {
  const w = await reviewer(t, null);
  for (const extra of [{ forceRefresh: true }, { model: 'm' }, { effort: 'max' }, { shadow: true }, { sourceThreadId: 'jam_1' }, { projectId: 'project_1' }, { memorySelection: 'select' }]) {
    assert.equal((await w.direct('capy_review_start', { ...REVIEW, ...extra })).structuredContent.error.code, 'field_not_permitted', JSON.stringify(extra));
    assert.ok(error(await w.tool('capy_review_start', { ...REVIEW, ...extra })), JSON.stringify(extra));
  }
  for (const bad of [{ tier: 'high' }, { headSha: 'a'.repeat(20) }, { headSha: 'A'.repeat(40) }, { headSha: undefined }, { idempotencyKey: '' }, { idempotencyKey: undefined },
    { idempotencyKey: 'k'.repeat(192) }, { prNumber: 0 }, { prNumber: [42, 43] }, { repo: 'owner/repo,owner/other' }, { repo: 'owner' }]) {
    assert.equal((await w.direct('capy_review_start', { ...REVIEW, ...bad })).structuredContent.error.code, 'invalid_arguments', JSON.stringify(bad));
    assert.equal(error(await w.tool('capy_review_start', { ...REVIEW, ...bad })).code, 'invalid_arguments', JSON.stringify(bad));
  }
  assert.equal(w.sent.length, 0);
});

test('a round that already exists for that head is returned and nothing is started', async t => {
  for (const status of ['pending', 'running', 'completed']) {
    const w = await reviewer(t, state([round('completed', 'b'.repeat(40), 'req_other_head'), round(status)]));
    assert.deepEqual((await w.tool('capy_review_start', REVIEW)).result.structuredContent,
      { status: 'reused', started: false, requestId: 'req_old', headSha: HEAD, roundStatus: status, threadId: 'jam_review' });
    assert.deepEqual((await w.tool('capy_review_start', { ...REVIEW, idempotencyKey: 'review-2' })).result.structuredContent.started, false, 'a second ask with a new key starts nothing either');
    assert.deepEqual(w.requests(), [READ, READ], status);
  }
});

test('a failed, stale or other-head round does not stand in: one start is sent, and what Capy adopts is reported as reused', async t => {
  for (const rounds of [[round('failed')], [round('stale')], [round('completed', 'b'.repeat(40))], []]) {
    const w = await reviewer(t, state(rounds), () => Response.json({ ...STARTED, adopted: true }));
    assert.deepEqual((await w.tool('capy_review_start', REVIEW)).result.structuredContent,
      { status: 'reused', started: false, reviewId: 'review_1', requestId: 'req_1', threadId: 'jam_review', headSha: HEAD });
    assert.deepEqual(w.requests(), [READ, ['POST', '/api/v1/reviews', REVIEW]]);
  }
});

test('a retry of the same request carries the same key and no refresh, so Capy can answer it with the same round', async t => {
  const w = await reviewer(t, null, () => new Response('{}', { status: 503 }));
  assert.deepEqual(error(await w.tool('capy_review_start', REVIEW)), { code: 'upstream_http_error', status: 503, writeMayHaveSucceeded: true });
  w.answer = request => request.method === 'GET' ? Response.json(state([round('pending', HEAD, 'req_1')])) : Response.json(STARTED);
  assert.equal((await w.tool('capy_review_start', REVIEW)).result.structuredContent.requestId, 'req_1');
  const posts = w.sent.filter(request => request.method === 'POST');
  assert.deepEqual(posts.map(request => request.body), [REVIEW], 'the round found on the retry is returned without a second start');
});

test('refusals come back as Capy gave them, with a reason only when it is a short code, and nothing is retried', async t => {
  const refused = (status, body) => () => Response.json(body, { status });
  for (const [start, expected] of [
    [refused(403, { _tag: 'capy/Forbidden', message: 'no access to this repository' }), { code: 'upstream_http_error', status: 403, tag: 'capy/Forbidden' }],
    [refused(422, { _tag: 'capy/ReviewRefused', reason: 'draft_pull_request' }), { code: 'upstream_http_error', status: 422, tag: 'capy/ReviewRefused', reason: 'draft_pull_request' }],
    [refused(422, { _tag: 'capy/ReviewRefused', reason: 'The pull request is closed. Contact billing@example.com' }), { code: 'upstream_http_error', status: 422, tag: 'capy/ReviewRefused' }],
    [refused(402, { _tag: 'capy/PaidFeatureUnavailable', feature: 'byok' }), { code: 'upstream_http_error', status: 402, tag: 'capy/PaidFeatureUnavailable' }],
    [refused(429, { _tag: 'capy/RateLimited', retryAfterSeconds: 30 }), { code: 'upstream_http_error', status: 429, tag: 'capy/RateLimited', retryAfterSeconds: 30 }],
    [refused(500, { secret: 'x' }), { code: 'upstream_http_error', status: 500, writeMayHaveSucceeded: true }],
  ]) {
    const w = await reviewer(t, null, start);
    assert.deepEqual(error(await w.tool('capy_review_start', REVIEW)), expected);
    assert.equal(w.sent.filter(request => request.method === 'POST').length, 1);
  }
  const blind = await reviewer(t, null);
  blind.answer = () => Response.json({ _tag: 'capy/Forbidden' }, { status: 403 });
  assert.deepEqual(error(await blind.tool('capy_review_start', REVIEW)), { code: 'upstream_http_error', status: 403, tag: 'capy/Forbidden' });
  assert.deepEqual(blind.requests(), [READ], 'a refused read of the pull request starts nothing');
});

test('an answer that is not the review asked for is not reported as a start', async t => {
  for (const answer of [{ ok: true }, { ...STARTED, headSha: 'b'.repeat(40) }, { ...STARTED, reviewId: '../x' }, { ...STARTED, adopted: 'yes' }, { ...STARTED, requestId: undefined }]) {
    const w = await reviewer(t, null, () => Response.json(answer));
    assert.deepEqual(error(await w.tool('capy_review_start', REVIEW)), { code: 'unverifiable_answer', writeMayHaveSucceeded: true }, JSON.stringify(answer));
  }
  const odd = await reviewer(t, { threadId: 'jam_review' });
  assert.deepEqual(error(await odd.tool('capy_review_start', REVIEW)), { code: 'unverifiable_answer' });
  assert.equal(odd.sent.filter(request => request.method === 'POST').length, 0, 'an unreadable review state starts nothing');
});

test('starting a review is off unless the Worker names it, and is not offered to a project-limited profile', async t => {
  for (const settings of [{}, { CAPY_OPTIONAL_WRITES: 'capy_review_update_finding_statuses' }, { CAPY_OPTIONAL_WRITES: 'capy_review_start,capy_reviews_start' }]) {
    const w = await bridge(t, 'tundra', settings);
    assert.ok(!(await w.listed()).some(tool => tool.name === 'capy_review_start'));
    const refused = await w.tool('capy_review_start', REVIEW);
    assert.ok(refused.error || refused.result.isError, JSON.stringify(refused));
    assert.equal((await w.direct('capy_review_start', REVIEW)).structuredContent.error.code, 'tool_not_enabled');
    assert.equal(w.sent.length, 0);
  }
  assert.equal(projectOperationOffered({ CAPY_PROJECT_IDS: ['project_1'] }, 'reviews.start'), false, 'a repository names no project, so a limited profile cannot be checked');
  assert.equal(projectOperationOffered({ CAPY_PROJECT_IDS: '*' }, 'reviews.start'), true);
});
