-- Apply once after 0001-dot2.sql, together with the reviewed identity-auth migration.
-- Back up/bookmark first. This migration preserves all existing legacy records under
-- identity 'legacy'. It does not alter OAuth tokens, callbacks, secrets, event IDs or leases.
-- The composite keys require the corresponding identity-aware runtime. Do not roll code
-- back to a runtime using ON CONFLICT(id/thread/key) after this migration.
ALTER TABLE subscriptions ADD COLUMN identity_id TEXT NOT NULL DEFAULT 'legacy';
CREATE INDEX subscriptions_identity_expiry ON subscriptions(identity_id, expires_at);
ALTER TABLE deliveries ADD COLUMN identity_id TEXT NOT NULL DEFAULT 'legacy';
ALTER TABLE deliveries ADD COLUMN source_kind TEXT CHECK(source_kind IS NULL OR source_kind IN ('thread','issue'));
CREATE INDEX deliveries_identity_due ON deliveries(identity_id, state, next_at);

CREATE TABLE issues_identity_migration (
  identity_id TEXT NOT NULL DEFAULT 'legacy', id TEXT NOT NULL, code TEXT NOT NULL,
  project TEXT NOT NULL, assigned INTEGER NOT NULL, mentioned INTEGER NOT NULL,
  updated_at TEXT NOT NULL, closed INTEGER NOT NULL, first_seen INTEGER NOT NULL,
  seen_assigned INTEGER NOT NULL, seen_mentioned INTEGER NOT NULL, seen_updated_at TEXT,
  checked_at INTEGER NOT NULL DEFAULT 0, comments TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (identity_id, id));
INSERT INTO issues_identity_migration
  (identity_id,id,code,project,assigned,mentioned,updated_at,closed,first_seen,seen_assigned,seen_mentioned,seen_updated_at,checked_at,comments)
  SELECT 'legacy',id,code,project,assigned,mentioned,updated_at,closed,first_seen,seen_assigned,seen_mentioned,seen_updated_at,checked_at,comments FROM issues;
DROP TABLE issues;
ALTER TABLE issues_identity_migration RENAME TO issues;
CREATE INDEX issues_identity_checked ON issues(identity_id, checked_at);

CREATE TABLE watches_identity_migration (
  identity_id TEXT NOT NULL DEFAULT 'legacy', thread TEXT NOT NULL, enrollment TEXT NOT NULL UNIQUE,
  project TEXT NOT NULL, added_at INTEGER NOT NULL, cursor TEXT, seen TEXT NOT NULL DEFAULT '{}',
  baselined INTEGER NOT NULL DEFAULT 0, checked_at INTEGER NOT NULL DEFAULT 0, problem TEXT,
  PRIMARY KEY (identity_id, thread));
INSERT INTO watches_identity_migration
  (identity_id,thread,enrollment,project,added_at,cursor,seen,baselined,checked_at,problem)
  SELECT 'legacy',thread,enrollment,project,added_at,cursor,seen,baselined,checked_at,problem FROM watches;
DROP TABLE watches;
ALTER TABLE watches_identity_migration RENAME TO watches;
CREATE INDEX watches_identity_checked ON watches(identity_id, checked_at);

CREATE TABLE state_identity_migration (
  identity_id TEXT NOT NULL DEFAULT 'legacy', key TEXT NOT NULL, value TEXT NOT NULL,
  PRIMARY KEY (identity_id, key));
INSERT INTO state_identity_migration (identity_id,key,value) SELECT 'legacy',key,value FROM state;
DROP TABLE state;
ALTER TABLE state_identity_migration RENAME TO state;
