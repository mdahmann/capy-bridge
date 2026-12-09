// Stands in for the bridge during a schema cutover. It answers every request the same way and touches nothing:
// no database, no Capy, no sign-in, no approval page, no health check. Its scheduled run does nothing.
// It is uploaded as it is, with no bindings needed, and is replaced by the real Worker when the cutover ends.
const BODY = JSON.stringify({ service: 'capy-wake-bridge', status: 'maintenance' });

export default {
  fetch() {
    return new Response(BODY, { status: 503, headers: { 'Content-Type': 'application/json', 'Retry-After': '60', 'Cache-Control': 'no-store' } });
  },
  scheduled() {},
};
