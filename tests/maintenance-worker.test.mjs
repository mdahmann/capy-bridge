import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import worker from '../src/maintenance-worker.mjs';

// Any use of a binding, the network or the execution context throws here.
const untouchable = new Proxy({}, { get(_, key) { throw new Error('maintenance touched ' + String(key)); } });

test('every route and method gets the same 503 and nothing is touched', async () => {
  const fetched = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('maintenance made a request'); };
  try {
    for (const [method, path] of [['GET', '/health'], ['POST', '/mcp'], ['POST', '/register'], ['GET', '/authorize?client_id=x'], ['POST', '/token'],
      ['GET', '/approve'], ['POST', '/approve'], ['GET', '/owner-recovery'], ['GET', '/.well-known/oauth-authorization-server'], ['DELETE', '/anything']]) {
      const response = await worker.fetch(new Request('https://bridge.example' + path, { method, headers: { Authorization: 'Bearer x' } }), untouchable, untouchable);
      assert.equal(response.status, 503, method + ' ' + path);
      assert.equal(response.headers.get('Retry-After'), '60');
      assert.equal(response.headers.get('Cache-Control'), 'no-store');
      assert.equal(response.headers.get('WWW-Authenticate'), null);
      assert.deepEqual(await response.json(), { service: 'capy-wake-bridge', status: 'maintenance' });
    }
  } finally { globalThis.fetch = fetched; }
});

test('the scheduled run does nothing', async () => {
  assert.equal(await worker.scheduled(untouchable, untouchable, untouchable), undefined);
});

test('it is one self-contained file', () => {
  assert.doesNotMatch(readFileSync(new URL('../src/maintenance-worker.mjs', import.meta.url), 'utf8'), /^import |\bawait\b|\benv\b|globalThis/m);
});
