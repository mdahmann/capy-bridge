import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { environment } from './d1.mjs';
import { ownerRecovery } from '../src/ownership-recovery.mjs';
import { ownershipTools } from '../src/ownership.mjs';
import { resolveIdentityEnvironment } from '../src/identities.mjs';

const ORIGIN = 'https://bridge.example', PATH = '/owner-recovery', TEAM = 'https://recovery.cloudflareaccess.com';
const AUD = 'recovery-owner-audience', OWNER = 'owner@example.com';
const SOURCE = 'wrk_' + 's'.repeat(24), TARGET = 'wrk_' + 't'.repeat(24), OTHER = 'wrk_' + 'x'.repeat(24);
const GRANT_SOURCE = 'private_source_grant', GRANT_TARGET = 'private_destination_grant';
const pair = () => crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const ownerKey = await pair(), strangerKey = await pair();
const jwk = { ...await crypto.subtle.exportKey('jwk', ownerKey.publicKey), kid: 'owner-recovery-test' };
const encoded = value => Buffer.from(JSON.stringify(value)).toString('base64url');
async function jwt(claims = {}, key = ownerKey.privateKey) {
  const seconds = Math.floor(Date.now() / 1000), body = encoded({ alg: 'RS256', kid: jwk.kid }) + '.' +
    encoded({ iss: TEAM, aud: [AUD], email: OWNER, iat: seconds, nbf: seconds, exp: seconds + 3600, ...claims });
  return body + '.' + Buffer.from(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, Buffer.from(body))).toString('base64url');
}
const query = () => ({ resource_kind: 'thread', resource_id: 'jam_recovery', expected_epoch: '1', target_worker_id: TARGET });
function hidden(html) {
  return Object.fromEntries([...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map(match => [match[1], match[2]
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')]));
}

async function fixture(t) {
  const env = { ...environment(), OWNERSHIP_ENABLED: 'true', OWNERSHIP_NAMESPACE: 'org_fixture', DOT_ROUTING_ENABLED: 'true',
    ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, OWNER_EMAIL: OWNER, KIWI_CREW_KEY: 'target_private_key' };
  env.BRIDGE_IDENTITIES_JSON = JSON.stringify({
    legacy: { name: 'Tundra', credential_binding: 'CAPY_API_KEY', actor_id: 'user_tundra', target: 'tundra', project_ids: '*', enabled: true },
    kiwi_crew: { name: 'Kiwi Crew', credential_binding: 'KIWI_CREW_KEY', actor_id: 'user_kiwi_crew', target: 'kiwi',
      project_ids: ['project_harbor', 'project_lagoon'], enabled: true },
  });
  env.DB.raw.exec(readFileSync(new URL('../ownership-schema.sql', import.meta.url), 'utf8'));
  const start = Date.now(), w = { env, start, project: 'project_harbor', api: [], requests: [] };
  for (const [grant, identity, worker, expires, name] of [[GRANT_SOURCE, 'legacy', SOURCE, start - 1, '<Old owner>'],
    [GRANT_TARGET, 'kiwi_crew', TARGET, start + 3_600_000, 'Research & build']]) {
    env.DB.raw.prepare('INSERT INTO oauth_grant_identities(grant_id,identity_id,approved_at) VALUES(?,?,?)').run(grant, identity, start);
    env.DB.raw.prepare('INSERT INTO oauth_tokens(hash,kind,client_id,grant_id,created_at,expires_at) VALUES(?,?,?,?,?,?)')
      .run('test_hash_' + grant, 'refresh', 'client_' + identity, grant, start, start + 3_600_000);
    env.DB.raw.prepare('INSERT INTO crew_workers(id,grant_id,name,role,token_hash,created_at,expires_at) VALUES(?,?,?,?,?,?,?)')
      .run(worker, grant, name, 'worker', 'private_capability_hash', start, expires);
  }
  env.DB.raw.prepare(`INSERT INTO ownership_resources(namespace,resource_kind,resource_id,resource_ref,project_id,
    owner_identity_id,owner_grant_id,owner_worker_id,epoch,created_at,updated_at)
    VALUES('org_fixture','thread','jam_recovery','jam_recovery','project_harbor','legacy',?,?,1,?,?)`)
    .run(GRANT_SOURCE, SOURCE, start, start);
  env.DB.raw.prepare(`INSERT INTO ownership_handoffs(id,namespace,resource_kind,resource_id,resource_ref,project_id,
    from_identity_id,from_grant_id,from_worker_id,from_epoch,to_identity_id,to_grant_id,to_worker_id,
    request_id,request_hash,state,created_at,expires_at,updated_at)
    VALUES('hof_old','org_fixture','thread','jam_recovery','jam_recovery','project_harbor','legacy',?,?,1,'kiwi_crew',?,?,
    'old-offer','old-hash','offered',?,?,?)`).run(GRANT_SOURCE, SOURCE, GRANT_TARGET, TARGET, start, start + 3_600_000, start);
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    if (String(url) === TEAM + '/cdn-cgi/access/certs') return Response.json({ keys: [jwk] });
    w.requests.push({ url: String(url), method: options.method ?? 'GET' });
    assert.equal(new URL(url).hostname, 'api.capy.ai');
    assert.equal(options.method ?? 'GET', 'GET', 'recovery never makes an upstream write');
    assert.equal(options.headers.Authorization, 'Bearer target_private_key', 'access is proved with destination credential');
    w.api.push(String(url));
    if (w.onRead) await w.onRead();
    if (w.apiStatus) return Response.json({}, { status: w.apiStatus });
    return Response.json({ id: w.resourceId ?? 'jam_recovery', projectId: w.project });
  });
  t.mock.method(console, 'log', () => {});
  w.owner = () => ({ ...env.DB.raw.prepare('SELECT * FROM ownership_resources').get() });
  w.offer = () => env.DB.raw.prepare('SELECT state FROM ownership_handoffs').get().state;
  w.get = async (values = query(), token, origin = ORIGIN) => ownerRecovery(new Request(origin + PATH +
    (values ? '?' + new URLSearchParams(values) : ''), { headers: { 'Cf-Access-Jwt-Assertion': token ?? await jwt() } }), env);
  w.post = async (values, { token, origin = ORIGIN, urlOrigin = ORIGIN, extraHeaders = {} } = {}) => ownerRecovery(new Request(urlOrigin + PATH, {
    method: 'POST', headers: { 'Cf-Access-Jwt-Assertion': token ?? await jwt(), ...(origin == null ? {} : { Origin: origin }),
      'Content-Type': 'application/x-www-form-urlencoded', ...extraHeaders }, body: new URLSearchParams(values) }), env);
  w.preview = async () => {
    const response = await w.get(); assert.equal(response.status, 200);
    const html = await response.text(), values = { ...hidden(html), confirm: 'yes' };
    assert.ok(values.preview); return { response, html, values };
  };
  w.operation = state => env.DB.raw.prepare(`INSERT INTO ownership_operations(id,namespace,resource_kind,resource_id,epoch,
    identity_id,grant_id,worker_id,request_id,request_hash,operation,token_hash,state,created_at,updated_at)
    VALUES('ownop_unresolved','org_fixture','thread','jam_recovery',1,'legacy',?,?,'pending-write','body-hash','messages.send','executor-hash',?,?,?)`)
    .run(GRANT_SOURCE, SOURCE, state, start, start);
  return w;
}

test('owner-only preview shows an escaped exact transition and no capability, grant or API secrets', async t => {
  const w = await fixture(t), { response, html, values } = await w.preview();
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal(response.headers.get('Referrer-Policy'), 'same-origin');
  assert.equal(response.headers.get('X-Frame-Options'), 'DENY');
  assert.match(html, /&lt;Old owner&gt;/);
  assert.match(html, /Research &amp; build/);
  assert.match(html, /epoch 1/);
  assert.match(html, /project_harbor/);
  for (const secret of [GRANT_SOURCE, GRANT_TARGET, 'private_capability_hash', 'target_private_key', w.env.CAPY_API_KEY]) assert.equal(html.includes(secret), false);
  assert.equal(values.expected_epoch, '1');
  assert.equal(values.target_worker_id, TARGET);
  assert.equal(w.owner().owner_worker_id, SOURCE, 'GET never mutates ownership');
  assert.equal(w.offer(), 'offered');
});

test('owner confirmation moves only the reviewed expired owner and atomically cancels old offers', async t => {
  const w = await fixture(t), { values } = await w.preview();
  const result = await w.post(values);
  assert.equal(result.status, 200);
  assert.match(await result.text(), /Ownership recovered/);
  assert.deepEqual([w.owner().owner_identity_id, w.owner().owner_grant_id, w.owner().owner_worker_id, w.owner().epoch], ['kiwi_crew', GRANT_TARGET, TARGET, 2]);
  assert.equal(w.offer(), 'cancelled');
  assert.equal(w.requests.length, 2);
  assert.ok(w.requests.every(request => request.method === 'GET'));
  assert.equal((await w.post(values)).status, 409, 'replaying a preview cannot advance ownership again');
  assert.equal(w.owner().epoch, 2);
});

test('a revoked grant qualifies, while a live owner must use ordinary handoff', async t => {
  const w = await fixture(t);
  w.env.DB.raw.prepare('UPDATE crew_workers SET expires_at=? WHERE id=?').run(Date.now() + 3_600_000, SOURCE);
  assert.equal((await w.get()).status, 409);
  w.env.DB.raw.prepare('DELETE FROM oauth_tokens WHERE grant_id=?').run(GRANT_SOURCE);
  const { values } = await w.preview();
  assert.equal((await w.post(values)).status, 200);
});

test('a revoked source worker can be recovered even while its grant remains live', async t => {
  const w = await fixture(t);
  w.env.DB.raw.prepare('UPDATE crew_workers SET expires_at=?,revoked_at=? WHERE id=?').run(Date.now() + 3_600_000, Date.now(), SOURCE);
  const { values } = await w.preview();
  assert.equal((await w.post(values)).status, 200);
  assert.equal(w.owner().owner_worker_id, TARGET);
});

test('missing, invalid, other-user or wrong-audience Access credentials cannot read or recover ownership', async t => {
  const w = await fixture(t);
  const invalid = ['', await jwt({ email: 'stranger@example.com' }), await jwt({ aud: ['another-app'] }),
    await jwt({ exp: Math.floor(Date.now() / 1000) - 1 }), await jwt({}, strangerKey.privateKey)];
  for (const token of invalid) {
    assert.equal((await w.get(query(), token)).status, 403);
    assert.equal((await w.post({ ...query(), preview: 'fake', confirm: 'yes' }, { token })).status, 403);
  }
  assert.equal(w.api.length, 0);
  assert.equal(w.owner().owner_worker_id, SOURCE);
});

test('an MCP bearer or worker capability cannot substitute for owner browser authentication', async t => {
  const w = await fixture(t);
  const response = await ownerRecovery(new Request(ORIGIN + PATH, { method: 'POST', headers: {
    Authorization: 'Bearer ordinary_mcp_access_token', Origin: ORIGIN }, body: new URLSearchParams({ ...query(), worker_token: 'x'.repeat(43) }) }), w.env);
  assert.equal(response.status, 403);
  const selected = await resolveIdentityEnvironment(w.env, GRANT_TARGET);
  assert.equal(ownershipTools(selected, async () => ({ kind: 'thread', id: 'jam_recovery', project_id: 'project_harbor' }))
    .some(tool => /recover/i.test(tool.name)), false);
  assert.equal(w.owner().owner_worker_id, SOURCE);
});

test('cross-origin, missing-origin and unconfirmed POSTs cannot commit a preview', async t => {
  const w = await fixture(t), { values } = await w.preview();
  for (const origin of ['https://evil.example', 'null', null]) assert.equal((await w.post(values, { origin })).status, 403);
  assert.equal((await w.post({ ...values, confirm: 'no' })).status, 400);
  assert.equal(w.owner().owner_worker_id, SOURCE);
  assert.equal(w.offer(), 'offered');
});

test('tampered, expired or another-origin previews require fresh review', async t => {
  const w = await fixture(t), { values } = await w.preview();
  const parts = values.preview.split('.'); parts[2] = (parts[2][0] === 'A' ? 'B' : 'A') + parts[2].slice(1);
  assert.equal((await w.post({ ...values, preview: parts.join('.') })).status, 400);
  assert.equal((await w.post(values, { urlOrigin: 'https://another-bridge.example', origin: 'https://another-bridge.example' })).status, 400);
  const later = Date.now() + 6 * 60_000;
  t.mock.method(Date, 'now', () => later);
  assert.equal((await w.post(values)).status, 409);
  assert.equal(w.owner().owner_worker_id, SOURCE);
});

test('POST cannot replace the reviewed worker, epoch, resource or identity through added fields', async t => {
  const w = await fixture(t), { values } = await w.preview();
  for (const change of [{ target_worker_id: OTHER }, { expected_epoch: '2' }, { resource_id: 'jam_different' },
    { identity_id: 'legacy' }, { target_grant_id: GRANT_SOURCE }, { worker_token: 'x'.repeat(43) }]) {
    assert.equal((await w.post({ ...values, ...change })).status, 400);
  }
  const duplicate = new URLSearchParams(values); duplicate.append('target_worker_id', OTHER);
  assert.equal((await w.post(duplicate)).status, 400);
  assert.equal(w.owner().owner_worker_id, SOURCE);
});

for (const state of ['admitted', 'dispatched', 'uncertain']) test(`an unresolved ${state} operation blocks both preview and a previously approved recovery`, async t => {
  const w = await fixture(t), { values } = await w.preview();
  w.operation(state);
  assert.equal((await w.get()).status, 409);
  assert.equal((await w.post(values)).status, 409);
  assert.equal(w.owner().owner_worker_id, SOURCE);
  assert.equal(w.offer(), 'offered');
  assert.equal(w.env.DB.raw.prepare('SELECT state FROM ownership_operations').get().state, state);
});

test('current destination project access is required at preview and again before commit', async t => {
  const w = await fixture(t), { values } = await w.preview();
  w.project = 'project_outside';
  assert.equal((await w.get()).status, 409);
  assert.equal((await w.post(values)).status, 409);
  w.project = 'project_harbor'; w.apiStatus = 403;
  assert.equal((await w.post(values)).status, 409);
  assert.equal(w.owner().owner_worker_id, SOURCE);
});

test('target revocation, mapping removal or profile disable after preview cannot recover work', async t => {
  const w = await fixture(t), { values } = await w.preview();
  w.env.DB.raw.prepare('UPDATE crew_workers SET revoked_at=? WHERE id=?').run(Date.now(), TARGET);
  assert.equal((await w.post(values)).status, 409);
  w.env.DB.raw.prepare('UPDATE crew_workers SET revoked_at=NULL WHERE id=?').run(TARGET);
  const profiles = JSON.parse(w.env.BRIDGE_IDENTITIES_JSON); profiles.kiwi_crew.enabled = false; w.env.BRIDGE_IDENTITIES_JSON = JSON.stringify(profiles);
  assert.equal((await w.post(values)).status, 409);
  profiles.kiwi_crew.enabled = true; w.env.BRIDGE_IDENTITIES_JSON = JSON.stringify(profiles);
  w.env.DB.raw.prepare('DELETE FROM oauth_grant_identities WHERE grant_id=?').run(GRANT_TARGET);
  assert.equal((await w.post(values)).status, 409);
  assert.equal(w.owner().owner_worker_id, SOURCE);
});

test('owner/epoch or new unresolved-write races at the actual CAS leave offers untouched', async t => {
  const w = await fixture(t), { values } = await w.preview(), batch = w.env.DB.batch.bind(w.env.DB);
  w.env.DB.batch = async statements => { w.operation('dispatched'); return batch(statements); };
  assert.equal((await w.post(values)).status, 409);
  assert.equal(w.owner().owner_worker_id, SOURCE);
  assert.equal(w.offer(), 'offered');
  w.env.DB.raw.exec('DELETE FROM ownership_operations');
  w.env.DB.batch = async statements => {
    w.env.DB.raw.prepare('UPDATE ownership_resources SET epoch=2').run(); return batch(statements);
  };
  assert.equal((await w.post(values)).status, 409);
  assert.equal(w.owner().epoch, 2);
  assert.equal(w.owner().owner_worker_id, SOURCE);
  assert.equal(w.offer(), 'offered');
});

test('a source that becomes live or destination that expires at execution cannot be recovered', async t => {
  const w = await fixture(t), { values } = await w.preview(), batch = w.env.DB.batch.bind(w.env.DB);
  w.env.DB.batch = async statements => {
    w.env.DB.raw.prepare('UPDATE crew_workers SET expires_at=? WHERE id=?').run(Date.now() + 3_600_000, SOURCE);
    return batch(statements);
  };
  assert.equal((await w.post(values)).status, 409);
  w.env.DB.raw.prepare('UPDATE crew_workers SET expires_at=0 WHERE id=?').run(SOURCE);
  w.env.DB.batch = async statements => {
    w.env.DB.raw.prepare('UPDATE crew_workers SET expires_at=0 WHERE id=?').run(TARGET); return batch(statements);
  };
  assert.equal((await w.post(values)).status, 409);
  assert.equal(w.owner().owner_worker_id, SOURCE);
  assert.equal(w.offer(), 'offered');
});

test('expiry between batch statements rolls back both ownership and handoff cancellation', async t => {
  const w = await fixture(t), { values } = await w.preview(), db = w.env.DB.raw;
  w.env.DB.batch = async statements => {
    db.exec('BEGIN');
    try {
      const results = [];
      for (let i = 0; i < statements.length; i++) {
        results.push({ meta: { changes: Number(statements[i].now().changes) } });
        if (i === 1) db.prepare('UPDATE crew_workers SET expires_at=0 WHERE id=?').run(TARGET);
      }
      db.exec('COMMIT'); return results;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  };
  assert.equal((await w.post(values)).status, 409);
  assert.equal(w.owner().owner_worker_id, SOURCE);
  assert.equal(w.owner().epoch, 1);
  assert.equal(w.offer(), 'offered');
  assert.ok(db.prepare('SELECT expires_at FROM crew_workers WHERE id=?').get(TARGET).expires_at > Date.now());
});

test('disabled recovery, missing Access settings and oversized forms fail closed', async t => {
  const w = await fixture(t), { values } = await w.preview();
  assert.equal((await w.post({ ...values, extra: 'x'.repeat(9000) })).status, 413);
  w.env.OWNERSHIP_ENABLED = 'false';
  assert.equal((await w.get(null)).status, 404);
  assert.equal((await w.post(values)).status, 404);
  w.env.OWNERSHIP_ENABLED = 'true'; delete w.env.ACCESS_AUD;
  assert.equal((await w.get(null)).status, 403);
  assert.equal((await w.post(values)).status, 403);
  assert.equal(w.owner().owner_worker_id, SOURCE);
});
