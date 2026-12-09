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
