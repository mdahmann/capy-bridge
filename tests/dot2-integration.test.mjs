// Independent HTTP-level checks: use the real Worker/OAuth/MCP path and SQLite,
// with only the remote callback replaced. These are not live ChatGPT receipts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { environment } from './d1.mjs';
import { tokens, rpc, fakeChatGPT, expectedSignature, SECRET } from './helpers.mjs';
import { deliverCrew } from '../src/crew-events.mjs';

const CREW_EVENT = 'capy.worker.activity';
const callbackFor = name => `https://connectors.api.openai.com/callbacks/${name}`;
const envForCrew = () => {
  const env = { ...environment(), DOT_ROUTING_ENABLED: 'true' };
  env.DB.raw.exec(readFileSync(new URL('../crew-schema.sql', import.meta.url), 'utf8'));
  return env;
};
const credentials = worker => ({ worker_id: worker.worker_id, worker_token: worker.worker_token });

async function tool(env, access, name, args = {}) {
  const reply = await rpc(env, access, 'tools/call', { name, arguments: args });
  assert.equal(reply.status, 200);
  assert.equal(reply.body.error, undefined, JSON.stringify(reply.body.error));
  return reply.body.result;
}

async function success(env, access, name, args = {}) {
  const reply = await tool(env, access, name, args);
  assert.notEqual(reply.isError, true, JSON.stringify(reply));
  return reply.structuredContent;
}

async function worker(env, access, name) {
  return success(env, access, 'bridge_worker_register', { name, role: name.toLowerCase() });
}

async function subscribe(env, access, who, callbackName, secret = SECRET) {
  const reply = await rpc(env, access, 'events/subscribe', {
    name: CREW_EVENT, arguments: credentials(who), ttlMs: 3_600_000,
    delivery: { mode: 'webhook', url: callbackFor(callbackName), secret },
  });
  assert.equal(reply.status, 200);
  return reply.body;
}

const delivered = seen => seen.filter(row => row.json.type !== 'verification');

test('three chats route each task and completion to its own worker through authenticated MCP', async t => {
  const env = envForCrew(), seen = fakeChatGPT(t);
  const access = (await tokens(env)).body.access_token;
  const lead = await worker(env, access, 'Lead');
  const research = await worker(env, access, 'Research');
  const build = await worker(env, access, 'Build');
  for (const [who, name] of [[lead, 'lead'], [research, 'research'], [build, 'build']]) {
    assert.ok((await subscribe(env, access, who, name)).result.id);
  }
  const researchArgs = { ...credentials(lead), target_worker_id: research.worker_id, request_id: 'research-1',
    prompt: 'PRIVATE_RESEARCH_BRIEF: verify the supplied design before implementation.' };
  const researchJob = await success(env, access, 'bridge_task_enqueue', researchArgs);
  const replay = await success(env, access, 'bridge_task_enqueue', researchArgs);
  assert.equal(replay.job_id, researchJob.job_id);
  assert.equal(replay.duplicate, true);
  const buildJob = await success(env, access, 'bridge_task_enqueue', { ...credentials(lead),
    target_worker_id: build.worker_id, request_id: 'build-1', prompt: 'PRIVATE_BUILD_BRIEF: make the requested change.' });

  await deliverCrew(env);
  const wakes = delivered(seen);
  assert.equal(wakes.length, 2);
  for (const [name, job, other] of [['research', researchJob, buildJob], ['build', buildJob, researchJob]]) {
    const wake = wakes.find(row => row.url === callbackFor(name));
    assert.ok(wake, `missing ${name} wake`);
    assert.ok(wake.body.includes(job.job_id));
    assert.ok(!wake.body.includes(other.job_id));
    assert.equal(wake.headers['webhook-signature'], expectedSignature(SECRET,
      wake.headers['webhook-id'], wake.headers['webhook-timestamp'], wake.body));
  }
  const wrongWorker = await tool(env, access, 'bridge_task_claim', { ...credentials(build), job_id: researchJob.job_id });
  assert.equal(wrongWorker.isError, true);
  const claims = await Promise.all([1, 2].map(() => tool(env, access, 'bridge_task_claim', {
    ...credentials(research), job_id: researchJob.job_id,
  })));
  assert.equal(claims.filter(reply => !reply.isError).length, 1);
  const claim = claims.find(reply => !reply.isError).structuredContent;
  assert.ok(claim.prompt.includes('PRIVATE_RESEARCH_BRIEF'));
  const finished = { ...credentials(research), job_id: researchJob.job_id, lease_token: claim.lease_token,
    result: 'PRIVATE_RESEARCH_RESULT: reviewed; here are the findings.' };
  await success(env, access, 'bridge_task_complete', finished);
  await success(env, access, 'bridge_task_complete', finished);
  const conflict = await tool(env, access, 'bridge_task_complete', { ...finished, result: 'A different result.' });
  assert.equal(conflict.isError, true);
  await deliverCrew(env);
  const allWakes = delivered(seen);
  assert.equal(allWakes.length, 3);
  assert.equal(allWakes[2].url, callbackFor('lead'));
  assert.ok(allWakes[2].body.includes(researchJob.job_id));
  const read = await success(env, access, 'bridge_task_get', { ...credentials(lead), job_id: researchJob.job_id });
  assert.equal(read.state, 'completed');
  assert.equal(read.result, finished.result);
  assert.equal((await tool(env, access, 'bridge_task_get', { ...credentials(build), job_id: researchJob.job_id })).isError, true);

  const callbackBodies = allWakes.map(row => row.body).join('\n');
  for (const secret of ['PRIVATE_RESEARCH_BRIEF', 'PRIVATE_BUILD_BRIEF', 'PRIVATE_RESEARCH_RESULT',
    lead.worker_token, research.worker_token, build.worker_token, claim.lease_token]) {
    assert.ok(!callbackBodies.includes(secret), `callback leaked ${secret.slice(0, 16)}`);
  }
  const storedWorkers = JSON.stringify(env.DB.raw.prepare('SELECT * FROM crew_workers').all());
  const storedSubscriptions = JSON.stringify(env.DB.raw.prepare('SELECT * FROM crew_subscriptions').all());
  for (const who of [lead, research, build]) {
    assert.ok(!storedWorkers.includes(who.worker_token));
    assert.ok(!storedSubscriptions.includes(who.worker_token));
  }
  await deliverCrew(env);
  assert.equal(delivered(seen).length, 3, 'a repeated drain must not repeat accepted wakes');
});

test('another approved sign-in cannot adopt a worker capability or read its task', async t => {
  const env = envForCrew(), seen = fakeChatGPT(t);
  const access = (await tokens(env)).body.access_token;
  const otherAccess = (await tokens(env, 'x'.repeat(50))).body.access_token;
  const lead = await worker(env, access, 'Lead'), research = await worker(env, access, 'Research');
  const job = await success(env, access, 'bridge_task_enqueue', { ...credentials(lead),
    target_worker_id: research.worker_id, request_id: 'private-1', prompt: 'ONLY_FOR_THIS_SIGN_IN' });
  const before = seen.length;
  assert.ok((await subscribe(env, otherAccess, research, 'wrong-grant')).error);
  assert.equal(seen.length, before, 'unauthorized subscription must not contact a callback');
  assert.equal((await tool(env, otherAccess, 'bridge_task_get', { ...credentials(research), job_id: job.job_id })).isError, true);
  assert.equal((await tool(env, otherAccess, 'bridge_task_claim', { ...credentials(research), job_id: job.job_id })).isError, true);
  assert.equal((await tool(env, otherAccess, 'bridge_worker_revoke', credentials(research))).isError, true);
  assert.equal((await success(env, access, 'bridge_task_get', { ...credentials(lead), job_id: job.job_id })).state, 'queued');
});

test('one worker has one callback; renewal is stable and another destination is refused', async t => {
  const env = envForCrew(), seen = fakeChatGPT(t), access = (await tokens(env)).body.access_token;
  const research = await worker(env, access, 'Research');
  const first = await subscribe(env, access, research, 'research');
  const renewed = await subscribe(env, access, research, 'research');
  assert.equal(renewed.result.id, first.result.id);
  const duplicateDestination = await subscribe(env, access, research, 'second-research');
  assert.ok(duplicateDestination.error);
  assert.equal(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM crew_subscriptions').get().n, 1);
  const unsubscribed = await rpc(env, access, 'events/unsubscribe', { id: first.result.id });
  assert.equal(unsubscribed.body.error, undefined);
  assert.equal(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM crew_subscriptions').get().n, 0);
  assert.ok((await subscribe(env, access, research, 'replacement-research')).result.id);
  assert.equal(delivered(seen).length, 0);
});

test('revoking a worker cancels its task before any queued wake is dispatched', async t => {
  const env = envForCrew(), seen = fakeChatGPT(t), access = (await tokens(env)).body.access_token;
  const lead = await worker(env, access, 'Lead'), research = await worker(env, access, 'Research');
  await subscribe(env, access, research, 'research');
  const job = await success(env, access, 'bridge_task_enqueue', { ...credentials(lead),
    target_worker_id: research.worker_id, request_id: 'revoke-1', prompt: 'DO_NOT_SEND_AFTER_REVOKE' });
  await success(env, access, 'bridge_worker_revoke', credentials(research));
  await deliverCrew(env);
  assert.equal(delivered(seen).length, 0);
  assert.equal((await tool(env, access, 'bridge_task_claim', { ...credentials(research), job_id: job.job_id })).isError, true);
  const current = await success(env, access, 'bridge_task_get', { ...credentials(lead), job_id: job.job_id });
  assert.equal(current.state, 'cancelled');
});

test('expired subscriptions and revoked OAuth grants never send queued notifications', async t => {
  const env = envForCrew(), seen = fakeChatGPT(t), access = (await tokens(env)).body.access_token;
  const lead = await worker(env, access, 'Lead'), research = await worker(env, access, 'Research');
  await subscribe(env, access, research, 'research');
  await success(env, access, 'bridge_task_enqueue', { ...credentials(lead), target_worker_id: research.worker_id,
    request_id: 'expire-1', prompt: 'DO_NOT_SEND_WITH_EXPIRED_SUBSCRIPTION' });
  env.DB.raw.prepare('UPDATE crew_subscriptions SET expires_at = ?').run(Date.now() - 1);
  await deliverCrew(env);
  assert.equal(delivered(seen).length, 0);
  assert.ok((await subscribe(env, access, research, 'research')).result.id);
  env.DB.raw.prepare('DELETE FROM oauth_tokens').run();
  await deliverCrew(env);
  assert.equal(delivered(seen).length, 0);
  const response = await rpc(env, access, 'tools/call', { name: 'bridge_task_list', arguments: credentials(research) });
  assert.equal(response.status, 401);
});

test('profile IDs remain valid and stable across sign-ins and labels do not accept caller-selected identity', async () => {
  const env = { ...envForCrew(), BRIDGE_PROFILE_ENABLED: 'true', BRIDGE_PROFILE_NAME: 'Test account' };
  const access = (await tokens(env)).body.access_token;
  const otherAccess = (await tokens(env, 'z'.repeat(50))).body.access_token;
  const list = await rpc(env, access, 'tools/list');
  const profile = list.body.result.tools.find(entry => entry.name === 'bridge_profile');
  assert.ok(profile);
  assert.equal(profile._meta['openai/profile'], true);
  const first = await success(env, access, 'bridge_profile');
  const second = await success(env, otherAccess, 'bridge_profile');
  assert.equal(first.id, second.id);
  assert.ok(new RegExp(profile.outputSchema.properties.id.pattern).test(first.id));
  env.BRIDGE_PROFILE_NAME = 'Renamed account';
  const renamed = await success(env, access, 'bridge_profile');
  assert.equal(renamed.id, first.id);
  assert.equal(renamed.name, 'Renamed account');
  assert.equal((await tool(env, access, 'bridge_profile', { id: 'invented-account' })).isError, true);
});

test('routing stays off unless deliberately enabled', async () => {
  const env = environment(), access = (await tokens(env)).body.access_token;
  const list = await rpc(env, access, 'tools/list');
  assert.ok(!list.body.result.tools.some(entry => /^bridge_(?:worker|task)_/.test(entry.name)));
  const events = await rpc(env, access, 'events/list');
  assert.ok(!events.body.result.events.some(entry => entry.name === CREW_EVENT));
});

async function pendingTask(env, access) {
  const lead = await worker(env, access, 'Lead'), research = await worker(env, access, 'Research');
  const subscription = (await subscribe(env, access, research, 'research')).result;
  const job = await success(env, access, 'bridge_task_enqueue', { ...credentials(lead),
    target_worker_id: research.worker_id, request_id: 'race-1', prompt: 'PRIVATE_TASK_FOR_RACE_TEST' });
  return { lead, research, subscription, job };
}

for (const mutation of ['expire subscription', 'revoke worker', 'revoke grant', 'unsubscribe']) {
  test(`${mutation} during asynchronous signing prevents the callback`, async t => {
    const env = envForCrew(), seen = fakeChatGPT(t), access = (await tokens(env)).body.access_token;
    const { research, subscription } = await pendingTask(env, access);
    const originalSign = crypto.subtle.sign.bind(crypto.subtle);
    let changed = false;
    t.mock.method(crypto.subtle, 'sign', async (...args) => {
      if (!changed) {
        changed = true;
        if (mutation === 'expire subscription') env.DB.raw.prepare('UPDATE crew_subscriptions SET expires_at = ?').run(Date.now() - 1);
        if (mutation === 'revoke worker') await success(env, access, 'bridge_worker_revoke', credentials(research));
        if (mutation === 'revoke grant') env.DB.raw.prepare('DELETE FROM oauth_tokens').run();
        if (mutation === 'unsubscribe') {
          const reply = await rpc(env, access, 'events/unsubscribe', { id: subscription.id });
          assert.equal(reply.body.error, undefined);
        }
      }
      return originalSign(...args);
    });
    await deliverCrew(env);
    assert.equal(changed, true);
    assert.equal(delivered(seen).length, 0);
    assert.equal(env.DB.raw.prepare('SELECT COALESCE(SUM(attempts), 0) AS n FROM crew_deliveries').get().n, 0,
      'no callback attempt was made');
  });
}

test('a secret rotated during signing fences out the old signature and uses the renewed subscription', async t => {
  const env = envForCrew(), seen = fakeChatGPT(t), access = (await tokens(env)).body.access_token;
  const { research } = await pendingTask(env, access);
  const secret2 = 'whsec_' + Buffer.alloc(32, 23).toString('base64');
  const originalSign = crypto.subtle.sign.bind(crypto.subtle);
  let renewed = false;
  t.mock.method(crypto.subtle, 'sign', async (...args) => {
    if (!renewed) {
      renewed = true;
      assert.ok((await subscribe(env, access, research, 'research', secret2)).result.id);
    }
    return originalSign(...args);
  });
  await deliverCrew(env);
  assert.equal(delivered(seen).length, 0);
  assert.equal(env.DB.raw.prepare('SELECT SUM(attempts) AS n FROM crew_deliveries').get().n, 0);
  env.DB.raw.prepare('UPDATE crew_deliveries SET next_at = 0').run();
  await deliverCrew(env);
  const actual = delivered(seen);
  assert.equal(actual.length, 1);
  assert.equal(actual[0].headers['webhook-signature'], expectedSignature(secret2,
    actual[0].headers['webhook-id'], actual[0].headers['webhook-timestamp'], actual[0].body));
});

test('an ordinary subscription lapse holds a retry until the same chat renews', async t => {
  let callbacks = 0;
  const env = envForCrew(), seen = fakeChatGPT(t, row => {
    if (row.json.type === 'verification') return Response.json({ challenge: row.json.challenge });
    callbacks++;
    return new Response(null, { status: callbacks === 1 ? 503 : 202 });
  });
  const access = (await tokens(env)).body.access_token;
  const { research } = await pendingTask(env, access);
  await deliverCrew(env);
  assert.equal(delivered(seen).length, 1);
  env.DB.raw.prepare('UPDATE crew_subscriptions SET expires_at = ?').run(Date.now() - 1);
  await deliverCrew(env);
  assert.equal(delivered(seen).length, 1);
  assert.ok((await subscribe(env, access, research, 'research')).result.id);
  env.DB.raw.prepare('UPDATE crew_deliveries SET next_at = 0').run();
  await deliverCrew(env);
  assert.equal(delivered(seen).length, 2, 'the still-queued task must not lose its wake after a lapse');
  assert.equal(delivered(seen)[0].headers['webhook-id'], delivered(seen)[1].headers['webhook-id']);
});

test('two overlapping drains send one callback for the same pending notification', { timeout: 5000 }, async t => {
  let entered, release;
  const enteredCallback = new Promise(resolve => { entered = resolve; });
  const completeCallback = new Promise(resolve => { release = resolve; });
  const env = envForCrew(), seen = fakeChatGPT(t, async row => {
    if (row.json.type === 'verification') return Response.json({ challenge: row.json.challenge });
    entered();
    await completeCallback;
    return new Response(null, { status: 202 });
  });
  const access = (await tokens(env)).body.access_token;
  await pendingTask(env, access);
  const first = deliverCrew(env);
  await enteredCallback;
  await deliverCrew(env);
  assert.equal(delivered(seen).length, 1);
  release();
  await first;
  assert.equal(delivered(seen).length, 1);
});

test('a delivery lease that expires while the final database check is returning cannot send', async t => {
  const env = envForCrew(), seen = fakeChatGPT(t), access = (await tokens(env)).body.access_token;
  await pendingTask(env, access);
  let now = Date.now(), advanced = false;
  const realPrepare = env.DB.prepare;
  const wrap = statement => ({ ...statement,
    bind: (...values) => wrap(statement.bind(...values)),
    first: async () => {
      const value = await statement.first();
      if (value?.valid_until !== undefined && !advanced) { advanced = true; now += 61_000; }
      return value;
    },
  });
  env.DB.prepare = sql => wrap(realPrepare(sql));
  await deliverCrew(env, () => now);
  assert.equal(advanced, true);
  assert.equal(delivered(seen).length, 0);
  assert.equal(env.DB.raw.prepare('SELECT SUM(attempts) AS n FROM crew_deliveries').get().n, 0);
});
