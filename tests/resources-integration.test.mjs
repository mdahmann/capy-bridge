import test from 'node:test';
import assert from 'node:assert/strict';
import { environment } from './d1.mjs';
import { rpc, tokens } from './helpers.mjs';

test('MCP exposes scoped usage and planning without allowing a caller to widen the reporting scope', async t => {
  const env = { ...environment(), DOT_ROUTING_ENABLED: 'true', RESOURCE_PLANNING_ENABLED: 'true',
    CAPY_USAGE_ENABLED: 'true', CAPY_USAGE_SCOPE_JSON: JSON.stringify({ mode: 'projects', projectIds: ['project_synthetic'] }) };
  t.after(() => env.DB.raw.close());
  const { body: signed } = await tokens(env), access = signed.access_token;
  const listed = (await rpc(env, access, 'tools/list')).body.result.tools.map(x => x.name);
  assert.ok(listed.includes('capy_usage_overview'));
  assert.ok(listed.includes('capy_usage_series'));
  assert.ok(listed.includes('bridge_workload_estimate'));
  assert.equal(listed.includes('capy_usage_balance'), false);

  const estimate = (await rpc(env, access, 'tools/call', { name: 'bridge_workload_estimate',
    arguments: { machine_size: 'large', machine_count: 4, awake_minutes_per_machine: 5400, sleep_cycles_per_machine: 30 } })).body.result;
  assert.deepEqual(estimate.structuredContent.estimate, { active_machine_minutes: 86400, wind_down_machine_minutes: 960, total_machine_minutes: 87360 });
  assert.equal(estimate.structuredContent.allowance.remaining_included_machine_minutes, null);
  assert.equal(estimate.structuredContent.admission.reserved, false);
  assert.equal(estimate.structuredContent.admission.authorized, false);
  assert.equal(estimate.structuredContent.billing.additional_charge_usd, null);
  const widened = (await rpc(env, access, 'tools/call', { name: 'capy_usage_overview',
    arguments: { projectIds: ['project_other'], mode: 'fleet' } })).body.result;
  assert.equal(widened.isError, true);
  assert.equal(widened.structuredContent.error.code, 'invalid_arguments');
  const balance = (await rpc(env, access, 'tools/call', { name: 'capy_usage_balance', arguments: {} })).body;
  assert.equal(balance.error.data.reason, 'unknown_tool');

  const status = (await rpc(env, access, 'tools/call', { name: 'bridge_status', arguments: {} })).body.result.structuredContent;
  assert.equal(status.health_scope, 'legacy_capy_events');
  assert.equal(status.crew.enabled, true);
  assert.equal(status.crew.workers.active, 0);
  assert.equal(status.crew.delivery.chat_wake, 'not_observed');
});
