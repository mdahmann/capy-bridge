// How the owner check holds Cloudflare Access's signing keys: what replaces them, how long they are used,
// and what a refused, redirected or empty answer from Access does. Each test uses its own team address, so
// the keys held from one test are never the keys of another.
import test from 'node:test';
import assert from 'node:assert/strict';
import { isOwner } from '../src/approve.mjs';

const AUD = 'a'.repeat(64), OWNER = 'owner@example.com', MINUTE = 60_000, START = 1_800_000_000_000;
const pair = () => crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const publish = async (key, kid) => ({ ...await crypto.subtle.exportKey('jwk', key.publicKey), kid });
const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const first = await pair(), second = await pair();
let teams = 0;

function setup(t) {
  const team = 'https://team-' + ++teams + '.cloudflareaccess.com', env = { ACCESS_TEAM_DOMAIN: team, ACCESS_AUD: AUD, OWNER_EMAIL: OWNER };
  const state = { answer: null, calls: [] };
  t.mock.method(globalThis, 'fetch', async (url, init) => { state.calls.push({ url: String(url), init }); return state.answer(); });
  const owner = async (key, kid, now) => {
    const body = part({ alg: 'RS256', kid }) + '.' + part({ iss: team, aud: [AUD], email: OWNER, exp: Math.floor(now / 1000) + 300 });
    const jwt = body + '.' + Buffer.from(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key.privateKey, new TextEncoder().encode(body))).toString('base64url');
    return isOwner(new Request('https://bridge.example/approve', { headers: { 'Cf-Access-Jwt-Assertion': jwt } }), env, now);
  };
  return { team, state, owner };
}
const keys = (...list) => () => Response.json({ keys: list });
const BAD = {
  'a refused answer': () => Response.json({ keys: [] }, { status: 503 }),
  'a refused answer that carries keys': null,
  'an answer with no keys': () => Response.json({ keys: [] }),
  'an answer with no usable key': () => Response.json({ keys: [{ kty: 'EC', kid: 'kid-1' }] }),
  'a redirect': () => new Response(null, { status: 302, headers: { Location: 'https://elsewhere.example/certs' } }),
  'an answer that is not JSON': () => new Response('<html>', { status: 200 }),
  'no answer': () => { throw new Error('network'); },
};

test('the keys are fetched from the Access team address without following a redirect', async t => {
  const { team, state, owner } = setup(t);
  state.answer = keys(await publish(first, 'kid-1'));
  assert.equal(await owner(first, 'kid-1', START), true);
  assert.equal(state.calls.length, 1);
  assert.equal(state.calls[0].url, team + '/cdn-cgi/access/certs');
  assert.equal(state.calls[0].init.redirect, 'manual');
});

for (const [name, answer] of Object.entries(BAD)) {
  test('a refresh that gets ' + name + ' leaves the keys already held in use, and adds none', async t => {
    const { state, owner } = setup(t), one = await publish(first, 'kid-1'), two = await publish(second, 'kid-2');
    state.answer = keys(one);
    assert.equal(await owner(first, 'kid-1', START), true);
    // A token under a key id not held asks Access again once a minute has passed.
    state.answer = answer ?? (() => Response.json({ keys: [two] }, { status: 500 }));
    assert.equal(await owner(second, 'kid-2', START + 2 * MINUTE), false);
    assert.equal(state.calls.length, 2);
    assert.equal(await owner(first, 'kid-1', START + 2 * MINUTE), true, 'the key held before the failed refresh');
    assert.equal(state.calls.length, 2, 'a held key needs no fetch');
  });

  test('a first fetch that gets ' + name + ' admits nobody', async t => {
    const { state, owner } = setup(t);
    state.answer = answer ?? (async () => Response.json({ keys: [await publish(first, 'kid-1')] }, { status: 500 }));
    assert.equal(await owner(first, 'kid-1', START), false);
    state.answer = keys(await publish(first, 'kid-1'));
    assert.equal(await owner(first, 'kid-1', START + 1), true, 'the next request asks again and succeeds');
  });
}

test('held keys stop being used ten minutes after the fetch that delivered them, however the refresh goes', async t => {
  const { state, owner } = setup(t), one = await publish(first, 'kid-1');
  state.answer = keys(one);
  assert.equal(await owner(first, 'kid-1', START), true);
  state.answer = BAD['a refused answer'];
  assert.equal(await owner(first, 'kid-1', START + 10 * MINUTE), true, 'still inside the ten minutes: no fetch');
  assert.equal(state.calls.length, 1);
  assert.equal(await owner(first, 'kid-1', START + 10 * MINUTE + 1), false, 'past it, with Access refusing');
  assert.equal(state.calls.length, 2);
  // A failed refresh for an unknown key id in between does not move the ten minutes.
  assert.equal(await owner(first, 'kid-1', START + 30 * MINUTE), false);
  state.answer = keys(one);
  assert.equal(await owner(first, 'kid-1', START + 30 * MINUTE + 1), true, 'accepted again once Access answers');
});

test('a failed refresh for an unknown key id does not lengthen the life of the keys held', async t => {
  const { state, owner } = setup(t);
  state.answer = keys(await publish(first, 'kid-1'));
  assert.equal(await owner(first, 'kid-1', START), true);
  state.answer = BAD['an answer with no keys'];
  assert.equal(await owner(second, 'kid-2', START + 9 * MINUTE), false);
  assert.equal(await owner(first, 'kid-1', START + 10 * MINUTE), true);
  assert.equal(await owner(first, 'kid-1', START + 10 * MINUTE + 1), false);
});

test('rotation: a good refresh replaces the keys, so a withdrawn key stops working and the new one starts', async t => {
  const { state, owner } = setup(t);
  state.answer = keys(await publish(first, 'kid-1'));
  assert.equal(await owner(first, 'kid-1', START), true);
  state.answer = keys(await publish(second, 'kid-2'));
  assert.equal(await owner(second, 'kid-2', START + 30_000), false, 'inside the minute nothing is fetched');
  assert.equal(state.calls.length, 1);
  assert.equal(await owner(second, 'kid-2', START + MINUTE + 1), true);
  assert.equal(state.calls.length, 2);
  assert.equal(await owner(first, 'kid-1', START + MINUTE + 2), false, 'the withdrawn key');
  assert.equal(state.calls.length, 2, 'and asking about it does not fetch again inside the minute');
});

test('an unknown key id asks Access at most once a minute, whether or not the refresh worked', async t => {
  const { state, owner } = setup(t);
  state.answer = keys(await publish(first, 'kid-1'));
  assert.equal(await owner(first, 'kid-1', START), true);
  state.answer = BAD['a refused answer'];
  for (const later of [61_000, 62_000, 90_000, 120_000]) assert.equal(await owner(second, 'kid-2', START + later), false);
  assert.equal(state.calls.length, 2);
  assert.equal(await owner(second, 'kid-2', START + 61_000 + MINUTE + 1), false);
  assert.equal(state.calls.length, 3);
});

test('a key signed under the right id by the wrong key is refused, and keys of one team are not used for another', async t => {
  const a = setup(t), one = await publish(first, 'kid-1');
  a.state.answer = keys(one);
  assert.equal(await a.owner(second, 'kid-1', START), false);
  assert.equal(await a.owner(first, 'kid-1', START), true);
  const b = setup(t);
  b.state.answer = BAD['a refused answer'];
  assert.equal(await b.owner(first, 'kid-1', START + 1), false, 'the other team has delivered no key');
});
