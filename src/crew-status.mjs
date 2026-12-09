// Grant-scoped bridge observations. A successful callback receipt is not proof of a ChatGPT wake.
// Do not return task text, result text, capabilities, callback URLs, or signing material here.
const DAY = 86_400_000;
const unavailable = reason => ({ enabled: true, status: 'unavailable', reason });
const iso = value => value == null ? null : new Date(value).toISOString();
const states = new Set(['pending', 'sending', 'delivered', 'refused', 'failed', 'cancelled']);

export async function crewStatus(env, grant, now = Date.now()) {
  if (env.DOT_ROUTING_ENABLED !== 'true') return { enabled: false };
  if (typeof grant !== 'string' || !grant || grant.length > 200) return unavailable('connection_unavailable');
  const started = Date.now(), clock = () => now + Date.now() - started;
  try {
    // One bounded aggregate query keeps the counts and last receipt in the same SQLite snapshot.
    // Every selected row must be attributable to this exact, still-live OAuth grant.
    const row = await env.DB.prepare(`WITH
      live AS (SELECT MAX(expires_at) AS valid_until FROM oauth_tokens WHERE grant_id = ? AND expires_at > ?),
      workers AS (SELECT id FROM crew_workers WHERE grant_id = ? AND revoked_at IS NULL AND expires_at > ?),
      subscriptions AS (SELECT s.id, s.worker_id, s.expires_at FROM crew_subscriptions s WHERE s.grant_id = ?),
      jobs AS (SELECT id, state, requester_worker_id, target_worker_id, expires_at, attempts FROM crew_jobs WHERE grant_id = ?),
      active_jobs AS (SELECT j.id, j.state FROM jobs j WHERE j.state IN ('queued', 'leased') AND j.expires_at > ?
        AND EXISTS (SELECT 1 FROM workers w WHERE w.id = j.requester_worker_id)
        AND EXISTS (SELECT 1 FROM workers w WHERE w.id = j.target_worker_id)),
      notices AS (SELECT n.id, n.kind FROM crew_notifications n JOIN jobs j ON j.id = n.job_id
        WHERE n.grant_id = ? AND n.created_at > ?
          AND EXISTS (SELECT 1 FROM workers w WHERE w.id = n.worker_id)
          AND ((n.kind = 'task_available' AND j.state = 'queued' AND j.target_worker_id = n.worker_id
              AND j.expires_at > ? AND n.id = 'evt_' || j.id || '_available_' || j.attempts
              AND EXISTS (SELECT 1 FROM workers w WHERE w.id = j.requester_worker_id))
            OR (n.kind = 'task_result' AND j.state IN ('completed', 'failed', 'cancelled', 'expired')
              AND j.requester_worker_id = n.worker_id))
          AND NOT EXISTS (SELECT 1 FROM crew_deliveries d WHERE d.notification_id = n.id
            AND d.state = 'delivered' AND d.status BETWEEN 200 AND 299)),
      receipts AS (SELECT d.state, d.status, d.attempts, d.last_attempt_at, d.updated_at,
          d.notification_id, d.sub_id FROM crew_deliveries d JOIN subscriptions s ON s.id = d.sub_id),
      latest AS (SELECT state, status, attempts, last_attempt_at FROM receipts
        WHERE attempts > 0 AND last_attempt_at > 0
        ORDER BY last_attempt_at DESC, notification_id DESC, sub_id DESC LIMIT 1)
      SELECT live.valid_until,
        (SELECT COUNT(*) FROM workers) AS active_workers,
        (SELECT COUNT(*) FROM subscriptions s WHERE s.expires_at > ?
          AND EXISTS (SELECT 1 FROM workers w WHERE w.id = s.worker_id)) AS active_subscriptions,
        (SELECT COUNT(*) FROM active_jobs WHERE state = 'queued') AS queued_jobs,
        (SELECT COUNT(*) FROM active_jobs WHERE state = 'leased') AS leased_jobs,
        (SELECT COUNT(*) FROM notices WHERE kind = 'task_available') AS undelivered_tasks,
        (SELECT COUNT(*) FROM notices WHERE kind = 'task_result') AS undelivered_results,
        (SELECT COUNT(*) FROM receipts WHERE state = 'pending') AS pending_deliveries,
        (SELECT COUNT(*) FROM receipts WHERE state = 'sending') AS sending_deliveries,
        (SELECT COUNT(*) FROM receipts WHERE state = 'failed') AS failed_deliveries,
        (SELECT COUNT(*) FROM receipts WHERE state = 'refused') AS refused_deliveries,
        (SELECT MAX(updated_at) FROM receipts WHERE state = 'delivered' AND status BETWEEN 200 AND 299) AS last_http_acceptance_at,
        latest.state AS last_state, latest.status AS last_status, latest.attempts AS last_attempts,
        latest.last_attempt_at AS last_attempt_at
      FROM live LEFT JOIN latest ON 1 = 1 WHERE live.valid_until > ?`)
      .bind(grant, now, grant, now, grant, grant, now, grant, now - DAY, now, now, now).first();
    // A read that finishes after the connection has expired cannot return its old observations.
    if (!row || row.valid_until <= clock()) return unavailable('connection_unavailable');
    return {
      enabled: true,
      status: 'available',
      workers: { active: row.active_workers },
      subscriptions: { active: row.active_subscriptions },
      tasks: { queued: row.queued_jobs, leased: row.leased_jobs },
      notifications: { undelivered_tasks: row.undelivered_tasks, undelivered_results: row.undelivered_results },
      delivery: {
        // After unsubscribe, a receipt may no longer have a retained subscription identifying its
        // grant. Omit such receipts instead of guessing ownership or claiming a complete history.
        scope: 'retained_subscriptions',
        pending: row.pending_deliveries,
        sending: row.sending_deliveries,
        failed: row.failed_deliveries,
        refused: row.refused_deliveries,
        last_attempt: row.last_attempt_at == null ? null : {
          state: states.has(row.last_state) ? row.last_state : 'unknown',
          http_status: Number.isInteger(row.last_status) && row.last_status >= 100 && row.last_status <= 599 ? row.last_status : null,
          attempts: row.last_attempts,
          recorded_at: iso(row.last_attempt_at),
        },
        last_http_acceptance_at: iso(row.last_http_acceptance_at),
        chat_wake: 'not_observed',
      },
    };
  } catch { return unavailable('crew_status_unavailable'); }
}
