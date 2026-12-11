import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateWorkload, resourcePlanningTools } from '../src/resource-planning.mjs';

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
