-- Fresh-schema definitions for identity-isolated legacy event state.
-- Existing deployments use migrations/0002-legacy-identities.sql once instead.
CREATE TABLE IF NOT EXISTS subscriptions (
  id TEXT PRIMARY KEY, identity_id TEXT NOT NULL DEFAULT 'legacy', grant_id TEXT NOT NULL,
  name TEXT NOT NULL, args TEXT NOT NULL, callback TEXT NOT NULL, secret TEXT NOT NULL,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS subscriptions_identity_expiry ON subscriptions(identity_id, expires_at);

-- Historical deliveries may have no source_kind; the dispatch fence derives it from the
-- stored event name. Existing IDs, callback ciphertext and authenticated-data IDs stay intact.
CREATE TABLE IF NOT EXISTS deliveries (
  event_id TEXT NOT NULL, sub TEXT NOT NULL, identity_id TEXT NOT NULL DEFAULT 'legacy',
  source TEXT NOT NULL, source_kind TEXT CHECK(source_kind IS NULL OR source_kind IN ('thread','issue')),
  watch TEXT, claim TEXT, body TEXT NOT NULL, state TEXT NOT NULL, status INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (event_id, sub));
CREATE INDEX IF NOT EXISTS deliveries_identity_due ON deliveries(identity_id, state, next_at);

CREATE TABLE IF NOT EXISTS issues (
  identity_id TEXT NOT NULL DEFAULT 'legacy', id TEXT NOT NULL, code TEXT NOT NULL,
  project TEXT NOT NULL, assigned INTEGER NOT NULL, mentioned INTEGER NOT NULL,
  updated_at TEXT NOT NULL, closed INTEGER NOT NULL, first_seen INTEGER NOT NULL,
  seen_assigned INTEGER NOT NULL, seen_mentioned INTEGER NOT NULL, seen_updated_at TEXT,
  checked_at INTEGER NOT NULL DEFAULT 0, comments TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (identity_id, id));
CREATE INDEX IF NOT EXISTS issues_identity_checked ON issues(identity_id, checked_at);

CREATE TABLE IF NOT EXISTS watches (
  identity_id TEXT NOT NULL DEFAULT 'legacy', thread TEXT NOT NULL, enrollment TEXT NOT NULL UNIQUE,
  project TEXT NOT NULL, added_at INTEGER NOT NULL, cursor TEXT, seen TEXT NOT NULL DEFAULT '{}',
  baselined INTEGER NOT NULL DEFAULT 0, checked_at INTEGER NOT NULL DEFAULT 0, problem TEXT,
  PRIMARY KEY (identity_id, thread));
CREATE INDEX IF NOT EXISTS watches_identity_checked ON watches(identity_id, checked_at);

CREATE TABLE IF NOT EXISTS state (
  identity_id TEXT NOT NULL DEFAULT 'legacy', key TEXT NOT NULL, value TEXT NOT NULL,
  PRIMARY KEY (identity_id, key));
