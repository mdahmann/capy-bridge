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
const firstKey = await pair(), secondKey = await pair(), otherTeamKey = await pair();
let teams = 0;

async function owner(domain, key, kid, now) {
  const body = part({ alg: 'RS256', kid }) + '.' + part({ iss: domain, aud: [AUD], email: OWNER, exp: Math.floor(now / 1000) + 300 });
  const jwt = body + '.' + Buffer.from(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key.privateKey, new TextEncoder().encode(body))).toString('base64url');
  return isOwner(new Request('https://bridge.example/approve', { headers: { 'Cf-Access-Jwt-Assertion': jwt } }), { ACCESS_TEAM_DOMAIN: domain, ACCESS_AUD: AUD, OWNER_EMAIL: OWNER }, now);
}

function setup(t) {
  const team = 'https://team-' + ++teams + '.cloudflareaccess.com';
  const state = { answer: null, calls: [] };
  t.mock.method(globalThis, 'fetch', async (url, init) => { state.calls.push({ url: String(url), init }); return state.answer(); });
  return { team, state, owner: (key, kid, now) => owner(team, key, kid, now) };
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
  state.answer = keys(await publish(firstKey, 'kid-1'));
  assert.equal(await owner(firstKey, 'kid-1', START), true);
  assert.equal(state.calls.length, 1);
  assert.equal(state.calls[0].url, team + '/cdn-cgi/access/certs');
  assert.equal(state.calls[0].init.redirect, 'manual');
});

for (const [name, answer] of Object.entries(BAD)) {
  test('a refresh that gets ' + name + ' leaves the keys already held in use, and adds none', async t => {
    const { state, owner } = setup(t), one = await publish(firstKey, 'kid-1'), two = await publish(secondKey, 'kid-2');
    state.answer = keys(one);
    assert.equal(await owner(firstKey, 'kid-1', START), true);
    // A token under a key id not held asks Access again once a minute has passed.
    state.answer = answer ?? (() => Response.json({ keys: [two] }, { status: 500 }));
    assert.equal(await owner(secondKey, 'kid-2', START + 2 * MINUTE), false);
    assert.equal(state.calls.length, 2);
    assert.equal(await owner(firstKey, 'kid-1', START + 2 * MINUTE), true, 'the key held before the failed refresh');
    assert.equal(state.calls.length, 2, 'a held key needs no fetch');
  });

  test('a first fetch that gets ' + name + ' admits nobody', async t => {
    const { state, owner } = setup(t);
    state.answer = answer ?? (async () => Response.json({ keys: [await publish(firstKey, 'kid-1')] }, { status: 500 }));
    assert.equal(await owner(firstKey, 'kid-1', START), false);
    state.answer = keys(await publish(firstKey, 'kid-1'));
    assert.equal(await owner(firstKey, 'kid-1', START + 1), true, 'the next request asks again and succeeds');
  });
}

test('held keys stop being used ten minutes after the fetch that delivered them, however the refresh goes', async t => {
  const { state, owner } = setup(t), one = await publish(firstKey, 'kid-1');
  state.answer = keys(one);
  assert.equal(await owner(firstKey, 'kid-1', START), true);
  state.answer = BAD['a refused answer'];
  assert.equal(await owner(firstKey, 'kid-1', START + 10 * MINUTE), true, 'still inside the ten minutes: no fetch');
  assert.equal(state.calls.length, 1);
  assert.equal(await owner(firstKey, 'kid-1', START + 10 * MINUTE + 1), false, 'past it, with Access refusing');
  assert.equal(state.calls.length, 2);
  // A failed refresh for an unknown key id in between does not move the ten minutes.
  assert.equal(await owner(firstKey, 'kid-1', START + 30 * MINUTE), false);
  state.answer = keys(one);
  assert.equal(await owner(firstKey, 'kid-1', START + 30 * MINUTE + 1), true, 'accepted again once Access answers');
});

test('a failed refresh for an unknown key id does not lengthen the life of the keys held', async t => {
  const { state, owner } = setup(t);
  state.answer = keys(await publish(firstKey, 'kid-1'));
  assert.equal(await owner(firstKey, 'kid-1', START), true);
  state.answer = BAD['an answer with no keys'];
  assert.equal(await owner(secondKey, 'kid-2', START + 9 * MINUTE), false);
  assert.equal(await owner(firstKey, 'kid-1', START + 10 * MINUTE), true);
  assert.equal(await owner(firstKey, 'kid-1', START + 10 * MINUTE + 1), false);
});

test('rotation: a good refresh replaces the keys, so a withdrawn key stops working and the new one starts', async t => {
  const { state, owner } = setup(t);
  state.answer = keys(await publish(firstKey, 'kid-1'));
  assert.equal(await owner(firstKey, 'kid-1', START), true);
  state.answer = keys(await publish(secondKey, 'kid-2'));
  assert.equal(await owner(secondKey, 'kid-2', START + 30_000), false, 'inside the minute nothing is fetched');
  assert.equal(state.calls.length, 1);
  assert.equal(await owner(secondKey, 'kid-2', START + MINUTE + 1), true);
  assert.equal(state.calls.length, 2);
  assert.equal(await owner(firstKey, 'kid-1', START + MINUTE + 2), false, 'the withdrawn key');
  assert.equal(state.calls.length, 2, 'and asking about it does not fetch again inside the minute');
});

test('an unknown key id asks Access at most once a minute, whether or not the refresh worked', async t => {
  const { state, owner } = setup(t);
  state.answer = keys(await publish(firstKey, 'kid-1'));
  assert.equal(await owner(firstKey, 'kid-1', START), true);
  state.answer = BAD['a refused answer'];
  for (const later of [61_000, 62_000, 90_000, 120_000]) assert.equal(await owner(secondKey, 'kid-2', START + later), false);
  assert.equal(state.calls.length, 2);
  assert.equal(await owner(secondKey, 'kid-2', START + 61_000 + MINUTE + 1), false);
  assert.equal(state.calls.length, 3);
});

test('a key signed under the right id by the wrong key is refused, and keys of one team are not used for another', async t => {
  const a = setup(t), one = await publish(firstKey, 'kid-1');
  a.state.answer = keys(one);
  assert.equal(await a.owner(secondKey, 'kid-1', START), false);
  assert.equal(await a.owner(firstKey, 'kid-1', START), true);
  const b = setup(t);
  b.state.answer = BAD['a refused answer'];
  assert.equal(await b.owner(firstKey, 'kid-1', START + 1), false, 'the other team has delivered no key');
});

// Requests that overlap while the Access signing keys are being fetched. The keys held are shared, so these
// tests hold a fetch open, let another request run, and then let the first one finish.
const team = () => 'https://interleaved-' + ++teams + '.cloudflareaccess.com';

// Every fetch waits until the test answers it, in the order the test chooses.
function access(t) {
  const waiting = [];
  t.mock.method(globalThis, 'fetch', url => new Promise(resolve => waiting.push({ team: new URL(String(url)).origin, resolve })));
  // Signing and key import run off the main thread, so a request needs real time, not one turn, to reach its fetch.
  const settle = () => new Promise(resolve => setTimeout(resolve, 40));
  return { waiting, settle, async answer(index, response) { waiting[index].resolve(response); await settle(); } };
}
const keyResponse = (...list) => Response.json({ keys: list });
const refused = () => Response.json({ keys: [] }, { status: 503 });

test('a request whose own team delivers no key is not answered with another team\'s keys fetched meanwhile', async t => {
  const a = team(), b = team(), net = access(t);
  // The token names team A as issuer but is signed with team B's key, under a key id team B publishes.
  const forged = owner(a, otherTeamKey, 'kid-1', START);
  await net.settle();
  const honest = owner(b, otherTeamKey, 'kid-1', START + 1);
  await net.settle();
  assert.deepEqual(net.waiting.map(call => call.team), [a, b]);
  await net.answer(1, keyResponse(await publish(otherTeamKey, 'kid-1')));
  assert.equal(await honest, true);
  await net.answer(0, refused());
  assert.equal(await forged, false);
});

test('a request is checked against the keys its own team delivered, whatever another team published meanwhile', async t => {
  const a = team(), b = team(), net = access(t);
  const first = owner(a, firstKey, 'kid-1', START);
  await net.settle();
  const second = owner(b, otherTeamKey, 'kid-1', START + 1);
  await net.settle();
  await net.answer(1, keyResponse(await publish(otherTeamKey, 'kid-1')));
  assert.equal(await second, true);
  await net.answer(0, keyResponse(await publish(firstKey, 'kid-1')));
  assert.equal(await first, true, 'team A\'s owner, under team A\'s key');
  // And team B's keys, still held, are not replaced by team A's late answer.
  const again = owner(b, otherTeamKey, 'kid-1', START + 2);
  await net.settle();
  assert.equal(await again, true);
  assert.equal(net.waiting.length, 2, 'no further fetch');
});

test('a slow answer that arrives after a newer one of the same team does not replace the newer keys', async t => {
  const a = team(), b = team(), net = access(t);
  const slow = owner(a, firstKey, 'kid-1', START);
  await net.settle();
  // Another team is configured in between, so team A starts again with nothing held.
  const elsewhere = owner(b, otherTeamKey, 'kid-1', START + 1);
  await net.settle();
  await net.answer(1, keyResponse(await publish(otherTeamKey, 'kid-1')));
  assert.equal(await elsewhere, true);
  // Team A has rotated: the newer answer carries only the second key.
  const newer = owner(a, secondKey, 'kid-2', START + MINUTE);
  await net.settle();
  assert.equal(net.waiting.length, 3);
  await net.answer(2, keyResponse(await publish(secondKey, 'kid-2')));
  assert.equal(await newer, true);
  // Now the first, slow answer lands with the key that has since been withdrawn.
  await net.answer(0, keyResponse(await publish(firstKey, 'kid-1')));
  assert.equal(await slow, false, 'the withdrawn key is not accepted on the strength of the stale answer');
  const after = owner(a, secondKey, 'kid-2', START + MINUTE + 1);
  await net.settle();
  assert.equal(await after, true, 'the newer keys are still the ones held');
  assert.equal(net.waiting.length, 3, 'and no fetch was needed');
  // The ten minutes run from the newer fetch, not from the slow one.
  assert.equal(await owner(a, secondKey, 'kid-2', START + 11 * MINUTE), true);
});

test('requests of one team that need the keys at the same time each fetch for themselves, and the newest answer wins', async t => {
  const a = team(), net = access(t);
  const first = owner(a, firstKey, 'kid-1', START);
  await net.settle();
  const second = owner(a, secondKey, 'kid-2', START + 9);
  await net.settle();
  assert.equal(net.waiting.length, 2, 'no request waits on a fetch another request started');
  // The later request is answered first, with the rotated key; the earlier one then gets the old key.
  await net.answer(1, keyResponse(await publish(secondKey, 'kid-2')));
  assert.equal(await second, true);
  await net.answer(0, keyResponse(await publish(firstKey, 'kid-1')));
  assert.equal(await first, false, 'checked against the newer keys of its team');
  const after = owner(a, secondKey, 'kid-2', START + 10);
  await net.settle();
  assert.equal(await after, true);
  assert.equal(net.waiting.length, 2, 'the newest keys are the ones held');
});

test('a request whose fetch never answers does not hold up another request of the same team', async t => {
  const a = team(), net = access(t);
  owner(a, firstKey, 'kid-1', START);
  await net.settle();
  const second = owner(a, firstKey, 'kid-1', START + 1);
  await net.settle();
  await net.answer(1, keyResponse(await publish(firstKey, 'kid-1')));
  assert.equal(await second, true);
  net.waiting[0].resolve(new Response(null, { status: 503 }));
});
