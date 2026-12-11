import test from 'node:test';
import assert from 'node:assert/strict';
import { environment } from './d1.mjs';
import { legacyRpc, REDIRECT, registerClient, rpc, tokens } from './helpers.mjs';

const CLAUDE = 'https://claude.ai/api/mcp/auth_callback';
test('client apps are opt-in and registration never mixes their redirects', async () => {
  const env = environment();
  assert.equal((await registerClient(env, CLAUDE)).status, 400);
  env.OAUTH_CLIENTS = 'chatgpt,claude';
  assert.equal((await registerClient(env, CLAUDE, REDIRECT)).status, 400);
  assert.equal(env.DB.raw.prepare('SELECT count(*) AS n FROM oauth_clients').get().n, 0);
  for (const uri of [CLAUDE + '?x=1', CLAUDE + '#x', 'https://user@claude.ai/api/mcp/auth_callback',
    'https://claude.ai:8443/api/mcp/auth_callback', 'https://claude.ai.evil.example/api/mcp/auth_callback',
    'http://localhost:3000/callback', 'http://claude.ai/api/mcp/auth_callback']) {
    assert.equal((await registerClient(env, uri)).status, 400, uri);
  }
  assert.equal((await registerClient(env, CLAUDE)).status, 201);
  env.OAUTH_CLIENTS = 'chatgpt,typo';
  assert.equal((await registerClient(env, REDIRECT)).status, 400);
});

test('Claude uses OAuth and ordinary tools in both protocol eras, with no OpenAI events', async () => {
  const env = { ...environment(), OAUTH_CLIENTS: 'chatgpt,claude', DOT_ROUTING_ENABLED: 'true' };
  const access = (await tokens(env, 'claude-test-verifier-'.repeat(3), CLAUDE, 'test')).body.access_token;
  const initialized = await legacyRpc(env, access, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'ChatGPT', version: 'spoofed-label' } });
  assert.equal(initialized.status, 200);
  assert.ok(initialized.body.result.capabilities.tools);
  assert.equal(initialized.body.result.capabilities.events, undefined);
  const oldTools = await legacyRpc(env, access, 'tools/list');
  assert.ok(oldTools.body.result.tools.some(tool => tool.name === 'capy_thread_get'));
  const newTools = await rpc(env, access, 'tools/list');
  assert.deepEqual(newTools.body.result.tools.map(tool => tool.name), oldTools.body.result.tools.map(tool => tool.name));
  const result = await legacyRpc(env, access, 'tools/call', { name: 'bridge_worker_list', arguments: {} });
  assert.deepEqual(result.body.result.structuredContent, { workers: [] });
  assert.ok((await legacyRpc(env, access, 'events/list')).body.error);
  assert.ok((await rpc(env, access, 'events/list')).body.error);
});

test('MCP rejects untrusted browser Origins and keeps ChatGPT protocol policy', async () => {
  const env = environment(), access = (await tokens(env)).body.access_token;
  for (const origin of ['null', 'http://chatgpt.com', 'https://chatgpt.com:444', 'https://claude.ai', 'https://evil.example']) {
    assert.equal((await legacyRpc(env, access, 'tools/list', {}, origin)).status, 403, origin);
  }
  const incompatible = await legacyRpc(env, access, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'Claude', version: 'spoofed-label' } });
  assert.ok(incompatible.body.error, 'caller-controlled name must not enable another client protocol profile');
  assert.equal((await rpc(env, access, 'tools/list')).status, 200);
});
