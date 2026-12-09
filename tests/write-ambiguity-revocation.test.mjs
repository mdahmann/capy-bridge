// Regression for losing write uncertainty when authorization or result shaping
// discards an upstream response. Real Worker/MCP/OAuth/SQLite; only Capy HTTP is mocked.
import test from 'node:test';
import assert from 'node:assert/strict';
import { connection, fakeIdentityCapy, identityEnvironment, HARBOR, HOME } from './identity-fixtures.mjs';

const CODE = 'HBR-66', PRIVATE = 'PRIVATE_UPSTREAM_RESPONSE_DO_NOT_RETURN';
const hiddenIssue = { id: 'issue_private_response', code: 'BASE-66', projectId: HOME, title: PRIVATE };
const ok = reply => {
  assert.ok(reply?.structuredContent);
  assert.notEqual(reply.isError, true, JSON.stringify(reply.structuredContent));
  return reply.structuredContent;
};

async function setup(t, ownership) {
  const env = identityEnvironment(ownership), f = fakeIdentityCapy(t), conn = await connection(env, 'kiwi_crew');
  t.after(() => env.DB.raw.close());
  f.comments.set(CODE, { id: 'issue_seq_66', projectId: HARBOR, comments: [] });
  let proof;
  if (ownership) {
    const worker = ok(await conn.tool('bridge_worker_register', { name: 'Kiwi Lead', role: 'lead' }));
    proof = { worker_id: worker.worker_id, worker_token: worker.worker_token, epoch: 1, request_id: 'write-once' };
    ok(await conn.tool('bridge_owner_claim', { resource_kind: 'issue', resource_id: CODE,
      worker_id: worker.worker_id, worker_token: worker.worker_token }));
  }
  return { env, f, conn, proof,
    revoke: () => env.DB.raw.prepare('DELETE FROM oauth_tokens WHERE grant_id=?').run(conn.grant),
    update: () => conn.tool('capy_issue_update', { code: CODE, title: 'Reconcile an uncertain write before retrying.',
      ...(proof ? { bridge_owner: proof } : {}) }),
  };
}

function refused(answer, reason, mayHaveWritten, proof) {
  assert.equal(answer?.isError, true);
  const error = answer.structuredContent.error;
  assert.equal(error.code, reason);
  if (mayHaveWritten) assert.equal(error.writeMayHaveSucceeded, true, 'a discarded ambiguous write must retain its reconciliation warning');
  else assert.equal(Object.hasOwn(error, 'writeMayHaveSucceeded'), false, 'a definitive refusal or read must not imply a possible write');
  const serialized = JSON.stringify(answer);
  for (const privateValue of [PRIVATE, hiddenIssue.id, hiddenIssue.code, proof?.worker_token].filter(Boolean)) {
    assert.ok(!serialized.includes(privateValue), 'withheld response details and credentials must not be exposed');
  }
}

for (const scenario of [
  { name: 'an owned 503 error carrying explicit write uncertainty', ownership: true, status: 503, mayHaveWritten: true },
  { name: 'an owned transport loss after dispatch', ownership: true, transport: true, mayHaveWritten: true },
  { name: 'an owned 408 response whose outcome remains uncertain', ownership: true, status: 408, mayHaveWritten: true },
  { name: 'a definitive owned 403 refusal', ownership: true, status: 403, mayHaveWritten: false },
  { name: 'a definitive unowned 422 refusal at the immediate post-dispatch guard', ownership: false, status: 422, mayHaveWritten: false },
]) {
  test('grant revocation preserves the correct write meaning for ' + scenario.name, async t => {
    const w = await setup(t, scenario.ownership);
    w.f.intercept(request => {
      if (request.method !== 'PATCH') return null;
      // Capy has received the request; while its answer is outstanding the
      // connection is revoked. The result must not reveal upstream data.
      w.revoke();
      if (scenario.transport) throw new Error(PRIVATE);
      return Response.json({ message: PRIVATE, details: hiddenIssue }, { status: scenario.status });
    });
    const answer = await w.update();
    refused(answer, 'identity_unavailable', scenario.mayHaveWritten, w.proof);
    assert.equal(w.f.calls.filter(request => request.method === 'PATCH').length, 1, 'the write is never automatically retried');
    const operations = w.env.DB.raw.prepare('SELECT state FROM ownership_operations').all();
    assert.deepEqual(operations.map(row => row.state), scenario.ownership ? [scenario.mayHaveWritten ? 'uncertain' : 'not_applied'] : []);
  });
}

test('a read discarded after grant revocation withholds its result without a write warning', async t => {
  const w = await setup(t, false);
  w.f.intercept(request => {
    if (!request.path.endsWith('/comments')) return null;
    w.revoke();
    return Response.json({ items: [{ id: 'comment_private', body: PRIVATE, author: { kind: 'user', id: 'user_fixture' } }] });
  });
  refused(await w.conn.tool('capy_issue_comments', { code: CODE }), 'identity_unavailable', false);
  assert.ok(w.f.calls.every(request => request.method === 'GET'));
});

test('a successful owned write rejected by project shaping keeps its warning and withholds private response data', async t => {
  const w = await setup(t, true);
  w.f.intercept(request => request.method === 'PATCH' ? Response.json(hiddenIssue) : null);
  refused(await w.update(), 'project_not_permitted', true, w.proof);
  assert.equal(w.f.calls.filter(request => request.method === 'PATCH').length, 1);
  assert.equal(w.env.DB.raw.prepare('SELECT state FROM ownership_operations').get().state, 'applied',
    'rejecting the response does not undo the completed write');
});

test('a read rejected by the same project-shaping boundary does not acquire a write warning', async t => {
  const w = await setup(t, false);
  let issueReads = 0;
  w.f.intercept(request => request.path.endsWith('/issues/' + CODE) && ++issueReads === 2
    ? Response.json(hiddenIssue) : null);
  refused(await w.conn.tool('capy_issue_get', { code: CODE }), 'project_not_permitted', false);
  assert.equal(issueReads, 2, 'the permitted preflight lookup precedes the rejected response');
  assert.ok(w.f.calls.every(request => request.method === 'GET'));
});
