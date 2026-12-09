-- Optional per-worker subscriptions. A worker is attached to one callback at a time.
CREATE TABLE IF NOT EXISTS crew_subscriptions (
  id TEXT PRIMARY KEY, grant_id TEXT NOT NULL, worker_id TEXT NOT NULL, callback TEXT NOT NULL,
  secret TEXT NOT NULL, revision TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  UNIQUE(grant_id, worker_id));
CREATE TABLE IF NOT EXISTS crew_deliveries (
  notification_id TEXT NOT NULL, sub_id TEXT NOT NULL, state TEXT NOT NULL, status INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0, lease TEXT, attempt_token TEXT, lease_expires_at INTEGER NOT NULL DEFAULT 0,
  last_attempt_at INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL, PRIMARY KEY(notification_id, sub_id));
CREATE INDEX IF NOT EXISTS crew_deliveries_due ON crew_deliveries(state, next_at);
