// Read-only calls to Capy's REST API with the agent's key.
import { boundedText } from './crypto.mjs';

const BASE = 'https://api.capy.ai/api/v1', TIMEOUT_MS = 10_000, MAX_BYTES = 2_000_000;

// reason is a fixed label, safe to log and to show in bridge_status.
export class CapyError extends Error {
  constructor(reason, status = null, retryAfter = null) { super(reason); this.reason = reason; this.status = status; this.retryAfter = retryAfter; }
}

const REASONS = { 401: 'capy_unauthorized', 403: 'capy_forbidden', 404: 'capy_not_found', 429: 'capy_rate_limited' };

// deadline is when the scan this call belongs to must stop: no call starts after it or runs past it.
export async function capy(env, path, query = {}, deadline = Infinity) {
  const left = deadline - Date.now();
  if (left <= 0) throw new CapyError('scan_out_of_time');
  const url = new URL(BASE + path);
  for (const [key, value] of Object.entries(query)) if (value != null) url.searchParams.set(key, value);
  let response;
  try {
    response = await fetch(url, { headers: { Authorization: 'Bearer ' + env.CAPY_API_KEY, Accept: 'application/json' }, redirect: 'manual', signal: AbortSignal.timeout(Math.min(TIMEOUT_MS, left)) });
  } catch { throw new CapyError('capy_unreachable'); }
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new CapyError(REASONS[response.status] ?? (response.status >= 500 ? 'capy_unavailable' : 'capy_refused'), response.status, Number(response.headers.get('Retry-After')) || null);
  }
  const text = await boundedText(response, MAX_BYTES);
  try { return JSON.parse(text ?? ''); } catch { throw new CapyError(text === null ? 'capy_response_too_large' : 'capy_response_unreadable'); }
}
