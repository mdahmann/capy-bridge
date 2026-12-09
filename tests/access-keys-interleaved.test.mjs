// Requests that overlap while the Access signing keys are being fetched. The keys held are shared, so these
// tests hold a fetch open, let another request run, and then let the first one finish.
import test from 'node:test';
import assert from 'node:assert/strict';
import { isOwner } from '../src/approve.mjs';

const AUD = 'a'.repeat(64), OWNER = 'owner@example.com', MINUTE = 60_000, START = 1_800_000_000_000;
const pair = () => crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const publish = async (key, kid) => ({ ...await crypto.subtle.exportKey('jwk', key.publicKey), kid });
const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const one = await pair(), two = await pair(), other = await pair();
let teams = 0;
const team = () => 'https://interleaved-' + ++teams + '.cloudflareaccess.com';

// Every fetch waits until the test answers it, in the order the test chooses.
function access(t) {
  const waiting = [];
  t.mock.method(globalThis, 'fetch', url => new Promise(resolve => waiting.push({ team: new URL(String(url)).origin, resolve })));
  // Signing and key import run off the main thread, so a request needs real time, not one turn, to reach its fetch.
  const settle = () => new Promise(resolve => setTimeout(resolve, 40));
  return { waiting, settle, async answer(index, response) { waiting[index].resolve(response); await settle(); } };
}
async function owner(domain, key, kid, now) {
  const body = part({ alg: 'RS256', kid }) + '.' + part({ iss: domain, aud: [AUD], email: OWNER, exp: Math.floor(now / 1000) + 300 });
  const jwt = body + '.' + Buffer.from(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key.privateKey, new TextEncoder().encode(body))).toString('base64url');
  return isOwner(new Request('https://bridge.example/approve', { headers: { 'Cf-Access-Jwt-Assertion': jwt } }), { ACCESS_TEAM_DOMAIN: domain, ACCESS_AUD: AUD, OWNER_EMAIL: OWNER }, now);
}
const keys = (...list) => Response.json({ keys: list });
const refused = () => Response.json({ keys: [] }, { status: 503 });

test('a request whose own team delivers no key is not answered with another team\'s keys fetched meanwhile', async t => {
  const a = team(), b = team(), net = access(t);
  // The token names team A as issuer but is signed with team B's key, under a key id team B publishes.
  const forged = owner(a, other, 'kid-1', START);
  await net.settle();
  const honest = owner(b, other, 'kid-1', START + 1);
  await net.settle();
  assert.deepEqual(net.waiting.map(call => call.team), [a, b]);
  await net.answer(1, keys(await publish(other, 'kid-1')));
  assert.equal(await honest, true);
  await net.answer(0, refused());
  assert.equal(await forged, false);
});

test('a request is checked against the keys its own team delivered, whatever another team published meanwhile', async t => {
  const a = team(), b = team(), net = access(t);
  const first = owner(a, one, 'kid-1', START);
  await net.settle();
  const second = owner(b, other, 'kid-1', START + 1);
  await net.settle();
  await net.answer(1, keys(await publish(other, 'kid-1')));
  assert.equal(await second, true);
  await net.answer(0, keys(await publish(one, 'kid-1')));
  assert.equal(await first, true, 'team A\'s owner, under team A\'s key');
  // And team B's keys, still held, are not replaced by team A's late answer.
  const again = owner(b, other, 'kid-1', START + 2);
  await net.settle();
  assert.equal(await again, true);
  assert.equal(net.waiting.length, 2, 'no further fetch');
});

test('a slow answer that arrives after a newer one of the same team does not replace the newer keys', async t => {
  const a = team(), b = team(), net = access(t);
  const slow = owner(a, one, 'kid-1', START);
  await net.settle();
  // Another team is configured in between, so team A starts again with nothing held.
  const elsewhere = owner(b, other, 'kid-1', START + 1);
  await net.settle();
  await net.answer(1, keys(await publish(other, 'kid-1')));
  assert.equal(await elsewhere, true);
  // Team A has rotated: the newer answer carries only the second key.
  const newer = owner(a, two, 'kid-2', START + MINUTE);
  await net.settle();
  assert.equal(net.waiting.length, 3);
  await net.answer(2, keys(await publish(two, 'kid-2')));
  assert.equal(await newer, true);
  // Now the first, slow answer lands with the key that has since been withdrawn.
  await net.answer(0, keys(await publish(one, 'kid-1')));
  assert.equal(await slow, false, 'the withdrawn key is not accepted on the strength of the stale answer');
  const after = owner(a, two, 'kid-2', START + MINUTE + 1);
  await net.settle();
  assert.equal(await after, true, 'the newer keys are still the ones held');
  assert.equal(net.waiting.length, 3, 'and no fetch was needed');
  // The ten minutes run from the newer fetch, not from the slow one.
  assert.equal(await owner(a, two, 'kid-2', START + 11 * MINUTE), true);
});

test('requests of one team that need the keys at the same time each fetch for themselves, and the newest answer wins', async t => {
  const a = team(), net = access(t);
  const first = owner(a, one, 'kid-1', START);
  await net.settle();
  const second = owner(a, two, 'kid-2', START + 9);
  await net.settle();
  assert.equal(net.waiting.length, 2, 'no request waits on a fetch another request started');
  // The later request is answered first, with the rotated key; the earlier one then gets the old key.
  await net.answer(1, keys(await publish(two, 'kid-2')));
  assert.equal(await second, true);
  await net.answer(0, keys(await publish(one, 'kid-1')));
  assert.equal(await first, false, 'checked against the newer keys of its team');
  const after = owner(a, two, 'kid-2', START + 10);
  await net.settle();
  assert.equal(await after, true);
  assert.equal(net.waiting.length, 2, 'the newest keys are the ones held');
});

test('a request whose fetch never answers does not hold up another request of the same team', async t => {
  const a = team(), net = access(t);
  owner(a, one, 'kid-1', START);
  await net.settle();
  const second = owner(a, one, 'kid-1', START + 1);
  await net.settle();
  await net.answer(1, keys(await publish(one, 'kid-1')));
  assert.equal(await second, true);
  net.waiting[0].resolve(new Response(null, { status: 503 }));
});
