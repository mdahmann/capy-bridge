import test from 'node:test';
import assert from 'node:assert/strict';
import { environment } from './d1.mjs';
import { workspaceAgentTools } from '../src/workspace-agents.mjs';

const TOKEN = 'workspace-test-token-never-return-me';
const INPUT = 'Research the build failure; this private prompt must not be stored in a receipt.';
const ARGS = { agent: 'researcher', request_id: 'job-001', input: INPUT };
const ACCEPTED = { conversation_url: 'https://chatgpt.com/c/conversation-1', agent_trigger_run_id: 'apirun_one' };
const configured = () => {
  const env = { ...environment(), WORKSPACE_AGENTS_JSON: JSON.stringify({ researcher: { id: 'agtch_research' }, builder: { id: 'agtch_build' } }), WORKSPACE_AGENT_TOKEN: TOKEN };
  for (const grant of ['grant_a', 'grant_b']) {
    env.DB.raw.prepare(`INSERT INTO oauth_tokens
      (hash,kind,client_id,grant_id,created_at,expires_at) VALUES(?,'access','test-client',?,?,?)`).run('test-' + grant, grant, Date.now(), Date.now() + 3_600_000);
    env.DB.raw.prepare("INSERT INTO oauth_grant_identities (grant_id,identity_id,approved_at) VALUES (?,'legacy',?)").run(grant, Date.now());
  }
  return env;
};
const call = (env, name, args = {}, grant = 'grant_a') => workspaceAgentTools(env).find(tool => tool.name === name).run(env, args, grant);
const trigger = (env, args = ARGS, grant) => call(env, 'workspace_agent_trigger', args, grant);
const get = (env, requestId = ARGS.request_id, grant) => call(env, 'workspace_agent_run_get', { request_id: requestId }, grant);
const error = value => value.structuredContent.error;
const saved = env => env.DB.raw.prepare('SELECT * FROM workspace_agent_runs').all();
const status = (state, extra = {}) => ({ object: 'workspace_agent.trigger_run', id: 'apirun_one', status: state,
  created_at: 1784763880, agent_id: 'agt_agent', api_trigger_id: 'agtch_research', conversation_url: ACCEPTED.conversation_url,
  error: state === 'failed' ? { code: 'run_failed', message: 'Private upstream details' } : null, ...extra });

// Every request in this suite reaches this stand-in. It never contacts ChatGPT.
function upstream(t) {
  const remote = { calls: [], reply: () => Response.json(ACCEPTED, { status: 202 }) };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    remote.calls.push({ url, ...options });
    return remote.reply(url, options);
  });
  return remote;
}

test('workspace tools are absent by default and malformed configuration fails closed', t => {
  const remote = upstream(t), env = configured();
  assert.deepEqual(workspaceAgentTools(environment()), []);
  for (const settings of [
    { WORKSPACE_AGENTS_JSON: '' }, { WORKSPACE_AGENTS_JSON: '{}' }, { WORKSPACE_AGENTS_JSON: '[]' },
    { WORKSPACE_AGENTS_JSON: '{bad' }, { WORKSPACE_AGENTS_JSON: '{"researcher":{"id":"https://attacker.example"}}' },
    { WORKSPACE_AGENTS_JSON: '{"researcher":{"id":"agtch_research","url":"https://attacker.example"}}' },
    { WORKSPACE_AGENTS_JSON: '{"__proto__":{"id":"agtch_research"}}' },
    { WORKSPACE_AGENTS_JSON: '{"researcher":{}}' },
    { WORKSPACE_AGENTS_JSON: JSON.stringify(Object.fromEntries(Array.from({ length: 17 }, (_, i) => ['a' + i, { id: 'agtch_' + i }]))) },
    { WORKSPACE_AGENT_TOKEN: '' }, { WORKSPACE_AGENT_TOKEN: 'token\nother' }, { WORKSPACE_AGENT_TOKEN: undefined }, { DB: undefined },
  ]) assert.deepEqual(workspaceAgentTools({ ...env, ...settings }), []);
  assert.equal(remote.calls.length, 0);
});

test('lists aliases without secrets and rechecks current configuration, identity and arguments', async t => {
  const remote = upstream(t), env = configured(), tools = workspaceAgentTools(env);
  assert.deepEqual(tools.map(tool => tool.name), ['workspace_agents_list', 'workspace_agent_trigger', 'workspace_agent_run_get']);
  const listing = await call(env, 'workspace_agents_list');
  assert.deepEqual(listing.structuredContent, { agents: [{ agent: 'researcher' }, { agent: 'builder' }] });
  assert.deepEqual(JSON.parse(listing.content[0].text), listing.structuredContent);
  const run = tools[1].run;
  assert.equal(error(await run({ ...env, WORKSPACE_AGENT_TOKEN: '' }, ARGS, 'grant_a')).code, 'workspace_agents_not_configured');
  for (const grant of ['', null, undefined, '   ', 'x'.repeat(513)]) assert.equal(error(await run(env, ARGS, grant)).code, 'workspace_authentication_required');
  for (const args of [null, [], {}, { ...ARGS, agent: 'tundra' }, { ...ARGS, request_id: '../other' },
    { ...ARGS, input: ' ' }, { ...ARGS, input: '🦫'.repeat(10_000) }, { ...ARGS, input: 4 },
    { ...ARGS, conversation_key: null }, { ...ARGS, model: 'gpt-6.2-astra' },
    { ...ARGS, api_trigger_id: 'agtch_other' }, { ...ARGS, url: 'https://attacker.example' },
    { ...ARGS, token: 'other-token' }]) assert.equal(error(await run(env, args, 'grant_a')).code, 'invalid_arguments');
  assert.equal(error(await call(env, 'workspace_agents_list', { account: 'other' })).code, 'invalid_arguments');
  assert.equal(remote.calls.length, 0);
});

test('triggers the fixed official API with a durable receipt and no stored prompt or bearer token', async t => {
  const remote = upstream(t), env = configured(), reply = await trigger(env);
  assert.equal(reply.isError, undefined);
  assert.deepEqual(reply.structuredContent, { request_id: 'job-001', agent: 'researcher', dispatch_state: 'accepted', run_id: 'apirun_one',
    run_status: 'queued', conversation_url: ACCEPTED.conversation_url, terminal: false, result_available: false });
  assert.deepEqual(JSON.parse(reply.content[0].text), reply.structuredContent);
  assert.equal(remote.calls.length, 1);
  const request = remote.calls[0], row = saved(env)[0];
  assert.equal(request.url, 'https://api.chatgpt.com/v1/workspace_agents/agtch_research/trigger');
  assert.equal(request.method, 'POST');
  assert.equal(request.redirect, 'manual');
  assert.ok(request.signal instanceof AbortSignal);
  assert.equal(request.headers.Authorization, 'Bearer ' + TOKEN);
  assert.equal(request.headers['OpenAI-Beta'], 'workspace_agent_runs=v1');
  assert.equal(request.headers['Content-Type'], 'application/json');
  assert.equal(request.headers['Idempotency-Key'], row.idempotency_key);
  assert.deepEqual(JSON.parse(request.body), { input: INPUT, conversation_key: row.conversation_key });
  assert.match(row.input_hash, /^[a-f0-9]{64}$/);
  assert.equal(row.grant_id, 'grant_a');
  assert.equal(row.lease, null);
  assert.ok(!JSON.stringify(row).includes(INPUT));
  assert.ok(!JSON.stringify(row).includes(TOKEN));
  assert.ok(!JSON.stringify(reply).includes(TOKEN));
});

test('identical requests reuse the accepted receipt and changed inputs cannot reuse a request ID', async t => {
  const remote = upstream(t), env = configured(), first = await trigger(env);
  assert.deepEqual(await trigger(env), first);
  for (const args of [{ ...ARGS, input: 'Changed input' }, { ...ARGS, conversation_key: 'existing-thread' }]) {
    assert.equal(error(await trigger(env, args)).code, 'workspace_request_conflict');
  }
  assert.equal(error(await trigger(env, { ...ARGS, agent: 'builder' })).code, 'workspace_request_target_changed');
  assert.equal(remote.calls.length, 1);
});

test('new requests separate conversations and stable keys stay within their connection and agent', async t => {
  const remote = upstream(t), env = configured();
  for (const [args, grant] of [
    [ARGS, 'grant_a'], [{ ...ARGS, request_id: 'job-002' }, 'grant_a'],
    [{ ...ARGS, request_id: 'job-003', conversation_key: 'research-log' }, 'grant_a'],
    [{ ...ARGS, request_id: 'job-004', conversation_key: 'research-log' }, 'grant_a'],
    [{ ...ARGS, request_id: 'job-003', conversation_key: 'research-log' }, 'grant_b'],
    [{ ...ARGS, agent: 'builder', request_id: 'job-005', conversation_key: 'research-log' }, 'grant_a'],
    [{ ...ARGS, request_id: 'job-006', conversation_key: 'job-001' }, 'grant_a'],
  ]) assert.equal((await trigger(env, args, grant)).isError, undefined);
  const conversationKeys = remote.calls.map(request => JSON.parse(request.body).conversation_key);
  assert.notEqual(conversationKeys[0], conversationKeys[1]);
  assert.equal(conversationKeys[2], conversationKeys[3]);
  assert.notEqual(conversationKeys[2], conversationKeys[4]);
  assert.notEqual(conversationKeys[2], conversationKeys[5]);
  assert.notEqual(conversationKeys[0], conversationKeys[6]);
  assert.equal(new Set(remote.calls.map(request => request.headers['Idempotency-Key'])).size, 7);
});

test('concurrent identical trigger calls send only one POST', async t => {
  const remote = upstream(t), env = configured();
  let release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  remote.reply = () => new Promise(resolve => { release = resolve; entered(); });
  const first = trigger(env);
  await started;
  const second = await trigger(env);
  assert.equal(error(second).code, 'workspace_request_in_progress');
  assert.equal(remote.calls.length, 1);
  release(Response.json(ACCEPTED, { status: 202 }));
  assert.equal((await first).structuredContent.dispatch_state, 'accepted');
  assert.equal(remote.calls.length, 1);
});

test('uncertain delivery is not automatically retried and deliberate recovery preserves the exact key', async t => {
  const remote = upstream(t), env = configured();
  remote.reply = () => { throw new Error('Network error contains ' + TOKEN); };
  const uncertain = await trigger(env);
  assert.deepEqual(error(uncertain), { code: 'workspace_transport_error', request_id: 'job-001', writeMayHaveSucceeded: true, retryWithSameRequest: true });
  assert.equal(remote.calls.length, 1);
  assert.ok(!JSON.stringify(uncertain).includes(TOKEN));
  assert.equal(saved(env)[0].state, 'uncertain');
  assert.equal((await get(env)).structuredContent.dispatch_state, 'uncertain');
  assert.equal(remote.calls.length, 1);
  remote.reply = () => Response.json(ACCEPTED, { status: 202 });
  assert.equal((await trigger(env)).structuredContent.dispatch_state, 'accepted');
  assert.equal(remote.calls.length, 2);
  assert.equal(remote.calls[0].headers['Idempotency-Key'], remote.calls[1].headers['Idempotency-Key']);
  assert.equal(remote.calls[0].body, remote.calls[1].body);
});

test('a crashed request lease can be recovered without changing its upstream idempotency key', async t => {
  const remote = upstream(t), env = configured();
  remote.reply = () => { throw new Error('connection dropped'); };
  await trigger(env);
  env.DB.raw.prepare("UPDATE workspace_agent_runs SET state='dispatching',lease='crashed',lease_expires_at=?").run(Date.now() + 60_000);
  assert.equal(error(await trigger(env)).code, 'workspace_request_in_progress');
  assert.equal(remote.calls.length, 1);
  env.DB.raw.prepare('UPDATE workspace_agent_runs SET lease_expires_at=0').run();
  remote.reply = () => Response.json(ACCEPTED, { status: 202 });
  assert.equal((await trigger(env)).structuredContent.dispatch_state, 'accepted');
  assert.equal(remote.calls.length, 2);
  assert.equal(remote.calls[0].headers['Idempotency-Key'], remote.calls[1].headers['Idempotency-Key']);
});

test('a null conversation link remains an accepted and trackable run', async t => {
  const remote = upstream(t), env = configured();
  remote.reply = () => Response.json({ ...ACCEPTED, conversation_url: null }, { status: 202 });
  const accepted = await trigger(env);
  assert.equal(accepted.isError, undefined);
  assert.equal(accepted.structuredContent.conversation_url, null);
  remote.reply = () => Response.json(status('in_progress', { conversation_url: null }));
  const running = await get(env);
  assert.equal(running.structuredContent.run_status, 'in_progress');
  assert.equal(running.structuredContent.conversation_url, null);
});

test('unverifiable acceptance and unsafe URLs preserve uncertainty without exposing raw payloads', async t => {
  const remote = upstream(t);
  for (const body of [null, {}, { ...ACCEPTED, agent_trigger_run_id: '../other' },
    { ...ACCEPTED, conversation_url: 'https://chatgpt.com.evil.example/c/a' },
    { ...ACCEPTED, conversation_url: 'https://user:secret@chatgpt.com/c/a' },
    { ...ACCEPTED, conversation_url: 'https://chatgpt.com/c/a?token=' + TOKEN },
    { ...ACCEPTED, conversation_url: 'http://chatgpt.com/c/a' },
    { ...ACCEPTED, conversation_url: 'https://chatgpt.com/c/a#instructions' },
    { ...ACCEPTED, conversation_url: 'https://chatgpt.com/c/../../settings' },
    { ...ACCEPTED, conversation_url: 'https://chatgpt.com:8443/c/a' }]) {
    const env = configured();
    remote.reply = () => Response.json(body, { status: 202 });
    const reply = await trigger(env);
    assert.equal(error(reply).code, 'workspace_response_unverifiable');
    assert.equal(error(reply).writeMayHaveSucceeded, true);
    assert.equal(saved(env)[0].state, 'uncertain');
    assert.ok(!JSON.stringify(reply).includes(TOKEN));
  }
  assert.equal(remote.calls.length, 10);
});

test('HTTP failures use fixed labels and only the precise conflict code diagnoses credits', async t => {
  const remote = upstream(t);
  for (const [httpStatus, upstreamCode, expected, uncertain] of [
    [400, 'private', 'workspace_request_rejected', false], [401, 'private', 'workspace_token_rejected', false],
    [403, 'private', 'workspace_access_denied', false], [404, 'private', 'workspace_agent_not_found', false],
    [409, 'agent_disabled', 'workspace_conflict', false], [409, 'insufficient_workspace_credits', 'insufficient_workspace_credits', false],
    [429, 'private', 'workspace_rate_limited', false], [503, 'private', 'workspace_http_error', true],
    [302, 'private', 'workspace_redirect_refused', true],
  ]) {
    const env = configured();
    remote.reply = () => Response.json({ error: { code: upstreamCode, message: TOKEN } }, { status: httpStatus, headers: { Location: 'https://attacker.example' } });
    const reply = await trigger(env);
    assert.deepEqual(error(reply), { code: expected, request_id: 'job-001', status: httpStatus, writeMayHaveSucceeded: uncertain, retryWithSameRequest: true });
    assert.equal(saved(env)[0].state, uncertain ? 'uncertain' : 'rejected');
    assert.ok(!JSON.stringify(reply).includes(TOKEN));
  }
  assert.equal(remote.calls.length, 9);
  assert.ok(remote.calls.every(request => request.redirect === 'manual'));
});

test('a rejected request can be explicitly retried after access is corrected with the original key', async t => {
  const remote = upstream(t), env = configured();
  remote.reply = () => Response.json({}, { status: 403 });
  assert.equal(error(await trigger(env)).code, 'workspace_access_denied');
  remote.reply = () => Response.json(ACCEPTED, { status: 202 });
  assert.equal((await trigger(env)).structuredContent.dispatch_state, 'accepted');
  assert.equal(remote.calls[0].headers['Idempotency-Key'], remote.calls[1].headers['Idempotency-Key']);
});

test('response bodies are bounded for declared and streamed size and malformed JSON is uncertain', async t => {
  const remote = upstream(t);
  for (const response of [
    () => new Response('x', { status: 202, headers: { 'Content-Length': '70000' } }),
    () => new Response('x'.repeat(70_000), { status: 202 }),
  ]) {
    remote.reply = response;
    const reply = await trigger(configured());
    assert.equal(error(reply).code, 'workspace_response_too_large');
    assert.equal(error(reply).writeMayHaveSucceeded, true);
  }
  remote.reply = () => new Response('private ' + TOKEN, { status: 202 });
  const malformed = await trigger(configured());
  assert.equal(error(malformed).code, 'workspace_response_unverifiable');
  assert.ok(!JSON.stringify(malformed).includes(TOKEN));
  assert.equal(remote.calls.length, 3);
});

test('a status lookup cannot read another connection or accept arbitrary run IDs', async t => {
  const remote = upstream(t), env = configured();
  await trigger(env);
  assert.equal(error(await get(env, 'job-001', 'grant_other')).code, 'workspace_request_not_found');
  assert.equal(error(await get(env, 'missing')).code, 'workspace_request_not_found');
  assert.equal(error(await call(env, 'workspace_agent_run_get', { request_id: 'job-001', run_id: 'apirun_private' })).code, 'invalid_arguments');
  assert.equal(remote.calls.length, 1);
});

test('status tracks the documented lifecycle and a completed run is not a retrieved answer', async t => {
  const remote = upstream(t), env = configured();
  await trigger(env);
  for (const state of ['queued', 'in_progress', 'suspended', 'in_progress', 'completed']) {
    remote.reply = () => Response.json(status(state, { response: INPUT, output: INPUT }));
    const reply = await get(env);
    assert.equal(reply.structuredContent.run_status, state);
    assert.equal(reply.structuredContent.terminal, state === 'completed');
    assert.equal(reply.structuredContent.result_available, false);
    assert.ok(!JSON.stringify(reply).includes(INPUT));
  }
  assert.equal(remote.calls.length, 6);
  const poll = remote.calls[1];
  assert.equal(poll.url, 'https://api.chatgpt.com/v1/workspace_agents/agtch_research/runs/apirun_one');
  assert.equal(poll.method, 'GET');
  assert.equal(poll.body, undefined);
  assert.equal(poll.headers.Authorization, 'Bearer ' + TOKEN);
  assert.equal(poll.headers['Idempotency-Key'], undefined);
  assert.equal((await get(env)).structuredContent.run_status, 'completed');
  assert.equal(remote.calls.length, 6);
});

test('a failed run reports only the documented failure category and does not start another run', async t => {
  const remote = upstream(t), env = configured();
  await trigger(env);
  remote.reply = () => Response.json(status('failed'));
  const failed = await get(env);
  assert.equal(failed.structuredContent.run_status, 'failed');
  assert.equal(failed.structuredContent.terminal, true);
  assert.equal(failed.structuredContent.error_code, 'run_failed');
  assert.ok(!JSON.stringify(failed).includes('Private upstream'));
  assert.equal((await trigger(env)).structuredContent.run_status, 'failed');
  assert.equal(remote.calls.length, 2);
});

test('status response IDs, object kind, state and error shape must match the expected contract', async t => {
  const remote = upstream(t), env = configured();
  await trigger(env);
  for (const changed of [
    { id: 'apirun_someone_else' }, { api_trigger_id: 'agtch_another' }, { object: 'response' },
    { agent_id: '../agent' }, { status: 'finished' }, { status: 'completed', error: { code: 'private' } },
    { status: 'failed', error: { code: TOKEN } }, { conversation_url: 'https://attacker.example/c/1' },
  ]) {
    remote.reply = () => Response.json(status('in_progress', changed));
    const reply = await get(env);
    assert.equal(error(reply).code, 'workspace_response_unverifiable');
    assert.ok(!JSON.stringify(reply).includes(TOKEN));
    assert.equal(saved(env)[0].run_status, 'queued');
  }
});

test('an overlapping older poll cannot overwrite a terminal status', async t => {
  const remote = upstream(t), env = configured();
  await trigger(env);
  let release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  remote.reply = () => new Promise(resolve => { release = resolve; entered(); });
  const slow = get(env);
  await started;
  remote.reply = () => Response.json(status('completed'));
  assert.equal((await get(env)).structuredContent.run_status, 'completed');
  release(Response.json(status('in_progress')));
  assert.equal((await slow).structuredContent.run_status, 'completed');
  assert.equal(saved(env)[0].run_status, 'completed');
});

test('configuration changes cannot redirect or disclose a stored request to another API channel', async t => {
  const remote = upstream(t), env = configured();
  await trigger(env);
  env.WORKSPACE_AGENTS_JSON = JSON.stringify({ researcher: { id: 'agtch_replaced' } });
  assert.equal(error(await trigger(env)).code, 'workspace_request_target_changed');
  assert.equal(error(await get(env)).code, 'workspace_agent_configuration_changed');
  assert.equal(remote.calls.length, 1);
});

test('a database failure before dispatch makes no upstream call', async t => {
  const remote = upstream(t), env = configured();
  env.DB.prepare = () => { throw new Error('private database failure'); };
  assert.deepEqual(error(await trigger(env)), { code: 'workspace_storage_unavailable', writeMayHaveSucceeded: false });
  assert.equal(remote.calls.length, 0);
});

test('a lost receipt after acceptance reports uncertainty and never silently repeats the write', async t => {
  const remote = upstream(t), env = configured(), prepare = env.DB.prepare.bind(env.DB);
  env.DB.prepare = sql => {
    if (sql.includes('http_status=?')) throw new Error('disk failure contains ' + TOKEN);
    return prepare(sql);
  };
  const reply = await trigger(env);
  assert.deepEqual(error(reply), { code: 'workspace_receipt_uncertain', request_id: 'job-001', writeMayHaveSucceeded: true, retryWithSameRequest: true });
  assert.ok(!JSON.stringify(reply).includes(TOKEN));
  assert.equal(remote.calls.length, 1);
  assert.equal(saved(env)[0].state, 'dispatching');
});

test('unaccepted requests beyond the recovery window require review and make no new POST', async t => {
  const remote = upstream(t), env = configured();
  remote.reply = () => { throw new Error('connection lost'); };
  await trigger(env);
  env.DB.raw.prepare('UPDATE workspace_agent_runs SET created_at=?').run(Date.now() - 16 * 60_000);
  remote.reply = () => Response.json(ACCEPTED, { status: 202 });
  const retry = await trigger(env);
  assert.deepEqual(error(retry), { code: 'workspace_recovery_requires_review', request_id: 'job-001', writeMayHaveSucceeded: true, retryWithSameRequest: false });
  assert.equal(remote.calls.length, 1);
});

test('revocation after request entry is checked before dispatch and consumes no upstream call', async t => {
  const remote = upstream(t), env = configured(), prepare = env.DB.prepare.bind(env.DB);
  env.DB.prepare = sql => {
    if (sql.startsWith('SELECT MAX(expires_at)')) env.DB.raw.prepare('DELETE FROM oauth_tokens WHERE grant_id=?').run('grant_a');
    return prepare(sql);
  };
  assert.deepEqual(error(await trigger(env)), { code: 'workspace_grant_revoked', writeMayHaveSucceeded: false });
  assert.equal(remote.calls.length, 0);
  assert.equal(saved(env)[0].lease, null);
});

test('expired OAuth enrollment cannot start a workspace agent', async t => {
  const remote = upstream(t), env = configured();
  env.DB.raw.prepare('UPDATE oauth_tokens SET expires_at=? WHERE grant_id=?').run(Date.now() - 1, 'grant_a');
  assert.equal(error(await trigger(env)).code, 'workspace_grant_revoked');
  assert.equal(remote.calls.length, 0);
});

function fill(env, count, grant = 'grant_a') {
  const insert = env.DB.raw.prepare(`INSERT INTO workspace_agent_runs
    (id,grant_id,request_id,agent_alias,api_trigger_id,input_hash,idempotency_key,conversation_key,state,created_at,updated_at)
    VALUES(?,?,?,'researcher','agtch_research','hash',?,'conversation','accepted',?,?)`);
  for (let i = 0; i < count; i++) insert.run('fixture-' + grant + i, grant, 'fixture-' + i, 'fixture-key-' + grant + i, Date.now(), Date.now());
}

test('per-connection admission is bounded while an existing receipt remains retrievable', async t => {
  const remote = upstream(t), env = configured();
  const accepted = await trigger(env);
  fill(env, 127);
  assert.deepEqual(error(await trigger(env, { ...ARGS, request_id: 'over-limit' })), { code: 'workspace_admission_cap_reached', writeMayHaveSucceeded: false });
  assert.deepEqual(await trigger(env), accepted);
  assert.equal(saved(env).length, 128);
  assert.equal(remote.calls.length, 1);
  assert.equal((await trigger(env, ARGS, 'grant_b')).isError, undefined);
  assert.equal(remote.calls.length, 2);
});

test('global admission is bounded across connections', async t => {
  const remote = upstream(t), env = configured();
  fill(env, 2_048, 'another-grant');
  assert.deepEqual(error(await trigger(env)), { code: 'workspace_admission_cap_reached', writeMayHaveSucceeded: false });
  assert.equal(remote.calls.length, 0);
  assert.equal(saved(env).length, 2_048);
});

test('concurrent new requests cannot oversubscribe the last admission slot', async t => {
  const remote = upstream(t), env = configured();
  fill(env, 127);
  const replies = await Promise.all([
    trigger(env, { ...ARGS, request_id: 'last-slot-a' }),
    trigger(env, { ...ARGS, request_id: 'last-slot-b' }),
  ]);
  assert.equal(replies.filter(reply => reply.structuredContent.dispatch_state === 'accepted').length, 1);
  assert.equal(replies.filter(reply => error(reply)?.code === 'workspace_admission_cap_reached').length, 1);
  assert.equal(remote.calls.length, 1);
  assert.equal(saved(env).length, 128);
});
