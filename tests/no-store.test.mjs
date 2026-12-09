// The answers the router gives itself, outside any handler, are marked not to be stored, like the handlers' own.
import test from 'node:test';
import assert from 'node:assert/strict';
import { environment } from './d1.mjs';
import { call } from './helpers.mjs';

const check = async (response, status, body) => {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  if (body) assert.deepEqual(await response.json(), body);
};

test('health answers are not stored, healthy or not', async () => {
  const healthy = await call(environment(), '/health');
  await check(healthy, 200);
  assert.equal((await healthy.json()).status, 'ok');
  await check(await call({ ...environment(), TARGET: 'Not A Target' }, '/health'), 503);
  await check(await call({ ...environment(), CAPY_API_KEY: '' }, '/health'), 503);
});

test('an unknown path, a wrong method and a handler that failed are not stored', async t => {
  await check(await call(environment(), '/nowhere'), 404, { error: 'not_found' });
  await check(await call(environment(), '/health', { method: 'POST' }), 405, { error: 'not_found' });
  await check(await call(environment(), '/mcp'), 405, { error: 'not_found' });
  t.mock.method(console, 'error', () => {});
  const broken = { ...environment(), DB: { prepare() { throw new Error('database gone'); }, batch() { throw new Error('database gone'); } } };
  await check(await call(broken, '/register', { method: 'POST', body: JSON.stringify({ redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'] }) }), 503, { error: 'service_unavailable' });
});
