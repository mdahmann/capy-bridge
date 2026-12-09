-- Optional, separately approved queue-only connection delegation. Do not add this file to
-- the held identity rollout manifest. The runtime flag is default-off even after migration.
CREATE TABLE IF NOT EXISTS crew_connection_delegations (
  grant_id TEXT NOT NULL,
  worker_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  identity_id TEXT NOT NULL,
  token_generation TEXT NOT NULL,
  permissions_json TEXT NOT NULL CHECK(json_valid(permissions_json)),
  allowed_targets_json TEXT NOT NULL CHECK(json_valid(allowed_targets_json)),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  PRIMARY KEY(grant_id, worker_id)
);
CREATE INDEX IF NOT EXISTS crew_connection_delegations_expiry ON crew_connection_delegations(expires_at);

-- A lease is sealed solely so the same uncertain claim request can retrieve its receipt.
-- This is never a recoverable worker capability, nor a credential for another operation.
CREATE TABLE IF NOT EXISTS crew_connection_claims (
  grant_id TEXT NOT NULL,
  worker_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  delegation_revision TEXT NOT NULL,
  job_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  lease_hash TEXT NOT NULL,
  sealed_lease TEXT NOT NULL,
  lease_until INTEGER NOT NULL,
  finish_nonce TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(grant_id, worker_id, request_id),
  UNIQUE(job_id, attempt)
);
CREATE INDEX IF NOT EXISTS crew_connection_claims_expiry ON crew_connection_claims(lease_until);
