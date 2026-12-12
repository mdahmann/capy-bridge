import test from 'node:test';
import assert from 'node:assert/strict';
import { identityEnvironment, connection, fakeIdentityCapy, HARBOR, LAGOON, HOME } from './identity-fixtures.mjs';
import { guardedCapyTools } from '../src/capy-gateway.mjs';
import { failure } from '../src/capytools.mjs';

test('one MCP URL selects an immutable principal and Kiwi cannot read Home by indirect thread ID', async t => {
  const env = identityEnvironment(false), f = fakeIdentityCapy(t);
  f.threads.set('thread_home', { projectId: HOME, title: 'Private Home title', messages: [] });
  f.threads.set('thread_harbor', { projectId: HARBOR, messages: [] });
  const tundra = await connection(env, 'tundra_crew'), kiwi = await connection(env, 'kiwi_crew');
  assert.equal((await tundra.tool('bridge_profile')).structuredContent.name, 'Tundra Crew');
  assert.equal((await kiwi.tool('bridge_profile')).structuredContent.name, 'Kiwi Crew');
  const denied = await kiwi.tool('capy_thread_get', { threadId: 'thread_home' });
  assert.equal(denied.structuredContent.error.code, 'project_not_permitted');
  assert.ok(!JSON.stringify(denied).includes('Private Home title'));
  assert.equal(f.calls.at(-1).auth, 'Bearer test_kiwi_crew');
  const allowed = await tundra.tool('capy_thread_get', { threadId: 'thread_home' });
  assert.equal(allowed.structuredContent.title, 'Private Home title');
  assert.equal(f.calls.at(-1).auth, 'Bearer test_tundra_crew');
  assert.equal((await kiwi.tool('capy_thread_get', { threadId: 'thread_harbor' })).structuredContent.id, 'thread_harbor');
});

test('restricted lists and usage catalog cannot widen to another project or fleet balance', async t => {
  const env = identityEnvironment(false), f = fakeIdentityCapy(t), kiwi = await connection(env, 'kiwi_crew');
  const projects = await kiwi.tool('capy_projects_list');
  assert.deepEqual(projects.structuredContent.items.map(x => x.id), ['project_harbor', 'project_lagoon']);
  const count = f.calls.length;
  const denied = await kiwi.tool('capy_issues_list', { projectIds: [HOME] });
  assert.equal(denied.structuredContent.error.code, 'project_not_permitted');
  assert.equal(f.calls.length, count);
  await kiwi.tool('capy_issues_list', {});
  assert.deepEqual(new URLSearchParams(f.calls.at(-1).query).getAll('projectIds'), ['project_harbor', 'project_lagoon']);
  const catalog = await kiwi.catalog();
  assert.ok(!catalog.some(x => x.name === 'capy_usage_balance'));
  assert.ok(!catalog.some(x => x.name === 'capy_review_pull'));
});

test('project-limited profiles cannot route work globally or create crew in a different allowed project', async t => {
  const env = { ...identityEnvironment(false), CAPY_EXECUTION_TARGETS_ENABLED: 'true', CAPY_OPTIONAL_WRITES: 'capy_automation_update' };
  const f = fakeIdentityCapy(t), kiwi = await connection(env, 'kiwi_crew'), full = await connection(env, 'legacy');
  assert.ok((await full.catalog()).some(tool => tool.name === 'capy_docks_list'));
  const catalog = await kiwi.catalog();
  assert.ok(!catalog.some(tool => tool.name === 'capy_docks_list'));
  for (const name of ['capy_thread_create', 'capy_automation_update']) {
    const fields = catalog.find(tool => tool.name === name).inputSchema.properties;
    assert.ok(!('dock' in fields) && !('device' in fields));
  }
  const args = { projectId: HARBOR, requestId: 'start-1', message: 'Build', captainId: 'jam_captain' };
  assert.equal((await kiwi.tool('capy_thread_create', { ...args, dock: 'dock_1' })).structuredContent.error.code, 'invalid_arguments');
  assert.equal(f.calls.length, 0);
  let projectId = LAGOON;
  f.intercept(call => Response.json({ id: call.method === 'GET' ? args.captainId : 'jam_new', projectId }));
  assert.equal((await kiwi.tool('capy_thread_create', args)).structuredContent.error.code, 'project_not_permitted');
  projectId = HARBOR;
  assert.equal((await kiwi.tool('capy_thread_create', args)).structuredContent.id, 'jam_new');
  assert.deepEqual(f.calls.map(c => c.method), ['GET', 'GET', 'POST']);
  assert.ok(f.calls.every(c => c.auth === 'Bearer test_kiwi_crew'));
});

test('old Capy write tool cannot bypass ownership, another chat, or another principal', async t => {
  const env = identityEnvironment(), f = fakeIdentityCapy(t);
  f.threads.set('thread_harbor', { projectId: HARBOR, messages: [] });
  const crew = await connection(env, 'tundra_crew'), tundra = await connection(env, 'legacy');
  const a = await crew.worker('Research'), b = await crew.worker('Build'), dot = await tundra.worker('Tundra');
  const claim = await crew.tool('bridge_owner_claim', { worker_id: a.worker_id, worker_token: a.worker_token, resource_kind: 'thread', resource_id: 'thread_harbor' });
  assert.equal(claim.structuredContent.owner.epoch, 1);
  const proof = w => ({ worker_id: w.worker_id, worker_token: w.worker_token, epoch: 1, request_id: 'send-1' });
  const input = { threadId: 'thread_harbor', text: 'Please continue this work.', clientKey: 'send-1' };
  const bare = await crew.tool('capy_message_send', input);
  assert.equal(bare.structuredContent.error.code, 'invalid_arguments');
  const other = await crew.tool('capy_message_send', { ...input, bridge_owner: proof(b) });
  assert.equal(other.structuredContent.error.code, 'ownership_mutation_refused');
  const personal = await tundra.tool('capy_message_send', { ...input, bridge_owner: proof(dot) });
  assert.equal(personal.structuredContent.error.code, 'ownership_mutation_refused');
  assert.equal(f.calls.filter(x => x.method === 'POST').length, 0);
  const sent = await crew.tool('capy_message_send', { ...input, bridge_owner: proof(a) });
  assert.equal(sent.isError, undefined);
  assert.equal(sent.structuredContent.bridge_ownership.state, 'applied');
  const writes = f.calls.filter(x => x.method === 'POST');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].auth, 'Bearer test_tundra_crew');
  assert.match(writes[0].body.text, /^\[Tundra Crew · assistant\]/);
  assert.ok(!('bridge_owner' in writes[0].body));
  assert.ok(!JSON.stringify(writes).includes(a.worker_token));
  assert.equal((await crew.tool('capy_message_send', { ...input, bridge_owner: proof(a) })).structuredContent.duplicate, true);
  assert.equal(f.calls.filter(x => x.method === 'POST').length, 1);
});

test('unknown upstream write remains blocked and cannot be automatically handed to Tundra', async t => {
  const env = identityEnvironment(), f = fakeIdentityCapy(t);
  f.threads.set('thread_harbor', { projectId: HARBOR, messages: [] });
  const crew = await connection(env, 'tundra_crew'), tundra = await connection(env, 'legacy');
  const a = await crew.worker('Lead'), dot = await tundra.worker('Tundra');
  const base = { resource_kind: 'thread', resource_id: 'thread_harbor', worker_id: a.worker_id, worker_token: a.worker_token };
  await crew.tool('bridge_owner_claim', base);
  f.intercept(call => call.method === 'POST' ? new Response('{}', { status: 503 }) : null);
  const answer = await crew.tool('capy_message_send', { threadId: 'thread_harbor', text: 'Continue', clientKey: 'unknown-1',
    bridge_owner: { worker_id: a.worker_id, worker_token: a.worker_token, epoch: 1, request_id: 'unknown-1' } });
  assert.equal(answer.structuredContent.bridge_ownership.state, 'uncertain');
  const handoff = await crew.tool('bridge_owner_offer_handoff', { ...base, epoch: 1, target_identity_id: 'legacy', target_worker_id: dot.worker_id, request_id: 'handoff-1' });
  assert.equal(handoff.structuredContent.error.code, 'ownership_handoff_refused');
});

test('held device messages retain an uncertain ownership receipt without retrying or leaking private names', async t => {
  const env = identityEnvironment(), f = fakeIdentityCapy(t), crew = await connection(env, 'tundra_crew');
  const { worker_id, worker_token } = await crew.worker('Build'), threadId = 'thread_harbor';
  f.threads.set(threadId, { projectId: HARBOR, messages: [] });
  await crew.tool('bridge_owner_claim', { worker_id, worker_token, resource_kind: 'thread', resource_id: threadId });
  const args = { threadId, text: 'Continue', clientKey: 'send-1', bridge_owner: { worker_id, worker_token, epoch: 1, request_id: 'send-1' } };
  const tag = 'capy/DeviceAccessDenied';
  f.intercept(c => c.method === 'POST' ? Response.json({ _tag: tag, status: 'requested', held: true, deviceName: 'private', deviceId: 'hidden' }, { status: 403 }) : null);
  const answer = (await crew.tool('capy_message_send', args)).structuredContent;
  assert.deepEqual(answer.error, { code: 'upstream_http_error', status: 403, tag, deviceAccessStatus: 'requested', held: true, writeMayHaveSucceeded: true });
  assert.equal(answer.bridge_ownership.state, 'uncertain');
  assert.equal((await crew.tool('capy_message_send', args)).structuredContent.error.code, 'ownership_operation_pending');
  assert.equal(f.calls.filter(c => c.method === 'POST').length, 1);
});

test('HTTP write receipts and ownership settle with the same uncertainty policy', async t => {
  const cases = [
    ...[302, 408, 425, 503].map(status => [String(status), status, () => Response.json({ message: 'private' }, { status }), true]),
    ['403 invalid JSON', 403, () => new Response('private', { status: 403 }), true],
    ['403 oversized body', 403, () => new Response('private', { status: 403, headers: { 'Content-Length': '100000' } }), true],
    ['403 failed stream', 403, () => new Response(new ReadableStream({ start: c => c.error(new Error('private')) }), { status: 403 }), true],
    ...[undefined, 'false', false].map(held => ['403 device held=' + held, 403,
      () => Response.json({ _tag: 'capy/DeviceAccessDenied', held, message: 'private' }, { status: 403 }), held !== false,
      { tag: 'capy/DeviceAccessDenied', ...(held === false ? { held } : {}) }]),
    ...[400, 401, 403, 404, 409, 422, 429].map(status => [String(status), status, () => Response.json({ message: 'private' }, { status }), false]),
  ];
  for (const [label, status, response, uncertain, details] of cases) await t.test(label, async t => {
    const env = identityEnvironment(), f = fakeIdentityCapy(t), crew = await connection(env, 'tundra_crew');
    const { worker_id, worker_token } = await crew.worker('Build'), threadId = 'thread_harbor';
    f.threads.set(threadId, { projectId: HARBOR, messages: [] });
    await crew.tool('bridge_owner_claim', { worker_id, worker_token, resource_kind: 'thread', resource_id: threadId });
    const args = { threadId, text: 'Continue', clientKey: 'send-1', bridge_owner: { worker_id, worker_token, epoch: 1, request_id: 'send-1' } };
    f.intercept(c => c.method === 'POST' ? response() : null);
    const answer = (await crew.tool('capy_message_send', args)).structuredContent;
    assert.deepEqual({ error: answer.error, state: answer.bridge_ownership.state }, {
      error: { code: 'upstream_http_error', status, ...details, ...(uncertain ? { writeMayHaveSucceeded: true } : {}) },
      state: uncertain ? 'uncertain' : 'not_applied',
    });
    await crew.tool('capy_message_send', args);
    assert.equal(f.calls.filter(c => c.method === 'POST').length, 1);
    f.intercept(() => response());
    assert.deepEqual((await crew.tool('capy_thread_get', { threadId })).structuredContent.error, { code: 'upstream_http_error', status, ...details });
  });
});

test('a held 403 with invalid UTF-8 is uncertain with or without ownership', async t => {
  for (const guarded of [true, false]) await t.test(guarded ? 'owned write' : 'plain write', async t => {
    const env = identityEnvironment(guarded), f = fakeIdentityCapy(t), crew = await connection(env, 'tundra_crew');
    const threadId = 'thread_harbor', args = { threadId, text: 'Continue', clientKey: 'send-1' };
    f.threads.set(threadId, { projectId: HARBOR, messages: [] });
    if (guarded) {
      const { worker_id, worker_token } = await crew.worker('Build');
      await crew.tool('bridge_owner_claim', { worker_id, worker_token, resource_kind: 'thread', resource_id: threadId });
      args.bridge_owner = { worker_id, worker_token, epoch: 1, request_id: 'send-1' };
    }
    const body = Buffer.concat([Buffer.from('{"_tag":"capy/Device'), Buffer.from([0xff]), Buffer.from('ccessDenied","held":true}')]);
    f.intercept(c => c.method === 'POST' ? new Response(body, { status: 403 }) : null);
    const answer = (await crew.tool('capy_message_send', args)).structuredContent;
    assert.deepEqual({ error: answer.error, state: answer.bridge_ownership?.state }, {
      error: { code: 'upstream_http_error', status: 403, writeMayHaveSucceeded: true },
      state: guarded ? 'uncertain' : undefined,
    });
    assert.equal(f.calls.filter(c => c.method === 'POST').length, 1);
  });
});

test('the ownership gateway cannot release a fence on a missing or non-4xx HTTP status', async t => {
  const env = identityEnvironment(), f = fakeIdentityCapy(t), crew = await connection(env, 'tundra_crew');
  const { worker_id, worker_token } = await crew.worker('Build');
  for (const [i, extra] of [{}, { status: 503 }].entries()) {
    const threadId = 'thread_' + i, request_id = 'send-' + i;
    f.threads.set(threadId, { projectId: HARBOR, messages: [] });
    await crew.tool('bridge_owner_claim', { worker_id, worker_token, resource_kind: 'thread', resource_id: threadId });
    const [tool] = guardedCapyTools(crew.resolved, [{
      name: 'capy_message_send', inputSchema: { type: 'object' }, annotations: { readOnlyHint: false }, description: '',
      run: () => failure('upstream_http_error', extra),
    }]);
    const answer = await tool.run(crew.resolved, { threadId, text: 'Continue', clientKey: request_id,
      bridge_owner: { worker_id, worker_token, epoch: 1, request_id } }, crew.grant);
    assert.equal(answer.structuredContent.bridge_ownership.state, 'uncertain');
  }
});

test('ordinary create tool binds its owner before returning and duplicate requests create nothing new', async t => {
  const env = { ...identityEnvironment(), CAPY_EXECUTION_TARGETS_ENABLED: 'true', CAPY_OPTIONAL_WRITES: 'capy_automation_update' };
  const f = fakeIdentityCapy(t), crew = await connection(env, 'tundra_crew');
  const a = await crew.worker('Build');
  f.intercept(call => call.path === '/api/v1/threads' && call.method === 'POST' ? Response.json({ id: 'thread_created', projectId: HARBOR }) : null);
  const args = { projectId: HARBOR, requestId: 'create-1', message: 'Build this feature.', dock: 'dock_1',
    bridge_owner: { worker_id: a.worker_id, worker_token: a.worker_token, request_id: 'create-1' } };
  const tools = await crew.catalog();
  assert.ok(!tools.some(tool => tool.name === 'capy_automation_update'));
  assert.ok(!('captainId' in tools.find(tool => tool.name === 'capy_thread_create').inputSchema.properties));
  assert.equal((await crew.tool('capy_thread_create', { ...args, captainId: 'jam_parent' })).structuredContent.error.code, 'invalid_arguments');
  const created = await crew.tool('capy_thread_create', args);
  assert.equal(created.isError, undefined);
  assert.equal(created.structuredContent.bridge_creation.state, 'applied');
  assert.equal(created.structuredContent.bridge_ownership.worker_id, a.worker_id);
  const stored = await env.DB.prepare('SELECT owner_worker_id FROM ownership_resources WHERE resource_id=?').bind('thread_created').first();
  assert.equal(stored.owner_worker_id, a.worker_id);
  const duplicate = await crew.tool('capy_thread_create', args);
  assert.equal(duplicate.structuredContent.bridge_creation.duplicate, true);
  const conflict = await crew.tool('capy_thread_create', { ...args, dock: 'dock_2' });
  assert.equal(conflict.structuredContent.error.code, 'ownership_idempotency_conflict');
  const posts = f.calls.filter(call => call.method === 'POST');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].body.dock, 'dock_1');
  assert.match(posts[0].body.requestId, /^bridge_[a-f0-9]{64}$/);
  assert.ok(!('bridge_owner' in posts[0].body));
});

test('disabling the feature after enrollment becomes read-only and does not bypass recorded owners', async t => {
  const env = identityEnvironment(), f = fakeIdentityCapy(t);
  f.threads.set('thread_harbor', { projectId: HARBOR, messages: [] });
  const conn = await connection(env, 'tundra_crew'), a = await conn.worker('Lead');
  await conn.tool('bridge_owner_claim', { resource_kind: 'thread', resource_id: 'thread_harbor', worker_id: a.worker_id, worker_token: a.worker_token });
  env.OWNERSHIP_ENABLED = 'false';
  const answer = await conn.tool('capy_message_send', { threadId: 'thread_harbor', text: 'Bypass the old owner?', clientKey: 'disabled-1' });
  assert.equal(answer.structuredContent.error.code, 'ownership_writes_suspended');
  assert.equal(f.calls.filter(x => x.method === 'POST').length, 0);
  assert.equal((await conn.tool('capy_thread_get', { threadId: 'thread_harbor' })).structuredContent.id, 'thread_harbor');
});

test('revocation during an indirect-resource preflight prevents an ordinary unguarded write', async t => {
  const env = identityEnvironment(false), f = fakeIdentityCapy(t), conn = await connection(env, 'kiwi_crew');
  f.threads.set('thread_harbor', { projectId: HARBOR, messages: [] });
  f.intercept(async call => { if (call.method === 'GET') await env.DB.prepare('DELETE FROM oauth_tokens WHERE grant_id=?').bind(conn.grant).run(); });
  const answer = await conn.tool('capy_message_send', { threadId: 'thread_harbor', text: 'Continue', clientKey: 'revoked' });
  assert.equal(answer.structuredContent.error.code, 'identity_unavailable');
  const full = await connection(env, 'legacy');
  f.intercept(async () => {
    await env.DB.prepare('DELETE FROM oauth_tokens WHERE grant_id=?').bind(full.grant).run();
    return Response.json({ id: 'jam_captain', projectId: HARBOR });
  });
  const create = await full.tool('capy_thread_create', { projectId: HARBOR, captainId: 'jam_captain', message: 'Build', requestId: 'revoked' });
  assert.equal(create.structuredContent.error.code, 'identity_unavailable');
  assert.equal(f.calls.filter(x => x.method === 'POST').length, 0);
});

test('Kiwi cannot point an issue at a Home thread or attach a file it cannot scope', async t => {
  const env = identityEnvironment(false), f = fakeIdentityCapy(t), kiwi = await connection(env, 'kiwi_crew');
  f.threads.set('thread_home', { projectId: HOME, messages: [] });
  f.threads.set('thread_harbor', { projectId: HARBOR, messages: [] });
  f.comments.set('HBR-1', { id: 'issue_one', projectId: HARBOR, comments: [] });
  const writes = () => f.calls.filter(c => c.method !== 'GET').length;
  const denied = await kiwi.tool('capy_issue_create', { projectId: HARBOR, title: 'Steer Home', assignees: [{ kind: 'thread', id: 'thread_home' }] });
  assert.equal(denied.structuredContent.error.code, 'project_not_permitted');
  const updated = await kiwi.tool('capy_issue_update', { code: 'HBR-1', assignees: [{ kind: 'user', id: 'user_kiwi_crew' }, { kind: 'thread', id: 'thread_home' }] });
  assert.equal(updated.structuredContent.error.code, 'project_not_permitted');
  for (const [name, args] of [['capy_issue_create', { projectId: HARBOR, title: 'Attach', files: [{ fileId: 'file_home', name: 'a.txt' }] }],
    ['capy_issue_comment', { code: 'HBR-1', body: 'See file', files: [{ fileId: 'file_home', name: 'a.txt' }] }]]) {
    assert.equal((await kiwi.tool(name, args)).structuredContent.error.code, 'files_not_project_scoped');
  }
  assert.equal(writes(), 0);
  f.intercept(call => call.method === 'POST' && call.path === '/api/v1/issues'
    ? Response.json({ id: 'issue_two', code: 'HBR-2', projectId: HARBOR, assignees: call.body.assignees }) : null);
  const allowed = await kiwi.tool('capy_issue_create', { projectId: HARBOR, title: 'Harbor work', assignees: [{ kind: 'thread', id: 'thread_harbor' }] });
  assert.equal(allowed.structuredContent.code, 'HBR-2');
  assert.equal(writes(), 1);
  assert.deepEqual(f.calls.find(c => c.method === 'POST').body.assignees, [{ kind: 'thread', id: 'thread_harbor' }]);
});
