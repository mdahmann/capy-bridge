import test from 'node:test';
import assert from 'node:assert/strict';
import { environment } from './d1.mjs';
import { call, challengeFor, ORIGIN, registerClient, signIn } from './helpers.mjs';
const continueFor = (env, s) => call(env, '/authorize/continue?request=' + s.request, { headers: { Cookie: s.cookie } });

const TEAM = 'https://team.cloudflareaccess.com', AUD = 'a'.repeat(64), OWNER = 'owner@example.com';
const keyPair = () => crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const access = await keyPair(), stranger = await keyPair();
const published = { ...await crypto.subtle.exportKey('jwk', access.publicKey), kid: 'kid-1' };
const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');

// A token as Cloudflare Access would issue it for the owner; each test changes what it is checking.
async function token(claims = {}, { alg = 'RS256', key = access.privateKey } = {}) {
  const seconds = Math.floor(Date.now() / 1000);
  const signed = part({ alg, kid: 'kid-1', typ: 'JWT' }) + '.' + part({ iss: TEAM, aud: [AUD], email: OWNER, iat: seconds, nbf: seconds, exp: seconds + 300, type: 'app', ...claims });
  return signed + '.' + (alg === 'RS256' ? Buffer.from(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, Buffer.from(signed))).toString('base64url') : '');
}
const bridge = t => {
  t.mock.method(globalThis, 'fetch', async url => { assert.equal(String(url), TEAM + '/cdn-cgi/access/certs'); return Response.json({ keys: [published] }); });
  return { ...environment(), ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, OWNER_EMAIL: OWNER };
};
const headers = (jwt, origin) => ({ ...(jwt ? { 'Cf-Access-Jwt-Assertion': jwt } : {}), ...(origin ? { Origin: origin } : {}), 'Content-Type': 'application/x-www-form-urlencoded' });
const open = (env, jwt) => call(env, '/approve', { headers: headers(jwt) });
const submit = (env, jwt, code, origin = ORIGIN, identity, confirm) => call(env, '/approve', { method: 'POST', headers: headers(jwt, origin),
  body: new URLSearchParams({ code, ...(identity === undefined ? {} : { identity_id: identity }), ...(confirm === undefined ? {} : { confirm }) }) });
// The owner enters the code, is shown the stored request, and confirms that request with the page's own form.
const confirmValue = html => /name="confirm" value="([^"]+)"/.exec(html)?.[1];
async function confirmed(env, code, origin = ORIGIN, identity) {
  const shown = await submit(env, await token(), code, origin, identity);
  const value = confirmValue(await shown.clone().text());
  return value ? submit(env, await token(), code, origin, identity, value) : shown;
}
const approved = env => env.DB.raw.prepare('SELECT count(*) AS n FROM oauth_requests WHERE approved = 1').get().n;

test('the owner, signed in through Access, approves by typing the pairing code and ChatGPT\'s window continues', async t => {
  const env = bridge(t), s = await signIn(env);
  assert.match(s.html, /approves this code at https:\/\/bridge\.example\/approve/);
  const form = await open(env, await token());
  assert.equal(form.status, 200);
  const shown = await form.text();
  assert.match(shown, /<form method="post" action="\/approve">/);
  // The owner sees the same notice above the form, before approving anything.
  assert.ok(shown.indexOf('Before you approve') > 0 && shown.indexOf('Before you approve') < shown.indexOf('<form'));
  const typed = s.pairing.slice(0, 4).toLowerCase() + '-' + s.pairing.slice(4) + ' ';
  const done = await confirmed(env, typed);
  assert.equal(done.status, 200);
  assert.match(await done.text(), /Approved/);
  const continued = await call(env, '/authorize/continue?request=' + s.request, { headers: { Cookie: s.cookie } });
  assert.equal(continued.status, 302);
  assert.ok(new URL(continued.headers.get('Location')).searchParams.get('code'));
});

// What a browser puts in Origin when a page posts its own form to its own site depends on the page's referrer
// policy: under no-referrer it sends the word null, under same-origin the site's address (Fetch, "append a
// request Origin header"). The first live use of the page failed on exactly this.
const browserOrigin = page => ({ 'no-referrer': 'null', 'same-origin': ORIGIN })[page.headers.get('Referrer-Policy')];

test('the form the page serves can be submitted by a browser: its own post carries the bridge\'s address as Origin', async t => {
  const env = bridge(t), s = await signIn(env);
  const form = await open(env, await token());
  assert.equal(browserOrigin(form), ORIGIN, 'referrer policy ' + form.headers.get('Referrer-Policy'));
  const wrong = await submit(env, await token(), 'WRONG234', browserOrigin(form));
  assert.match(await wrong.text(), /No connection is waiting with that code/);
  assert.equal(browserOrigin(wrong), ORIGIN, 'the form shown again after a wrong code works too');
  const shown = await submit(env, await token(), s.pairing, browserOrigin(wrong));
  assert.equal(browserOrigin(shown), ORIGIN, 'the confirmation page can post its own form too');
  assert.match(await (await submit(env, await token(), s.pairing, browserOrigin(shown), undefined, confirmValue(await shown.text()))).text(), /Approved/);
  assert.equal((await submit(env, await token(), s.pairing, 'null')).status, 403, 'a post that names no origin is still refused');
  assert.equal(s.html.includes('Pairing code'), true);
  assert.equal((await call(env, '/authorize/continue?request=' + s.request, { headers: { Cookie: s.cookie } })).headers.get('Referrer-Policy') ?? 'no-referrer', 'no-referrer', 'other pages keep sending no referrer');
});

test('entering a code only shows the stored request; nothing is approved until the owner confirms that request', async t => {
  const env = bridge(t), connector = 'https://chatgpt.com/connector/oauth/mallory_connector_1';
  await registerClient(env, connector);
  const clientId = (await (await registerClient(env, connector)).json()).client_id;
  const query = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: connector, state: 'st',
    code_challenge: challengeFor('v'.repeat(50)), code_challenge_method: 'S256', resource: ORIGIN + '/mcp' });
  const started = await (await call(env, '/authorize?' + query)).text();
  const pairing = /<strong>([A-Z2-9]{4})-([A-Z2-9]{4})<\/strong>/.exec(started).slice(1).join('');
  const other = await signIn(env, 'w'.repeat(50));
  const row = env.DB.raw.prepare('SELECT id, created_at FROM oauth_requests WHERE pairing_code = ?').get(pairing);

  const shown = await submit(env, await token(), pairing);
  assert.equal(shown.status, 200);
  const html = await shown.text();
  assert.equal(approved(env), 0, 'entering the code approves nothing');
  assert.equal(env.DB.raw.prepare('SELECT count(*) n FROM oauth_grant_identities').get().n, 0);
  assert.match(html, /Check this sign-in before you approve it/);
  assert.match(html, /if someone else sent you this code or asked you to approve it, do not approve it/);
  assert.ok(html.includes(connector), 'the full callback address is shown');
  assert.match(html, /ChatGPT connector id: <strong>mallory_connector_1<\/strong>/);
  assert.match(html, /Client app: <strong>ChatGPT<\/strong>/);
  assert.ok(html.includes(clientId), 'the client id is shown');
  assert.ok(html.includes(new Date(row.created_at).toISOString()), 'the start time is shown');
  assert.match(html, /1 other sign-in is also waiting/);
  assert.equal(confirmValue(html), row.id);
  assert.equal((await continueFor(env, other)).status, 200);

  for (const [label, confirm] of [['an empty confirmation', ''], ['a guessed request', 'x'.repeat(24)], ['another request\'s confirmation', other.request]]) {
    assert.match(await (await submit(env, await token(), pairing, ORIGIN, undefined, confirm)).text(), /Check this sign-in/, label);
    assert.equal(approved(env), 0, label);
  }
  assert.equal((await submit(env, await token(), pairing, 'https://evil.example', undefined, row.id)).status, 403, 'the confirmation is held to the same origin check');
  assert.equal(approved(env), 0);
  assert.match(await (await submit(env, await token(), pairing, ORIGIN, undefined, row.id)).text(), /Approved/);
  assert.equal(env.DB.raw.prepare('SELECT approved FROM oauth_requests WHERE id = ?').get(row.id).approved, 1);
  assert.equal(env.DB.raw.prepare('SELECT approved FROM oauth_requests WHERE id = ?').get(other.request).approved, 0, 'the other sign-in stays pending');
});

test('refuses anyone who is not the owner signed in through this Access application', async t => {
  const env = bridge(t), s = await signIn(env);
  const good = await token();
  const cases = {
    'no token': null,
    'another person': await token({ email: 'someone@example.com' }),
    'a token without a person, as a service gets': await token({ email: undefined }),
    'a token for another application': await token({ aud: ['b'.repeat(64)] }),
    'a token from another account': await token({ iss: 'https://other.cloudflareaccess.com' }),
    'an expired token': await token({ exp: Math.floor(Date.now() / 1000) - 5 }),
    'a token that is not valid until later': await token({ nbf: Math.floor(Date.now() / 1000) + 3600, exp: Math.floor(Date.now() / 1000) + 7200 }),
    'a token dated in the future': await token({ iat: Math.floor(Date.now() / 1000) + 3600 }),
    'a token with no expiry': await token({ exp: undefined }),
    'a token whose times are not numbers': await token({ exp: '9999999999', nbf: 'now' }),
    'a token signed with another key': await token({}, { key: stranger.privateKey }),
    'an unsigned token': await token({}, { alg: 'none' }),
    'a tampered token': good.split('.')[0] + '.' + part({ iss: TEAM, aud: [AUD], email: OWNER, exp: 9999999999 }) + '.' + good.split('.')[2],
  };
  for (const [label, jwt] of Object.entries(cases)) {
    assert.equal((await open(env, jwt)).status, 403, label);
    assert.equal((await submit(env, jwt, s.pairing)).status, 403, label);
  }
  assert.equal(approved(env), 0);
});

test('refuses a form posted from another site, even with the owner\'s login', async t => {
  const env = bridge(t), s = await signIn(env);
  assert.equal((await submit(env, await token(), s.pairing, 'https://evil.example')).status, 403);
  assert.equal((await submit(env, await token(), s.pairing, null)).status, 403);
  assert.equal(approved(env), 0);
});

test('a wrong, expired or already used code approves nothing', async t => {
  const env = bridge(t), s = await signIn(env);
  const wrong = await submit(env, await token(), 'ZZZZ-ZZZZ');
  assert.match(await wrong.text(), /No connection is waiting with that code/);
  await env.DB.prepare('UPDATE oauth_requests SET expires_at = 1').run();
  assert.match(await (await submit(env, await token(), s.pairing)).text(), /No connection is waiting/);
  assert.equal(approved(env), 0);
  const again = await signIn(env, 'w'.repeat(50));
  assert.match(await (await confirmed(env, again.pairing)).text(), /Approved/);
  assert.match(await (await confirmed(env, again.pairing)).text(), /No connection is waiting/);
});

test('without the Access settings the page refuses everyone and the waiting page does not point to it', async t => {
  const env = { ...bridge(t), ACCESS_AUD: undefined }, s = await signIn(env);
  assert.equal((await open(env, await token())).status, 403);
  assert.equal((await submit(env, await token(), s.pairing)).status, 403);
  assert.equal(s.html.includes('/approve'), false);
  assert.equal(approved(env), 0);
});

const identities = env => {
  env.CAPY_KIWI_API_KEY = 'kiwi_test';
  env.BRIDGE_IDENTITIES_JSON = JSON.stringify({
    legacy: { name: 'Tundra', credential_binding: 'CAPY_API_KEY', actor_id: env.ACTOR_ID, target: env.TARGET, project_ids: '*', enabled: true },
    kiwi: { name: 'Kiwi & friends <test>', credential_binding: 'CAPY_KIWI_API_KEY', actor_id: 'user_kiwi', target: 'kiwi',
      project_ids: ['project_01EXAMPLE00000000000000001', 'project_01EXAMPLE00000000000000002'], enabled: true },
  });
  return env;
};

test('only the protected owner page lists profiles and requires an explicit selection in a configured deployment', async t => {
  const env = identities(bridge(t)), s = await signIn(env);
  const form = await open(env, await token()), html = await form.text();
  assert.match(html, /<select name="identity_id" required>/);
  assert.match(html, /<option value="" selected disabled>Choose a profile/);
  assert.match(html, /Kiwi &amp; friends &lt;test&gt;/);
  assert.match(html, /2 approved projects/);
  assert.equal(html.includes('kiwi_test'), false);
  assert.equal(s.html.includes('identity_id'), false, 'the untrusted requesting browser cannot select an account');
  assert.equal((await submit(env, await token(), s.pairing)).status, 400);
  assert.equal((await submit(env, await token(), s.pairing, ORIGIN, 'missing')).status, 400);
  assert.equal(approved(env), 0);
  assert.equal(env.DB.raw.prepare('SELECT count(*) n FROM oauth_grant_identities').get().n, 0);
  const result = await confirmed(env, s.pairing, ORIGIN, 'kiwi');
  assert.equal(result.status, 200);
  assert.match(await result.text(), /Kiwi &amp; friends &lt;test&gt;/);
  assert.equal(env.DB.raw.prepare('SELECT identity_id FROM oauth_grant_identities WHERE grant_id=?').get(s.request).identity_id, 'kiwi');
  await confirmed(env, s.pairing, ORIGIN, 'legacy');
  assert.equal(env.DB.raw.prepare('SELECT identity_id FROM oauth_grant_identities WHERE grant_id=?').get(s.request).identity_id, 'kiwi', 'another form submission cannot reassociate an approved grant');
});

test('a sign-in from an app this bridge no longer admits cannot be reviewed or approved', async t => {
  const env = bridge(t), claude = 'https://claude.ai/api/mcp/auth_callback';
  env.OAUTH_CLIENTS = 'chatgpt,claude';
  const clientId = (await (await registerClient(env, claude)).json()).client_id;
  const query = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: claude, state: 'st',
    code_challenge: challengeFor('v'.repeat(50)), code_challenge_method: 'S256', resource: ORIGIN + '/mcp' });
  const pairing = /<strong>([A-Z2-9]{4})-([A-Z2-9]{4})<\/strong>/.exec(await (await call(env, '/authorize?' + query)).text()).slice(1).join('');
  const row = env.DB.raw.prepare('SELECT id FROM oauth_requests WHERE pairing_code = ?').get(pairing);
  const shown = await submit(env, await token(), pairing);
  assert.match(await shown.text(), /Client app: <strong>Claude<\/strong>/);

  env.OAUTH_CLIENTS = 'chatgpt';
  for (const confirm of [undefined, row.id]) {
    const response = await submit(env, await token(), pairing, ORIGIN, undefined, confirm);
    assert.equal(response.status, 409);
    const html = await response.text();
    assert.match(html, /no longer admits that app/);
    assert.equal(html.includes('name="confirm"'), false, 'no confirmation is offered');
    assert.equal(approved(env), 0);
    assert.equal(env.DB.raw.prepare('SELECT count(*) n FROM oauth_grant_identities').get().n, 0);
  }
  env.OAUTH_CLIENTS = 'chatgpt,claude';
  assert.match(await (await submit(env, await token(), pairing, ORIGIN, undefined, row.id)).text(), /Approved/);
});

test('profile arguments cannot bypass owner authentication or the same-origin approval requirement', async t => {
  const env = identities(bridge(t)), s = await signIn(env);
  assert.equal((await submit(env, await token({ email: 'stranger@example.com' }), s.pairing, ORIGIN, 'legacy')).status, 403);
  assert.equal((await submit(env, await token(), s.pairing, 'https://evil.example', 'legacy')).status, 403);
  assert.equal(env.DB.raw.prepare('SELECT count(*) n FROM oauth_grant_identities').get().n, 0);
});

test('owner approval cannot select a disabled profile or one without its credential', async t => {
  const env = identities(bridge(t)), s = await signIn(env);
  const entries = JSON.parse(env.BRIDGE_IDENTITIES_JSON);
  entries.kiwi.enabled = false; env.BRIDGE_IDENTITIES_JSON = JSON.stringify(entries);
  assert.equal((await submit(env, await token(), s.pairing, ORIGIN, 'kiwi')).status, 400);
  entries.kiwi.enabled = true; env.BRIDGE_IDENTITIES_JSON = JSON.stringify(entries);
  delete env.CAPY_KIWI_API_KEY;
  assert.equal((await submit(env, await token(), s.pairing, ORIGIN, 'kiwi')).status, 400);
  assert.equal(approved(env), 0);
  assert.equal(env.DB.raw.prepare('SELECT count(*) n FROM oauth_grant_identities').get().n, 0);
});

test('an approved request with no immutable identity binding never produces an authorization code', async t => {
  const env = identities(bridge(t)), s = await signIn(env);
  env.DB.raw.prepare('UPDATE oauth_requests SET approved=1 WHERE id=?').run(s.request);
  const response = await call(env, '/authorize/continue?request=' + s.request + '&identity_id=legacy', { headers: { Cookie: s.cookie } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Location'), null);
  assert.match(await response.text(), /Connection profile unavailable/);
  assert.equal(env.DB.raw.prepare('SELECT code_hash FROM oauth_requests WHERE id=?').get(s.request).code_hash, null);
});
