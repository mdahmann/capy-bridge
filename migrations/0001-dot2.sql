-- Apply once to an existing pre-Dot-2 database with deliveries.watch and without deliveries.claim.
-- Inspect PRAGMA table_info(deliveries) first. Fresh databases use schema.sql instead.
-- Additive only: no table or existing row is dropped.
ALTER TABLE deliveries ADD COLUMN claim TEXT;

CREATE TABLE IF NOT EXISTS bridge_profiles (principal TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS workspace_agent_runs (
  id TEXT PRIMARY KEY, grant_id TEXT NOT NULL, request_id TEXT NOT NULL, agent_alias TEXT NOT NULL,
  api_trigger_id TEXT NOT NULL, input_hash TEXT NOT NULL, idempotency_key TEXT NOT NULL UNIQUE,
  conversation_key TEXT NOT NULL, state TEXT NOT NULL, run_id TEXT, conversation_url TEXT, run_status TEXT,
  error_code TEXT, http_status INTEGER, lease TEXT, lease_expires_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(grant_id, request_id));
CREATE INDEX IF NOT EXISTS workspace_agent_runs_owner ON workspace_agent_runs(grant_id, request_id);

-- Optional logical-worker routing. All times are epoch milliseconds. Worker names and roles are
-- labels; ownership is the authenticated OAuth grant plus a per-worker capability.
CREATE TABLE IF NOT EXISTS crew_workers (
  id TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS crew_workers_owner ON crew_workers(grant_id, expires_at);

CREATE TABLE IF NOT EXISTS crew_jobs (
  id TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL,
  requester_worker_id TEXT NOT NULL,
  target_worker_id TEXT NOT NULL,
  request_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  prompt TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('queued','leased','completed','failed','cancelled','expired')),
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_hash TEXT,
  lease_until INTEGER,
  result TEXT,
  result_hash TEXT,
  terminal_reason TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  terminal_at INTEGER,
  UNIQUE(grant_id, requester_worker_id, request_key)
);
CREATE INDEX IF NOT EXISTS crew_jobs_target ON crew_jobs(grant_id, target_worker_id, state, created_at);
CREATE INDEX IF NOT EXISTS crew_jobs_requester ON crew_jobs(grant_id, requester_worker_id, created_at);
CREATE INDEX IF NOT EXISTS crew_jobs_maintenance ON crew_jobs(state, expires_at, lease_until);

-- A committed state transition and its notification share one transaction. Payloads contain
-- references only; the authenticated tool call retrieves task text and results.
CREATE TABLE IF NOT EXISTS crew_notifications (
  id TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL,
  worker_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('task_available','task_result')),
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS crew_notifications_worker ON crew_notifications(grant_id, worker_id, created_at);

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

-- Spent refresh credentials retain only their hashes and family relationship until original expiry.
-- A same-client replay revokes that grant's current access and refresh credentials.
CREATE TABLE IF NOT EXISTS oauth_spent_refresh (
  hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS oauth_spent_refresh_expiry ON oauth_spent_refresh(expires_at);

-- Dot 2 conversation correlation: chat-routing-schema.sql
-- Optional correlation only. Raw OpenAI session, subject, and organization values are not stored.
-- A worker stays authorized by its OAuth grant and capability, not by this route association.
CREATE TABLE IF NOT EXISTS crew_chat_routes (
  worker_id TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL,
  route_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS crew_chat_routes_lookup ON crew_chat_routes(grant_id, route_id);
