// Planning arithmetic only. This tool neither observes a billing allowance nor admits a run.
// Capy charges one machine minute per 4 GB of RAM per awake minute, plus two minutes per sleep.
const SIZES = Object.freeze({ small: { ram_gb: 4, multiplier: 1 }, medium: { ram_gb: 8, multiplier: 2 },
  large: { ram_gb: 16, multiplier: 4 }, ultra: { ram_gb: 32, multiplier: 8 } });
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const integer = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
const output = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value });

export function estimateWorkload(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args) ||
      ![null, Object.prototype].includes(Object.getPrototypeOf(args)) ||
      !['machine_size', 'machine_count', 'awake_minutes_per_machine'].every(key => own(args, key)) ||
      Object.keys(args).some(key => !['machine_size', 'machine_count', 'awake_minutes_per_machine', 'sleep_cycles_per_machine'].includes(key)) ||
      typeof args.machine_size !== 'string' || !own(SIZES, args.machine_size) || !integer(args.machine_count, 1, 16) ||
      !integer(args.awake_minutes_per_machine, 1, 44640) ||
      (args.sleep_cycles_per_machine !== undefined && !integer(args.sleep_cycles_per_machine, 0, 1488))) {
    return { ...output({ error: { code: 'invalid_arguments' } }), isError: true };
  }
  const size = SIZES[args.machine_size], sleeps = args.sleep_cycles_per_machine ?? 1;
  const active = args.awake_minutes_per_machine * args.machine_count * size.multiplier;
  const windDown = sleeps * 2 * args.machine_count * size.multiplier;
  return output({
    kind: 'estimate', provider: 'capy_cloud_machines',
    inputs: { machine_size: args.machine_size, machine_count: args.machine_count,
      awake_minutes_per_machine: args.awake_minutes_per_machine, sleep_cycles_per_machine: sleeps },
    machine: { ram_gb: size.ram_gb, machine_minutes_per_awake_minute: size.multiplier },
    estimate: { active_machine_minutes: active, wind_down_machine_minutes: windDown, total_machine_minutes: active + windDown },
    allowance: { remaining_included_machine_minutes: null, source: 'not_observed' },
    billing: { additional_charge_usd: null, reason: 'current_included_allowance_and_billing_settings_required' },
    admission: { authorized: false, reserved: false, reason: 'planning_only' },
    notes: [
      'Count distinct cloud machines, not agents sharing the same machine.',
      'Awake time includes setup, builds, previews, and waits; enter time excluding the additional sleep wind-down.',
      'Actual machine size availability depends on the active Capy plan.',
      'Model subscriptions, review credits, images, and cloud phones use separate resources and are not estimated here.',
      'This tool does not move a thread, start work, change billing, or reserve capacity.',
    ],
    pricing_basis: { reviewed_on: '2026-12-06', source: 'https://docs.capy.ai/machines' },
  });
}

export function resourcePlanningTools(env) {
  if (env.RESOURCE_PLANNING_ENABLED !== 'true') return [];
  return [{ name: 'bridge_workload_estimate',
    description: 'Estimate Capy cloud machine minutes for a proposed workload, including sleep wind-down. Counts machines rather than agents. Planning only: observes no remaining allowance, reserves no capacity, grants no execution approval, and changes no placement or billing.',
    inputSchema: { type: 'object', properties: {
      machine_size: { type: 'string', enum: Object.keys(SIZES) },
      machine_count: { type: 'integer', minimum: 1, maximum: 16 },
      awake_minutes_per_machine: { type: 'integer', minimum: 1, maximum: 44640, description: 'Total awake minutes per machine, excluding the extra sleep wind-down. Include setup, previews, and waits.' },
      sleep_cycles_per_machine: { type: 'integer', minimum: 0, maximum: 1488, default: 1 },
    }, required: ['machine_size', 'machine_count', 'awake_minutes_per_machine'], additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
    run: async (currentEnv, args) => estimateWorkload(args),
  }];
}
