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
