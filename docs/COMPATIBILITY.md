# Compatibility notes

## Against the API description fetched 2026-12-11

This release is built from that description. Compared with builds made from the 2026-12-09 description:

- No tool was added or removed, and no tool gained or lost an input field or a required field.
- The description's new operation that lists docks is not offered. It has a row in `contracts/policy.csv` only because every operation must have one; it is not on the Worker's allowlist and is refused by name.
- The description's new `dock` field, which chooses where a thread or automation runs, is removed by `contracts/field-policy.csv`. `capy_thread_create` refuses a call that carries it before anything is sent to Capy.
- Three error tags about docks that Capy may now return are passed through like its other error tags.
- A release pinned to the 2026-12-09 description, v0.1.0 included, can no longer be installed with `--fetch`, because Capy no longer publishes that description.

## Against the API description published 2026-12-09

v0.1.0 was built from that description. Compared with builds made from the 2026-11-11 description:

- `capy_issue_update`: `dueAt` and `parent` accept a string only. `null` was accepted before and is now refused before the request is sent, so a due date or parent cannot be cleared through this tool. This follows the published description; it is recorded here as a known narrowing, not a new capability.
- Message and event identifiers are accepted at 13 to 26 characters, where exactly 26 were required.
- `capy_threads_list` and `capy_thread_create` still require `projectId`, by this project's own rule in `contracts/field-policy.csv`, although the description has made it optional. The description's new `captainId` field on thread creation is not offered.
- No tool was added or removed, and no tool gained or lost an input field or a required field.

## Clients

| Client | Sign-in | Status |
|---|---|---|
| ChatGPT custom MCP connectors | built in | Used with earlier private builds of this code. Not yet connected to this package. |
| Claude (`claude.ai` custom connectors) | built in, off unless `OAUTH_CLIENTS` names it | Connected to the author's own deployment of an earlier private build on 10 December 2026. With v0.1.0 of this package: sign-in, approval and token issue verified on a test deployment the same day; no Capy read. |
| Any other remote MCP client | only at addresses listed in `OAUTH_REDIRECT_URIS` | Exercised by the test suite with stand-in clients only. No real client has been tried. |

**Upgrading.** The Worker's own default is unchanged: with no `OAUTH_CLIENTS` setting, only ChatGPT may sign in, as before. Claude and other clients are admitted only by the settings above, on new and existing installs alike. One narrowing: a client that is not ChatGPT can no longer add or remove thread watches, and removing a client from the settings now also stops its pending sign-ins and token refreshes, not only its tool calls.

Event subscriptions, notifications and changes to the thread watch list are offered to ChatGPT only. See [INSTALL.md](../INSTALL.md), Claude and other MCP clients.
