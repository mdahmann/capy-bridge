CREATE TABLE IF NOT EXISTS oauth_clients (
  id TEXT PRIMARY KEY, redirect_uris TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS oauth_requests (
  id TEXT PRIMARY KEY, browser_hash TEXT NOT NULL, pairing_code TEXT NOT NULL UNIQUE,
  client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL, state TEXT, code_challenge TEXT NOT NULL,
  approved INTEGER NOT NULL DEFAULT 0, code_hash TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS oauth_tokens (
  hash TEXT PRIMARY KEY, kind TEXT NOT NULL, client_id TEXT NOT NULL, grant_id TEXT NOT NULL,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS subscriptions (
  id TEXT PRIMARY KEY, grant_id TEXT NOT NULL, name TEXT NOT NULL, args TEXT NOT NULL, callback TEXT NOT NULL,
  secret TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
-- One row per event and subscription. source is the issue or thread the event is about, for the hourly wake cap.
-- watch, for a thread event, is the enrollment of the watch that found it; the wake is sent only while that
-- watch stands.
CREATE TABLE IF NOT EXISTS deliveries (
  event_id TEXT NOT NULL, sub TEXT NOT NULL, source TEXT NOT NULL, watch TEXT, body TEXT NOT NULL, state TEXT NOT NULL, status INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (event_id, sub));
-- One row per issue the agent is assigned to or tagged in. assigned, mentioned and updated_at are as Capy last
-- listed them; the seen_ columns and comments (comment id -> fingerprint) are what the last check accounted for.
CREATE TABLE IF NOT EXISTS issues (
  id TEXT PRIMARY KEY, code TEXT NOT NULL, project TEXT NOT NULL, assigned INTEGER NOT NULL, mentioned INTEGER NOT NULL,
  updated_at TEXT NOT NULL, closed INTEGER NOT NULL, first_seen INTEGER NOT NULL,
  seen_assigned INTEGER NOT NULL, seen_mentioned INTEGER NOT NULL, seen_updated_at TEXT,
  checked_at INTEGER NOT NULL DEFAULT 0, comments TEXT NOT NULL DEFAULT '{}');
-- One row per thread the agent asked to watch. enrollment is new each time the thread is added, so a thread
-- removed and added again is a different watch. seen holds the ids of the most recent messages that tagged the
-- agent; problem is why the last read failed, if it did.
CREATE TABLE IF NOT EXISTS watches (
  thread TEXT PRIMARY KEY, enrollment TEXT NOT NULL UNIQUE, project TEXT NOT NULL, added_at INTEGER NOT NULL, cursor TEXT, seen TEXT NOT NULL DEFAULT '{}',
  baselined INTEGER NOT NULL DEFAULT 0, checked_at INTEGER NOT NULL DEFAULT 0, problem TEXT);
CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
