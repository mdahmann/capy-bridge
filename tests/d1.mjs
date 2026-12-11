// A stand-in for Cloudflare's D1 binding over Node's built-in SQLite, enough for these tests.
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

export function database() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  const statement = (sql, values = []) => ({
    bind: (...next) => statement(sql, next),
    first: async () => db.prepare(sql).get(...values) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...values) }),
    run: async () => { const r = db.prepare(sql).run(...values); return { meta: { changes: Number(r.changes) } }; },
    now: () => db.prepare(sql).run(...values),
  });
  // D1 runs a batch as one transaction; nothing else can run between its statements. It returns one result per statement.
  const batch = async statements => {
    db.exec('BEGIN');
    try {
      const results = statements.map(s => ({ meta: { changes: Number(s.now().changes) } }));
      db.exec('COMMIT');
      return results;
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  };
  return { prepare: sql => statement(sql), batch, raw: db };
}

export const environment = () => ({ DB: database(), CALLBACK_HOSTS: 'connectors.api.openai.com', TARGET: 'kiwi', ACTOR_ID: 'user_agent', CAPY_API_KEY: 'capy_test',
  SUBSCRIPTION_ENCRYPTION_KEY: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64') });

// Keep SQLite execution-time fences on the test's logical clock.
export function setDatabaseClock(db, now) {
  db.raw.function('strftime', (format, value) => {
    assert.equal(value, 'now');
    const ms = now();
    if (format === '%s') return String(Math.floor(ms / 1000));
    assert.equal(format, '%f');
    const at = new Date(ms);
    return `${String(at.getUTCSeconds()).padStart(2, '0')}.${String(at.getUTCMilliseconds()).padStart(3, '0')}`;
  });
}
