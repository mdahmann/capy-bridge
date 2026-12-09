-- Optional correlation only. Raw OpenAI session, subject, and organization values are not stored.
-- A worker stays authorized by its OAuth grant and capability, not by this route association.
CREATE TABLE IF NOT EXISTS crew_chat_routes (
  worker_id TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL,
  route_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS crew_chat_routes_lookup ON crew_chat_routes(grant_id, route_id);
