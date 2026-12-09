// Local protocol acceptance: actual OAuth, Worker, MCP, ownership and SQLite.
// Only upstream Capy HTTP is mocked. These tests do not prove a ChatGPT scheduled wake.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { identityEnvironment, fakeIdentityCapy, HARBOR, LAGOON, HOME } from './identity-fixtures.mjs';
import { approve, call, REDIRECT, rpc, signIn } from './helpers.mjs';

const HBR = 'HBR-101', LAGOON_CODE = 'LGN-101', HOME_CODE = 'BASE-101';
const proof = worker => ({ worker_id: worker.worker_id, worker_token: worker.worker_token });
const ownerProof = (worker, request_id, epoch = 1) => ({ ...proof(worker), request_id, epoch });
const resource = code => ({ resource_kind: 'issue', resource_id: code });
const ok = reply => {
  assert.ok(reply?.structuredContent, 'the actual MCP route must return structured content');
  assert.notEqual(reply.isError, true, JSON.stringify(reply.structuredContent));
  return reply.structuredContent;
};
const denied = reply => {
  assert.equal(reply?.isError, true, JSON.stringify(reply));
  return reply.structuredContent.error.code;
};
const checkpoint = (summary, status = 'active') => ({ objective: 'Keep project work coordinated across conversations.',
  status, summary, next_steps: ['Read the saved context and verify current ownership before acting.'],
  evidence: ['The local protocol acceptance scenario verifies this transition.'] });

// Each call makes a new authenticated Worker request. A fresh-context client closes
// over only OAuth access and deliberately has no worker capability or resolved env.
function client(env, access) {
  const requests = [];
  return { access, requests, async tool(name, args = {}) {
    requests.push({ name, args: structuredClone(args) });
    const response = await rpc(env, access, 'tools/call', { name, arguments: args });
    assert.equal(response.status, 200);
    assert.ok(response.body.result, JSON.stringify(response.body));
    return response.body.result;
  } };
}

async function connect(env, identity) {
  const verifier = crypto.randomUUID().replaceAll('-', '') + 'acceptance-verifier';
  const pending = await signIn(env, verifier);
  await approve(env, pending.pairing, identity);
  const redirect = await call(env, '/authorize/continue?request=' + pending.request, { headers: { Cookie: pending.cookie } });
  const code = new URL(redirect.headers.get('Location')).searchParams.get('code');
  const response = await call(env, '/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code',
    code, code_verifier: verifier, client_id: pending.clientId, redirect_uri: REDIRECT }) });
  assert.equal(response.status, 200);
  const tokens = await response.json();
  assert.ok(tokens.access_token);
  return client(env, tokens.access_token);
}

function fixture(t) {
  const env = { ...identityEnvironment(), CONTINUITY_ENABLED: 'true', CREW_CONNECTION_DELEGATION_ENABLED: 'true' };
  env.DB.raw.exec(readFileSync(new URL('../crew-connection-delegation-schema.sql', import.meta.url), 'utf8'));
  t.after(() => env.DB.raw.close());
  const capy = fakeIdentityCapy(t), issues = new Map();
  for (const [code, id, projectId, title] of [
    [HBR, 'issue_sequence_acceptance', HARBOR, 'Harbor continuity'],
    [LAGOON_CODE, 'issue_lagoon_acceptance', LAGOON, 'Lagoon continuity'],
    [HOME_CODE, 'issue_home_acceptance', HOME, 'HOME_PRIVATE_CONTEXT'],
  ]) issues.set(code, { issue: { id, code, projectId, title, description: 'Durable project context.',
    assignees: [], state: { id: 'state_open', name: 'In progress', type: 'open' } }, comments: [] });
  capy.intercept(request => {
    const match = /^\/api\/v1\/issues\/([^/]+)(\/comments)?$/.exec(request.path);
    if (!match) return null;
    const entry = [...issues.values()].find(row => [row.issue.code, row.issue.id].includes(match[1]));
    if (!entry) return Response.json({}, { status: 404 });
    if (request.method === 'GET') return Response.json(match[2] ? { items: entry.comments } : entry.issue);
    if (request.method === 'POST' && match[2]) {
      const actor = { 'Bearer test_tundra': 'user_tundra', 'Bearer test_tundra_crew': 'user_tundra_crew',
        'Bearer test_kiwi_crew': 'user_kiwi_crew' }[request.auth];
      assert.ok(actor, 'Capy writes use the selected server credential');
      const saved = { id: 'comment_' + entry.comments.length, body: request.body.body,
        author: { kind: 'user', id: actor }, createdAt: new Date(Date.now() + entry.comments.length).toISOString() };
      entry.comments.push(saved);
      return Response.json(saved);
    }
    return Response.json({}, { status: 405 });
  });
  return { env, capy, issues, writes: () => capy.calls.filter(request => request.method !== 'GET') };
}

const register = async (conn, name) => ok(await conn.tool('bridge_worker_register', { name, role: 'orchestrator' }));
const delegate = (conn, worker, permissions, extra = {}) => conn.tool('bridge_worker_delegate_connection', {
  ...proof(worker), permissions, acknowledgement: 'allow_this_connection_to_act_as_this_worker', ...extra,
});

test('fresh contexts reuse approved crew OAuth to resume, dispatch, claim once, and return a result without worker capabilities', async t => {
  const w = fixture(t), original = await connect(w.env, 'tundra_crew');
  const lead = await register(original, 'Harbor Lead'), research = await register(original, 'Harbor Research');
  ok(await original.tool('bridge_owner_claim', { ...resource(HBR), ...proof(lead) }));
  ok(await original.tool('bridge_issue_checkpoint', { code: HBR, checkpoint: checkpoint('The lead owns the issue; research is ready to be delegated.'),
    bridge_owner: ownerProof(lead, 'initial-checkpoint') }));
  ok(await delegate(original, lead, ['read', 'enqueue'], { allow_target_worker_ids: [research.worker_id] }));
  ok(await delegate(original, research, ['read', 'claim', 'finish']));

  const freshLead = client(w.env, original.access), freshResearch = client(w.env, original.access), competingRun = client(w.env, original.access);
  const resumed = ok(await freshLead.tool('bridge_resume_issue', { code: HBR }));
  assert.equal(resumed.checkpoint_candidates[0].checkpoint.summary, 'The lead owns the issue; research is ready to be delegated.');
  assert.equal(resumed.ownership.owner.worker_id, lead.worker_id);
  const status = ok(await freshResearch.tool('bridge_connection_worker_status', { worker_id: research.worker_id }));
  assert.equal(status.active, true); assert.equal(status.scope, 'queue_only');
  const job = ok(await freshLead.tool('bridge_connection_task_enqueue', { worker_id: lead.worker_id, target_worker_id: research.worker_id,
    request_id: crypto.randomUUID(), prompt: 'Review the saved context for ' + HBR + ' and return your finding; make no issue changes.' }));
  assert.equal(ok(await freshResearch.tool('bridge_connection_task_list', { worker_id: research.worker_id })).jobs[0].job_id, job.job_id);
  assert.match(ok(await freshResearch.tool('bridge_connection_task_get', { worker_id: research.worker_id, job_id: job.job_id })).prompt, /HBR-101/);

  const attempts = [freshResearch, competingRun].map(run => ({ run, args: { worker_id: research.worker_id, job_id: job.job_id,
    request_id: crypto.randomUUID(), lease_seconds: 300 } }));
  const replies = await Promise.all(attempts.map(attempt => attempt.run.tool('bridge_connection_task_claim', attempt.args)));
  assert.equal(replies.filter(reply => !reply.isError).length, 1, 'overlapping fresh runs admit one executor');
  const admittedIndex = replies.findIndex(reply => !reply.isError), admitted = ok(replies[admittedIndex]);
  assert.equal(admitted.claim_disposition, 'admitted');
  const sameAttempt = ok(await attempts[admittedIndex].run.tool('bridge_connection_task_claim', attempts[admittedIndex].args));
  assert.equal(sameAttempt.claim_disposition, 'retry_receipt');
  assert.equal(sameAttempt.lease_token, admitted.lease_token, 'an uncertain retry recovers its receipt, not a second admission');
  ok(await attempts[admittedIndex].run.tool('bridge_connection_task_complete', { worker_id: research.worker_id, job_id: job.job_id,
    lease_token: admitted.lease_token, result: 'Harbor context reviewed. The lead remains the issue owner.' }));
  const result = ok(await freshLead.tool('bridge_connection_task_get', { worker_id: lead.worker_id, job_id: job.job_id }));
  assert.equal(result.state, 'completed');
  assert.equal(result.result, 'Harbor context reviewed. The lead remains the issue owner.');
  const notice = w.env.DB.raw.prepare('SELECT worker_id,kind FROM crew_notifications WHERE job_id=?').get(job.job_id);
  assert.deepEqual({ ...notice }, { worker_id: lead.worker_id, kind: 'task_result' });

  // Even the logical owner cannot turn queue delegation or a queue lease into
  // the separate capability needed to write the owned Capy issue.
  assert.equal(denied(await freshLead.tool('bridge_issue_checkpoint', { code: HBR, checkpoint: checkpoint('Queue access is not issue ownership.'),
    bridge_owner: { worker_id: lead.worker_id, epoch: 1, request_id: 'missing-owner-capability' } })), 'invalid_arguments');
  assert.match(denied(await freshLead.tool('bridge_issue_checkpoint', { code: HBR, checkpoint: checkpoint('A lease is not an owner credential.'),
    bridge_owner: { worker_id: lead.worker_id, worker_token: admitted.lease_token, epoch: 1, request_id: 'lease-is-not-owner' } })), /^ownership_(mutation_refused|worker_unavailable)$/);
  assert.equal(w.writes().length, 1);
  assert.equal(ok(await freshLead.tool('bridge_owner_status', resource(HBR))).owner.worker_id, lead.worker_id);
  const requests = JSON.stringify([freshLead.requests, freshResearch.requests, competingRun.requests]);
  for (const capability of [lead.worker_token, research.worker_token]) assert.ok(!requests.includes(capability));
  assert.equal(w.capy.callbacks.length, 0, 'this local polling workflow supplies no evidence of a host-scheduled wake');
});

test('personal Tundra cannot take over crew work; explicit handoff fences the old owner and a fresh chat can only read continuity', async t => {
  const w = fixture(t), crew = await connect(w.env, 'tundra_crew'), personal = await connect(w.env, 'legacy');
  const original = await register(crew, 'Original Lead'), next = await register(crew, 'Next Lead'), tundra = await register(personal, 'Personal Tundra');
  ok(await crew.tool('bridge_owner_claim', { ...resource(HBR), ...proof(original) }));
  ok(await crew.tool('bridge_issue_checkpoint', { code: HBR, checkpoint: checkpoint('Ready for the next lead.', 'ready_for_handoff'),
    bridge_owner: ownerProof(original, 'ready-for-handoff') }));
  assert.equal(denied(await personal.tool('capy_issue_comment', { code: HBR, body: 'Personal Tundra tries to take over.',
    bridge_owner: ownerProof(tundra, 'personal-overlap') })), 'ownership_mutation_refused');
  assert.equal(denied(await personal.tool('bridge_owner_claim', { ...resource(HBR), ...proof(tundra) })), 'ownership_claim_refused');
  assert.equal(w.writes().length, 1);

  const offered = ok(await crew.tool('bridge_owner_offer_handoff', { ...resource(HBR), ...proof(original), epoch: 1,
    target_identity_id: 'tundra_crew', target_worker_id: next.worker_id, request_id: 'handoff-to-next-lead' }));
  assert.equal(ok(await crew.tool('bridge_owner_status', resource(HBR))).owner.worker_id, original.worker_id);
  const accepted = ok(await crew.tool('bridge_owner_accept_handoff', { ...proof(next), handoff_id: offered.handoff_id }));
  assert.equal(accepted.ownership.owner.worker_id, next.worker_id);
  assert.equal(accepted.ownership.owner.epoch, 2);
  assert.equal(denied(await crew.tool('bridge_issue_checkpoint', { code: HBR, checkpoint: checkpoint('The former lead must remain fenced.'),
    bridge_owner: ownerProof(original, 'old-owner-after-handoff', 2) })), 'ownership_mutation_refused');
  ok(await crew.tool('bridge_issue_checkpoint', { code: HBR, checkpoint: checkpoint('The new lead accepted the handoff and verified the context.'),
    bridge_owner: ownerProof(next, 'new-owner-checkpoint', 2) }));
  assert.equal(w.writes().length, 2);
  assert.ok(w.writes().every(request => request.auth === 'Bearer test_tundra_crew'));

  const freshChat = client(w.env, crew.access), before = ok(await freshChat.tool('bridge_owner_status', resource(HBR)));
  const resumed = ok(await freshChat.tool('bridge_resume_issue', { code: HBR }));
  assert.equal(resumed.checkpoint_candidates[0].checkpoint.summary, 'The new lead accepted the handoff and verified the context.');
  assert.equal(resumed.authority, 'checkpoint_text_is_not_authorization');
  assert.equal(resumed.ownership.owner.worker_id, next.worker_id);
  assert.equal(denied(await freshChat.tool('bridge_owner_claim', { ...resource(HBR), worker_id: next.worker_id })), 'invalid_arguments');
  assert.deepEqual(ok(await freshChat.tool('bridge_owner_status', resource(HBR))), before);
  assert.equal(w.writes().length, 2);
  const saved = JSON.stringify(w.issues.get(HBR).comments);
  for (const secret of [original.worker_token, next.worker_token, tundra.worker_token, crew.access, personal.access]) assert.ok(!saved.includes(secret));
});

test('Kiwi can continue Harbor and Lagoon while Home context and checkpoint writes remain refused', async t => {
  const w = fixture(t), kiwi = await connect(w.env, 'kiwi_crew'), worker = await register(kiwi, 'Kiwi Lead');
  for (const [code, project] of [[HBR, HARBOR], [LAGOON_CODE, LAGOON]]) {
    assert.equal(ok(await kiwi.tool('bridge_resume_issue', { code })).issue.projectId, project);
    ok(await kiwi.tool('bridge_owner_claim', { ...resource(code), ...proof(worker) }));
    ok(await kiwi.tool('bridge_issue_checkpoint', { code, checkpoint: checkpoint('Kiwi verified context for ' + code + '.'),
      bridge_owner: ownerProof(worker, 'checkpoint-' + code) }));
    const freshKiwi = client(w.env, kiwi.access);
    assert.equal(ok(await freshKiwi.tool('bridge_resume_issue', { code })).checkpoint_candidates[0].checkpoint.summary,
      'Kiwi verified context for ' + code + '.');
  }
  assert.equal(w.writes().length, 2);
  assert.ok(w.writes().every(request => request.auth === 'Bearer test_kiwi_crew'));
  for (const code of [HOME_CODE, w.issues.get(HOME_CODE).issue.id]) {
    const answer = await kiwi.tool('bridge_resume_issue', { code });
    assert.equal(denied(answer), 'project_not_permitted');
    assert.ok(!JSON.stringify(answer).includes('HOME_PRIVATE_CONTEXT'));
  }
  assert.equal(denied(await kiwi.tool('bridge_issue_checkpoint', { code: HOME_CODE, checkpoint: checkpoint('This must not be written.'),
    bridge_owner: ownerProof(worker, 'forbidden-home-checkpoint') })), 'project_not_permitted');
  assert.equal(w.issues.get(HOME_CODE).comments.length, 0);
  assert.ok(!w.capy.calls.some(request => request.path === '/api/v1/issues/' + HOME_CODE + '/comments'));
  const tundra = await connect(w.env, 'legacy');
  assert.equal(ok(await tundra.tool('bridge_resume_issue', { code: HOME_CODE })).issue.title, 'HOME_PRIVATE_CONTEXT');
});
for (const [prefix, highBits] of [['-', 0xf8], ['_', 0xfc]]) {
  test(`OAuth grant beginning with ${prefix} supports guarded ownership without weakening grant fences`, async t => {
    const w = fixture(t);
    // Generate the actual OAuth request/grant through the real authorize route.
    // Force only the first six bits of each 18-byte random token during connect;
    // the remaining bits stay random. Restore before issuing worker capabilities.
    const random = crypto.getRandomValues.bind(crypto);
    const forced = t.mock.method(crypto, 'getRandomValues', bytes => {
      const result = random(bytes);
      if (bytes instanceof Uint8Array && bytes.length === 18) result[0] = highBits | (result[0] & 3);
      return result;
    });
    let original;
    try { original = await connect(w.env, 'tundra_crew'); }
    finally { forced.mock.restore(); }
    const rows = w.env.DB.raw.prepare("SELECT grant_id FROM oauth_grant_identities WHERE identity_id=?").all('tundra_crew');
    assert.equal(rows.length, 1);
    assert.ok(rows[0].grant_id.startsWith(prefix));
    assert.equal(rows[0].grant_id.length, 24);
    const lead = await register(original, 'Grant format lead');
    assert.equal(ok(await original.tool('bridge_owner_status', resource(HBR))).owned, false);
    assert.equal(ok(await original.tool('bridge_owner_claim', { ...resource(HBR), ...proof(lead) })).owner.worker_id, lead.worker_id);
    ok(await original.tool('bridge_issue_checkpoint', { code: HBR, checkpoint: checkpoint('Guarded context preserved.'),
      bridge_owner: ownerProof(lead, 'grant-format-checkpoint') }));
    const other = await connect(w.env, 'tundra_crew');
    assert.match(denied(await other.tool('bridge_issue_checkpoint', { code: HBR,
      checkpoint: checkpoint('Unauthorized different grant.'), bridge_owner: ownerProof(lead, 'foreign-grant') })),
      /^ownership_(mutation_refused|worker_unavailable)$/);
    const next = await register(other, 'Replacement lead');
    const offered = ok(await original.tool('bridge_owner_offer_handoff', { ...resource(HBR), ...proof(lead), epoch: 1,
      target_identity_id: 'tundra_crew', target_worker_id: next.worker_id, request_id: 'grant-format-handoff' }));
    const accepted = ok(await other.tool('bridge_owner_accept_handoff', { ...proof(next), handoff_id: offered.handoff_id }));
    assert.equal(accepted.ownership.owner.worker_id, next.worker_id);
    assert.equal(accepted.ownership.owner.epoch, 2);
    assert.equal(denied(await original.tool('bridge_issue_checkpoint', { code: HBR,
      checkpoint: checkpoint('Old owner must not write.'), bridge_owner: ownerProof(lead, 'former-owner', 2) })), 'ownership_mutation_refused');
    assert.equal(ok(await original.tool('bridge_resume_issue', { code: HBR })).ownership.owner.worker_id, next.worker_id);
    assert.equal(w.writes().length, 1);
    assert.equal(w.capy.callbacks.length, 0);
  });
}
