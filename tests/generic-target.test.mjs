import test from 'node:test';
import assert from 'node:assert/strict';
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/server/validators/cf-worker';
import { environment } from './d1.mjs';
import { CALLBACK, call, fakeCapy, rpc, SECRET, tokens } from './helpers.mjs';
import { tick } from '../src/events.mjs';
import { definition } from '../src/issues.mjs';
import { identityId, resolveProfile, validTarget } from '../src/identities.mjs';

const validPayload = new CfWorkerJsonSchemaValidator().getValidator(definition.payloadSchema);
const subscribe = (env, access, target) => rpc(env, access, 'events/subscribe', { name: 'capy.issue.activity',
  arguments: { target, scope: ['capy:accessible-projects'] }, delivery: { mode: 'webhook', url: CALLBACK, secret: SECRET } });
const issue = { id: 'issue_1', code: 'TST-1', number: 1, projectId: 'project_1', title: 'Issue 1', assignees: [{ kind: 'user', id: 'user_agent', code: null }],
  mentions: [], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', closedAt: null };

async function firstWake(t, target) {
  const env = { ...environment(), TARGET: target }, access = (await tokens(env)).body.access_token, { seen, capy } = fakeCapy(t);
  const start = Date.parse('2026-06-01T00:00:00.000Z');
  capy.issues = [structuredClone(issue)];
  assert.equal((await subscribe(env, access, target)).body.error, undefined);
  await tick(env, start + 60_000);
  const at = new Date(start + 90_000).toISOString();
  capy.comments['TST-1'] = [{ id: 'icm_1', parentCommentId: null, replyToCommentId: null, author: { kind: 'user', id: 'user_person', code: null },
    body: '<@user_agent> hello', createdAt: at, editedAt: null }];
  capy.issues[0].updatedAt = at;
  for (let n = 2; n < 6; n++) await tick(env, start + n * 60_000);
  const wakes = seen.filter(s => s.json.type !== 'verification').map(s => s.json);
  assert.equal(wakes.length, 1);
  return wakes[0];
}

test('the target pattern is bounded: lowercase names up to 32 characters and nothing else', () => {
  for (const ok of ['a', 'orchid', 'team-agent_2', 'a'.repeat(32)]) assert.equal(validTarget(ok), true, ok);
  for (const bad of ['', 'Orchid', '1agent', '-agent', 'a'.repeat(33), 'two words', 'agent.one', 'agent:one', 'agent\n', null, undefined, 7, ['orchid']]) {
    assert.equal(validTarget(bad), false, String(bad));
  }
  assert.equal(definition.payloadSchema.properties.target.pattern, '^[a-z][a-z0-9_-]{0,31}$');
  assert.equal(definition.payloadSchema.properties.target.enum, undefined);
});

test('a fresh single-identity install with a new target name resolves, and is labelled from that name', () => {
  const env = { ...environment(), TARGET: 'orchid' };
  assert.equal(identityId(env), 'legacy');
  const profile = resolveProfile(env, 'legacy');
  assert.deepEqual([profile.name, profile.target, profile.actorId, profile.projectIds], ['Orchid', 'orchid', 'user_agent', '*']);
  assert.equal(resolveProfile({ ...env, BRIDGE_PROFILE_NAME: 'Night Desk' }, 'legacy').name, 'Night Desk');
});

test('a malformed or missing target disables the identity instead of falling back to another name', async () => {
  for (const TARGET of ['Orchid', '', 'two words', 'a'.repeat(33), undefined]) {
    const env = { ...environment(), TARGET };
    assert.equal(resolveProfile(env, 'legacy'), null, String(TARGET));
    assert.equal((await call(env, '/health')).status, 503);
  }
});

test('a registry accepts any bounded target and refuses the whole registry on a malformed one', () => {
  const entry = target => ({ name: 'Agent', credential_binding: 'CAPY_SECOND_API_KEY', actor_id: 'user_second', target, project_ids: '*', enabled: true });
  const env = target => ({ ...environment(), CAPY_SECOND_API_KEY: 'capy_second', BRIDGE_IDENTITIES_JSON: JSON.stringify({ second: entry(target) }) });
  assert.equal(resolveProfile(env('orchid'), 'second').target, 'orchid');
  for (const bad of ['Orchid', '', 'a'.repeat(33), 'x y']) assert.equal(resolveProfile(env(bad), 'second'), null, bad);
});

test('the new target subscribes under its own name only, and its wake matches the published payload schema', async t => {
  const env = { ...environment(), TARGET: 'orchid' }, access = (await tokens(env)).body.access_token;
  fakeCapy(t);
  for (const other of ['kiwi', 'tundra', 'Orchid', 'orchid ']) {
    assert.equal((await subscribe(env, access, other)).body.error.data.reason, 'unknown_target', other);
  }
  const wake = await firstWake(t, 'orchid');
  assert.equal(wake.data.target, 'orchid');
  assert.equal(validPayload(wake.data).valid, true);
  assert.equal(validPayload({ ...wake.data, target: 'Orchid' }).valid, false);
});

// The target is part of every event identity. Two deployments that differ only in that name must never
// share an id, and one deployment must keep producing the same id for the same change, so the name of a
// running deployment is never rewritten by an upgrade.
test('event identities are a function of the configured target and stay stable for it', async t => {
  const [a, again, b] = [await firstWake(t, 'kiwi'), await firstWake(t, 'kiwi'), await firstWake(t, 'orchid')];
  assert.equal(a.eventId, again.eventId);
  assert.equal(a.data.changes[0].changeId, again.data.changes[0].changeId);
  assert.notEqual(a.eventId, b.eventId);
  assert.notEqual(a.data.changes[0].changeId, b.data.changes[0].changeId);
  // Pinned from this fixture. A change here means event identities moved, which would re-send or drop wakes
  // on every running deployment.
  assert.equal(a.eventId, 'evt_826f70bb1fe21dfb15694956efb05c7a97bb69a1dda047c8f1566269ac93b274');
  assert.equal(a.data.changes[0].changeId, 'evt_8bb4232fcd0182a54706a058cee29f2c5477c178daa056f09235dfc0dffe476a');
});
