CREATE TABLE IF NOT EXISTS oauth_clients (
  id TEXT PRIMARY KEY, redirect_uris TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS oauth_requests (
  id TEXT PRIMARY KEY, browser_hash TEXT NOT NULL, pairing_code TEXT NOT NULL UNIQUE,
  client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL, state TEXT, code_challenge TEXT NOT NULL,
  approved INTEGER NOT NULL DEFAULT 0, code_hash TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS oauth_tokens (
  hash TEXT PRIMARY KEY, kind TEXT NOT NULL, client_id TEXT NOT NULL, grant_id TEXT NOT NULL,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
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

CREATE TABLE IF NOT EXISTS bridge_profiles (principal TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS workspace_agent_runs (
  id TEXT PRIMARY KEY, grant_id TEXT NOT NULL, request_id TEXT NOT NULL, agent_alias TEXT NOT NULL,
  api_trigger_id TEXT NOT NULL, input_hash TEXT NOT NULL, idempotency_key TEXT NOT NULL UNIQUE,
  conversation_key TEXT NOT NULL, state TEXT NOT NULL, run_id TEXT, conversation_url TEXT, run_status TEXT,
  error_code TEXT, http_status INTEGER, lease TEXT, lease_expires_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(grant_id, request_id));
CREATE INDEX IF NOT EXISTS workspace_agent_runs_owner ON workspace_agent_runs(grant_id, request_id);

-- Dot 2 optional routing: crew-schema.sql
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

-- Dot 2 optional routing: crew-events-schema.sql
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

-- Dot 2 OAuth hardening: oauth-hardening-schema.sql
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

-- Integrated schema: identities-schema.sql
-- Apply once to the existing shared authorization/data database before enabling profile routing.
-- Existing approved connections retain the original single identity, named "legacy" internally.
-- Approval timestamps for migrated connections are their oldest available creation timestamps.
CREATE TABLE IF NOT EXISTS oauth_grant_identities (
  grant_id TEXT PRIMARY KEY,
  identity_id TEXT NOT NULL,
  approved_at INTEGER NOT NULL,
  CHECK (length(grant_id) BETWEEN 1 AND 200),
  CHECK (length(identity_id) BETWEEN 1 AND 48)
);
CREATE INDEX IF NOT EXISTS oauth_grant_identities_identity ON oauth_grant_identities(identity_id);
CREATE TRIGGER IF NOT EXISTS oauth_grant_identity_immutable
BEFORE UPDATE OF grant_id, identity_id ON oauth_grant_identities
WHEN NEW.grant_id != OLD.grant_id OR NEW.identity_id != OLD.identity_id
BEGIN
  SELECT RAISE(ABORT, 'grant_identity_immutable');
END;

INSERT OR IGNORE INTO oauth_grant_identities (grant_id, identity_id, approved_at)
SELECT grant_id, 'legacy', MIN(created_at) FROM oauth_tokens GROUP BY grant_id;
INSERT OR IGNORE INTO oauth_grant_identities (grant_id, identity_id, approved_at)
SELECT id, 'legacy', created_at FROM oauth_requests WHERE approved = 1;

-- Integrated schema: work-feedback-schema.sql
-- A separate feedback inbox uses the existing verified per-worker callback. It never
-- sends a shared personal-dot callback a copy of an owned conversation's feedback.
CREATE TABLE IF NOT EXISTS work_feedback_state (
  namespace TEXT NOT NULL, resource_kind TEXT NOT NULL, resource_id TEXT NOT NULL,
  epoch INTEGER NOT NULL, cursor TEXT, seen TEXT NOT NULL DEFAULT '{}',
  checked_at INTEGER NOT NULL DEFAULT 0, lease TEXT, lease_until INTEGER NOT NULL DEFAULT 0,
  problem TEXT, PRIMARY KEY(namespace, resource_kind, resource_id));
CREATE TABLE IF NOT EXISTS work_feedback_notifications (
  id TEXT PRIMARY KEY, namespace TEXT NOT NULL, resource_kind TEXT NOT NULL,
  resource_id TEXT NOT NULL, resource_ref TEXT NOT NULL, project_id TEXT NOT NULL,
  epoch INTEGER NOT NULL, identity_id TEXT NOT NULL, grant_id TEXT NOT NULL,
  worker_id TEXT NOT NULL, changes TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS work_feedback_owner ON work_feedback_notifications(identity_id, grant_id, worker_id, created_at);
CREATE TABLE IF NOT EXISTS work_feedback_deliveries (
  notification_id TEXT NOT NULL, sub_id TEXT NOT NULL, state TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0, status INTEGER, lease TEXT, attempt_token TEXT,
  last_attempt_at INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY(notification_id, sub_id));
CREATE INDEX IF NOT EXISTS work_feedback_due ON work_feedback_deliveries(state, next_at);

-- Integrated schema: ownership-schema.sql
-- Shared across every approved identity. Never partition or expire an owner by profile/worker TTL.
CREATE TABLE IF NOT EXISTS ownership_resources (
  namespace TEXT NOT NULL,
  resource_kind TEXT NOT NULL CHECK(resource_kind IN ('thread','issue')),
  resource_id TEXT NOT NULL,
  resource_ref TEXT NOT NULL,
  project_id TEXT NOT NULL,
  owner_identity_id TEXT NOT NULL,
  owner_grant_id TEXT NOT NULL,
  owner_worker_id TEXT NOT NULL,
  epoch INTEGER NOT NULL CHECK(epoch >= 1),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(namespace, resource_kind, resource_id)
);
CREATE INDEX IF NOT EXISTS ownership_resources_owner ON ownership_resources(namespace, owner_identity_id, owner_worker_id);

-- An admitted operation is a durable exclusion fence, not a lease. It never expires automatically.
-- Only the in-process executor gets its random token; a hash is retained here. Unknown outcomes
-- block handoff and subsequent mutations until authoritative reconciliation establishes finality.
CREATE TABLE IF NOT EXISTS ownership_operations (
  id TEXT PRIMARY KEY,
  namespace TEXT NOT NULL,
  resource_kind TEXT NOT NULL CHECK(resource_kind IN ('thread','issue')),
  resource_id TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  identity_id TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  worker_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  operation TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('admitted','dispatched','uncertain','applied','not_applied')),
  outcome_hash TEXT,
  created_at INTEGER NOT NULL,
  dispatched_at INTEGER,
  settled_at INTEGER,
  updated_at INTEGER NOT NULL,
  UNIQUE(namespace, resource_kind, resource_id, epoch, request_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS ownership_one_unresolved ON ownership_operations(namespace, resource_kind, resource_id)
  WHERE state IN ('admitted','dispatched','uncertain');
CREATE INDEX IF NOT EXISTS ownership_operations_resource ON ownership_operations(namespace, resource_kind, resource_id, created_at);

CREATE TABLE IF NOT EXISTS ownership_handoffs (
  id TEXT PRIMARY KEY,
  namespace TEXT NOT NULL,
  resource_kind TEXT NOT NULL CHECK(resource_kind IN ('thread','issue')),
  resource_id TEXT NOT NULL,
  resource_ref TEXT NOT NULL,
  project_id TEXT NOT NULL,
  from_identity_id TEXT NOT NULL,
  from_grant_id TEXT NOT NULL,
  from_worker_id TEXT NOT NULL,
  from_epoch INTEGER NOT NULL,
  to_identity_id TEXT NOT NULL,
  to_grant_id TEXT NOT NULL,
  to_worker_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('offered','accepted','cancelled')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(namespace, resource_kind, resource_id, from_epoch, request_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS ownership_one_handoff ON ownership_handoffs(namespace, resource_kind, resource_id) WHERE state='offered';

-- Integrated schema: owned-creation-schema.sql
-- One project fence covers the interval before a new upstream ID can be bound to its owner.
-- No state expires automatically. Uncertain creation requires authoritative reconciliation.
CREATE TABLE IF NOT EXISTS ownership_creations (
  id TEXT PRIMARY KEY,
  namespace TEXT NOT NULL,
  project_id TEXT NOT NULL,
  identity_id TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  worker_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  operation TEXT NOT NULL CHECK(operation IN ('threads.create','issues.create')),
  resource_kind TEXT NOT NULL CHECK(resource_kind IN ('thread','issue')),
  provider_request_id TEXT,
  token_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('admitted','dispatched','uncertain','applied','not_applied')),
  resource_id TEXT,
  resource_ref TEXT,
  failure_code TEXT,
  upstream_status INTEGER,
  evidence_hash TEXT,
  created_at INTEGER NOT NULL,
  dispatched_at INTEGER,
  settled_at INTEGER,
  updated_at INTEGER NOT NULL,
  UNIQUE(namespace, identity_id, grant_id, worker_id, request_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS ownership_one_unbound_creation ON ownership_creations(namespace, project_id)
  WHERE state IN ('admitted','dispatched','uncertain');
CREATE INDEX IF NOT EXISTS ownership_creations_owner ON ownership_creations(namespace, identity_id, grant_id, worker_id, created_at);
