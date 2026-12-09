import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateWorkload, resourcePlanningTools } from '../src/resource-planning.mjs';

test('a four-machine monthly plan includes weighted awake time and each sleep wind-down', () => {
  const plan = estimateWorkload({ machine_size: 'large', machine_count: 4,
    awake_minutes_per_machine: 3 * 60 * 30, sleep_cycles_per_machine: 30 }).structuredContent;
  assert.deepEqual(plan.estimate, { active_machine_minutes: 86400, wind_down_machine_minutes: 960, total_machine_minutes: 87360 });
  assert.equal(plan.allowance.remaining_included_machine_minutes, null);
  assert.equal(plan.billing.additional_charge_usd, null);
  assert.equal(plan.admission.authorized, false);
  assert.equal(plan.admission.reserved, false);
});

test('shared readers on one machine are estimated as one machine and size weights are explicit', () => {
  const actual = Object.fromEntries(['small', 'medium', 'large', 'ultra'].map(machine_size => {
    const r = estimateWorkload({ machine_size, machine_count: 1, awake_minutes_per_machine: 60 }).structuredContent;
    return [machine_size, r.estimate.total_machine_minutes];
  }));
  assert.deepEqual(actual, { small: 62, medium: 124, large: 248, ultra: 496 });
});

test('the planner rejects unknown sizes, unbounded quantities, and invented balance or authorization fields', () => {
  const valid = { machine_size: 'small', machine_count: 1, awake_minutes_per_machine: 60 };
  for (const args of [null, [], Object.create(valid), { ...valid, machine_size: ['small'] },
    { ...valid, machine_size: new String('small') }, { ...valid, machine_size: { toString: 'small' } },
    { ...valid, machine_size: '__proto__' }, { ...valid, machine_size: 'hyper' },
    { ...valid, machine_count: 17 }, { ...valid, awake_minutes_per_machine: Infinity },
    { ...valid, awake_minutes_per_machine: -1 }, { ...valid, sleep_cycles_per_machine: 1489 },
    { ...valid, remaining_balance: 100 }, { ...valid, authorized: true }]) assert.equal(estimateWorkload(args).isError, true);
});

test('the optional planner performs no network or database work', async () => {
  assert.deepEqual(resourcePlanningTools({}), []);
  assert.deepEqual(resourcePlanningTools({ RESOURCE_PLANNING_ENABLED: 'TRUE' }), []);
  const [tool] = resourcePlanningTools({ RESOURCE_PLANNING_ENABLED: 'true' });
  const r = await tool.run({}, { machine_size: 'medium', machine_count: 2, awake_minutes_per_machine: 10, sleep_cycles_per_machine: 0 });
  assert.equal(r.structuredContent.estimate.total_machine_minutes, 40);
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.equal(tool.annotations.openWorldHint, false);
});
