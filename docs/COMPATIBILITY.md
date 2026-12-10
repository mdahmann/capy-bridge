# Compatibility notes

## Against the API description published 2026-12-09

This release is built from that description. Compared with builds made from the 2026-11-11 description:

- `capy_issue_update`: `dueAt` and `parent` accept a string only. `null` was accepted before and is now refused before the request is sent, so a due date or parent cannot be cleared through this tool. This follows the published description; it is recorded here as a known narrowing, not a new capability.
- Message and event identifiers are accepted at 13 to 26 characters, where exactly 26 were required.
- `capy_threads_list` and `capy_thread_create` still require `projectId`, by this project's own rule in `contracts/field-policy.csv`, although the description has made it optional. The description's new `captainId` field on thread creation is not offered.
- No tool was added or removed, and no tool gained or lost an input field or a required field.

## Clients

| Client | Sign-in | Status |
|---|---|---|
| ChatGPT custom MCP connectors | built in | Used with earlier private builds of this code. Not yet connected to this package. |
| Claude (`claude.ai` custom connectors) | built in | Exercised by the test suite with a stand-in client only. No real Claude sign-in has been observed. |
| Any other remote MCP client | only at addresses listed in `OAUTH_REDIRECT_URIS` | Exercised by the test suite with stand-in clients only. No real client has been tried. |

Event subscriptions and notifications are offered to ChatGPT only. See [INSTALL.md](../INSTALL.md), Other MCP clients.
