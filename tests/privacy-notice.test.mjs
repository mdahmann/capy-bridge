// The notice a person sees before a connection is approved: on the sign-in page and on the owner's form.
import test from 'node:test';
import assert from 'node:assert/strict';
import { environment } from './d1.mjs';
import { signIn } from './helpers.mjs';
import { privacyNotice } from '../src/oauth.mjs';

const NOTICE = 'https://operator.example/privacy', NONE = 'The operator has not published a privacy notice for this connector.';
const LINK = '<a href="https://operator.example/privacy" rel="noopener noreferrer">Read the operator&#39;s privacy notice</a>'.replace('&#39;', "'");

test('the sign-in page shows the notice and the operator\'s link above the pairing code, before any approval', async () => {
  const env = { ...environment(), PRIVACY_NOTICE_URL: NOTICE, OPERATOR_CONTACT: 'Example Operator, ops@operator.example' }, s = await signIn(env);
  assert.ok(s.html.includes(LINK));
  assert.equal(s.headers.get('Content-Security-Policy'), "default-src 'none'; form-action 'self'");
  assert.equal(s.headers.get('Referrer-Policy'), 'no-referrer');
  assert.equal(s.headers.get('Cache-Control'), 'no-store');
  assert.ok(s.html.includes('run by its operator (Example Operator, ops@operator.example), not by Capy or by the app you are connecting'));
  assert.ok(s.html.includes('read and change Capy data'));
  // The page does not pretend to come first: it says what starting the sign-in already stored.
  assert.ok(s.html.includes('Starting this sign-in has already stored a pending request here (a pairing code and the app\'s sign-in details). It expires after ten minutes and is deleted at a later clean-up.'));
  assert.deepEqual([env.DB.raw.prepare('SELECT count(*) AS n FROM oauth_clients').get().n, env.DB.raw.prepare('SELECT count(*) AS n FROM oauth_requests').get().n], [1, 1]);
  assert.ok(s.html.indexOf('Before you approve') < s.html.indexOf('Pairing code'));
  assert.equal(env.DB.raw.prepare('SELECT count(*) AS n FROM oauth_requests WHERE approved = 1').get().n, 0);
  assert.equal(env.DB.raw.prepare('SELECT count(*) AS n FROM oauth_tokens').get().n, 0);
});

test('with nothing configured the page says no notice was published rather than staying silent', async () => {
  const s = await signIn(environment());
  assert.ok(s.html.includes(NONE));
  assert.ok(s.html.includes('run by its operator, not by Capy'));
  assert.equal(s.html.includes('<a '), false);
});

test('only a plain https address is linked; anything else counts as no notice', () => {
  for (const bad of ['http://operator.example/privacy', 'javascript:alert(1)', 'data:text/html,x', 'https://user:pw@operator.example/', 'operator.example/privacy', '',
    'https://operator.example/' + 'a'.repeat(500), 'https://operator.example/a b', 'https://operator.example/\nx', 7, null, ['https://operator.example/']]) {
    const line = privacyNotice({ PRIVACY_NOTICE_URL: bad });
    assert.ok(line.includes(NONE), String(bad).slice(0, 40));
    assert.equal(line.includes('<a '), false);
  }
  assert.ok(privacyNotice({ PRIVACY_NOTICE_URL: NOTICE }).includes(LINK));
  assert.ok(privacyNotice(undefined).includes(NONE));
});

test('operator text and addresses cannot inject markup', () => {
  const line = privacyNotice({ PRIVACY_NOTICE_URL: 'https://operator.example/p?a="><script>x</script>&b=\'1', OPERATOR_CONTACT: '<img src=x onerror=1> & "Ops"' });
  assert.equal(/<script|<img|onerror=1>/.test(line), false);
  assert.ok(line.includes('(&lt;img src=x onerror=1&gt; &amp; &quot;Ops&quot;)'));
  assert.equal((line.match(/<a /g) ?? []).length, 1);
  for (const contact of ['x'.repeat(201), 'two\nlines', '', 5]) assert.ok(privacyNotice({ OPERATOR_CONTACT: contact }).includes('run by its operator, not by Capy'));
});
