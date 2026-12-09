-- Spent refresh credentials retain only their hashes and family relationship until original expiry.
-- A same-client replay revokes that grant's current access and refresh credentials.
CREATE TABLE IF NOT EXISTS oauth_spent_refresh (
  hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS oauth_spent_refresh_expiry ON oauth_spent_refresh(expires_at);
