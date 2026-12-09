import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';

const sql = relative => readFileSync(new URL(relative, import.meta.url), 'utf8');
const shape = db => Object.fromEntries(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
  .map(({ name }) => [name, db.prepare(`PRAGMA table_info(${name})`).all().map(({ name, type, notnull, dflt_value, pk }) => ({ name, type, notnull, dflt_value, pk })).sort((a, b) => a.name.localeCompare(b.name))]));

test('the ordered Dot 2 and identity migrations preserve existing records and match the fresh schema', () => {
  const old = new DatabaseSync(':memory:'), fresh = new DatabaseSync(':memory:');
  try {
    old.exec(sql('./fixtures/schema-before-dot2.sql'));
    old.prepare('INSERT INTO oauth_clients VALUES (?, ?, ?)').run('client_test', '["https://chatgpt.com/connector_platform_oauth_redirect"]', 1);
    old.prepare('INSERT INTO oauth_tokens VALUES (?, ?, ?, ?, ?, ?)').run('hashed_test_only', 'access', 'client_test', 'grant_test', 1, 9999999999999);
    old.prepare('INSERT INTO subscriptions VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('sub_test', 'grant_test', 'capy.issue.activity', '{}', 'https://example.invalid/callback', 'ciphertext_fixture', 1, 9999999999999);
    old.prepare("INSERT INTO deliveries (event_id, sub, source, watch, body, state, next_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?)").run('evt_test', 'sub_test', 'issue_test', null, '{"fixture":true}', 1, 1, 1);
    old.prepare('INSERT INTO state VALUES (?, ?)').run('operator_setting', 'preserve_me');
    const before = Object.fromEntries(['oauth_clients', 'oauth_tokens', 'subscriptions', 'state'].map(name => [name, old.prepare('SELECT * FROM ' + name).all()]));
    old.exec(sql('../migrations/0001-dot2.sql'));
    const upgrade = JSON.parse(sql('../migrations/single-endpoint.json'));
    for (const path of upgrade.apply_once_in_order) old.exec(sql('../' + path));
    fresh.exec(sql('../schema.sql'));
    assert.deepEqual(shape(old), shape(fresh));
    for (const [table, records] of Object.entries(before)) assert.deepEqual(old.prepare('SELECT ' + Object.keys(records[0]).join(',') + ' FROM ' + table).all(), records);
    const delivery = old.prepare('SELECT * FROM deliveries').get();
    assert.equal(delivery.claim, null);
    assert.equal(delivery.state, 'pending');
    assert.equal(delivery.body, '{"fixture":true}');
    assert.equal(delivery.attempts, 0);
    assert.equal(old.prepare('SELECT count(*) AS n FROM crew_jobs').get().n, 0);
    assert.equal(old.prepare('SELECT identity_id FROM oauth_grant_identities WHERE grant_id=?').get('grant_test').identity_id, 'legacy');
    assert.equal(old.prepare('SELECT identity_id FROM subscriptions WHERE id=?').get('sub_test').identity_id, 'legacy');
  } finally { old.close(); fresh.close(); }
});
