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
