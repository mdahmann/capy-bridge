import test from 'node:test';
import assert from 'node:assert/strict';
import { environment } from './d1.mjs';
import { call, tokens } from './helpers.mjs';

const SESSION = 'openai/session';
const metadata = session => ({
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
  ...(session === undefined ? {} : { [SESSION]: session }),
});

async function invoke(env, access, session, name, args = {}) {
  const response = await call(env, '/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
      Authorization: 'Bearer ' + access, 'mcp-protocol-version': '2026-07-28',
      'mcp-method': 'tools/call', 'mcp-name': name },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name, arguments: args, _meta: metadata(session) } }),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.ok(body.result, JSON.stringify(body.error));
  return body.result;
}

async function setup(t) {
  const env = environment();
  env.DOT_ROUTING_ENABLED = 'true';
  t.after(() => env.DB.raw.close());
  const signed = await tokens(env);
  return { env, access: signed.body.access_token };
}

test('HTTP registration associates the host conversation automatically without returning raw metadata', async t => {
  const { env, access } = await setup(t);
  const researchSession = 'private-research-conversation', buildSession = 'private-build-conversation';
  const register = (session, name) => invoke(env, access, session, 'bridge_worker_register', { name });
  const research = (await register(researchSession, 'Research')).structuredContent;
  const build = (await register(buildSession, 'Build')).structuredContent;
  assert.equal(research.chat_route.status, 'associated');
  assert.equal(build.chat_route.status, 'associated');
  assert.notEqual(research.chat_route.route_id, build.chat_route.route_id);

  const current = (await invoke(env, access, researchSession, 'bridge_current_chat')).structuredContent;
  assert.equal(current.status, 'available');
  assert.equal(current.correlation_only, true);
  assert.equal(current.route_id, research.chat_route.route_id);
  assert.deepEqual(current.workers.map(w => w.worker_id), [research.worker_id]);
  assert.equal(JSON.stringify(current).includes(researchSession), false);
  assert.equal(JSON.stringify(current).includes(research.worker_token), false);
  assert.equal(JSON.stringify(current).includes(build.worker_token), false);

  const otherSignIn = await tokens(env, 'q'.repeat(50));
  const other = (await invoke(env, otherSignIn.body.access_token, researchSession, 'bridge_current_chat')).structuredContent;
  assert.notEqual(other.route_id, current.route_id);
  assert.deepEqual(other.workers, []);
});

test('conversation metadata neither grants task authority nor replaces a valid worker capability', async t => {
  const { env, access } = await setup(t);
  const research = (await invoke(env, access, 'research-session', 'bridge_worker_register', { name: 'Research' })).structuredContent;
  const build = (await invoke(env, access, 'build-session', 'bridge_worker_register', { name: 'Build' })).structuredContent;
  const job = (await invoke(env, access, 'build-session', 'bridge_task_enqueue', {
    worker_id: build.worker_id, worker_token: build.worker_token,
    target_worker_id: research.worker_id, request_id: 'chat-correlation-001', prompt: 'Synthetic routing check',
  })).structuredContent;
  const current = (await invoke(env, access, 'research-session', 'bridge_current_chat')).structuredContent;
  assert.deepEqual(current.workers.map(w => w.worker_id), [research.worker_id]);
  for (const secret of [build.worker_token, research.worker_token, job.job_id, 'Synthetic routing check'])
    assert.equal(JSON.stringify(current).includes(secret), false);
  const wrong = { worker_id: research.worker_id, worker_token: 'x'.repeat(43), job_id: job.job_id };
  for (const [name, reason] of [['bridge_task_get', 'job_unavailable'], ['bridge_task_claim', 'job_not_claimable']]) {
    const denied = await invoke(env, access, 'research-session', name, wrong);
    assert.equal(denied.isError, true);
    assert.equal(denied.structuredContent.error.code, reason);
  }
  assert.equal(env.DB.raw.prepare('SELECT state FROM crew_jobs').get().state, 'queued');
  const forged = await invoke(env, access, 'research-session', 'bridge_task_claim', {
    worker_id: research.worker_id, worker_token: build.worker_token, job_id: job.job_id,
  });
  assert.equal(forged.isError, true);
  const legitimate = await invoke(env, access, 'changed-session-hint', 'bridge_task_claim', {
    worker_id: research.worker_id, worker_token: research.worker_token, job_id: job.job_id,
  });
  assert.notEqual(legitimate.isError, true);
  assert.ok(legitimate.structuredContent.lease_token);
});

test('missing host metadata preserves worker enrollment and a caller cannot select a chat through arguments', async t => {
  const { env, access } = await setup(t);
  const registered = await invoke(env, access, undefined, 'bridge_worker_register', { name: 'Manual' });
  assert.notEqual(registered.isError, true);
  assert.ok(registered.structuredContent.worker_token);
  assert.equal(registered.structuredContent.chat_route.status, 'unavailable');
  const current = (await invoke(env, access, undefined, 'bridge_current_chat')).structuredContent;
  assert.equal(current.status, 'unavailable');
  const supplied = await invoke(env, access, 'actual-session', 'bridge_current_chat', { chat_id: 'somebody-elses-chat' });
  assert.equal(supplied.isError, true);
});
