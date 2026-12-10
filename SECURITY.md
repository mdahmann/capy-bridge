# Security

## Reporting a vulnerability

Please report privately, not in a public issue or pull request.

Use GitHub's **Report a vulnerability** button on this repository's Security tab (private vulnerability reporting). The maintainer enables and verifies that feature as a step of publishing the repository; if the button is missing, open an issue that says only that you have a security report, with no detail. Include what you did, what happened, and the commit you tested. You should get an acknowledgement within seven days. There is no bounty.

Only the latest release is supported.

## What to know before running it

- An approved connection makes the Worker call Capy with the agent's API key whenever the client calls a tool. That includes ordinary writes (sending messages, creating and changing issues, starting and interrupting work) in every project the key can reach. It is not a read-only grant, whatever the client's sign-in screen calls it. Your approval at `/approve` is what stands between a caller and that access. Approve only a pairing code you started yourself.
- `/approve` must sit behind a Cloudflare Access application that admits only the owner. The Worker checks the Access token's signature, audience and email, and refuses without them.
- Which client apps may sign in is decided by redirect address: ChatGPT's is admitted by default, Claude's only when `OAUTH_CLIENTS` names it, and any other must be listed exactly by the operator in `OAUTH_REDIRECT_URIS`. The setting is checked when a sign-in starts, when it continues, at both token exchanges and on every tool call. Removing a client pauses it and does not revoke what was approved. Approval takes two steps: entering a pairing code at `/approve` only shows the stored request (client app, full callback address, client id, start time, other pending sign-ins) with a phishing warning, and the request is approved only when the owner confirms that same request. A listed loopback address accepts any port, so any program on that computer can start a sign-in through it; PKCE and the owner's approval of the pairing code are what stand between that and a connection. The client's self-reported name is never used to decide anything.
- Client registration is open to anyone, as the MCP sign-in flow requires. It is capped, not rate-limited. Anyone who knows the Worker's address can register clients and start sign-ins, and because only five sign-ins can be pending at once, repeated requests can push out a pairing code you have not approved yet. That costs availability only: nothing is approved, and existing connections keep working. If it matters to you, serve the Worker from your own Cloudflare zone and add a rate limiting rule there for `POST /register` and `GET /authorize`. This release does not set one up and has not tested one; without it the risk remains.
- The Access signing keys are fetched from your team address without following redirects, and used for at most ten minutes. A refused, redirected or empty answer never replaces keys already held and never extends them; while no current keys are held, `/approve` and `/owner-recovery` refuse everyone.
- Access tokens, refresh tokens and authorization codes are stored only as SHA-256 hashes. The pairing code shown on the sign-in page is different: it is stored as shown, for the ten minutes a pending sign-in lasts, so the owner can match it at `/approve`. It is not a credential on its own; it authorises nothing without the owner's Access login and the browser that started the sign-in. Callback signing secrets are stored encrypted under `SUBSCRIPTION_ENCRYPTION_KEY`. Callback addresses are stored in plain text.
- A refresh token used a second time ends that sign-in; the owner approves a new one.
- Notifications go only to hosts listed in `CALLBACK_HOSTS`, over HTTPS, signed. With the setting empty, none are sent.
- The sign-in page and approval form show a notice before approval, with a link to the operator's privacy notice when `PRIVACY_NOTICE_URL` is set. Only a plain https address is linked.
- Never commit a real `wrangler.jsonc`, API key or encryption key. `.gitignore` covers the usual names; check what you stage anyway.
- The tests use a local stand-in for D1. Behaviour on hosted D1 under concurrent requests is covered by design, not by an automated test against the hosted service.
