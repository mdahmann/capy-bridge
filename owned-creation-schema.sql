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
