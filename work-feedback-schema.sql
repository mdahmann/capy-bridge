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
