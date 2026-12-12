# Compatibility notes

## Capy 0.12 and the API description fetched 2026-12-12

The bridge uses the [pinned public API](../contracts/PROVENANCE.md). These are the parts of [Capy 0.12](https://capy.ai/changelog/0.12.0) you can use for conversations and handoffs.

| Action | Bridge behavior |
| --- | --- |
| Read or reply to a Captain | Use the Captain's `id` as `threadId` in `capy_messages_list` or `capy_message_send`. The existing thread API handles conversations. Replies default to `queue`. |
| Start a crew thread | Supply `captainId` to `capy_thread_create` for a Captain in the same project. The new thread reports to that Captain and inherits its visibility. This option is unavailable when `OWNERSHIP_ENABLED` is on. |
| List docks | With machine selection enabled on an unrestricted connection, `capy_docks_list` returns organization docks and pools. It cannot discover paired devices. |
| Choose a machine | With [machine selection enabled](../INSTALL.md#choosing-where-work-runs), a new thread can target a `dock` or `device`. Connections limited to specific projects by the bridge cannot call `capy_docks_list` or choose targets. A permitted thread or Captain read may still include a dock ID; that ID does not grant access to the dock or authorize using it as a target. |
| Change where an automation runs | With machine selection enabled, `capy_automation_get` includes its saved `dock` when present. Set `dock` on `capy_automation_update` for future runs; this also requires the optional write. The write is unavailable when `OWNERSHIP_ENABLED` is on. |

Both `capy_threads_list` and `capy_thread_create` still require `projectId`. Use Capy itself to react to a message, answer an inline decision, grant device access or move an existing thread. See [Verification](VERIFICATION.md) for the scope of testing.

If Capy holds a message while device access is pending, the bridge marks the write as uncertain. Do not retry it or submit a replacement. Check the original message in Capy to determine what happened. When `OWNERSHIP_ENABLED` is on, the uncertain write also blocks subsequent owned writes to that thread. The bridge has no automatic reconciliation or unlock path for a held send; resolving device access in Capy does not clear that bridge state. Stop and report the original receipt to the operator.

This uncertainty rule applies to Capy API writes; an HTTP refusal of a direct storage `PUT` during an upload still returns `storage_upload_failed`.

The updated API also lets `capy_issues_list` sort by `order` (`priority`, `status`, `updated`, `created`, `due` or `title`) and `direction` (`asc` or `desc`). The default remains ascending priority. Pass the returned cursor unchanged with the same sort choices for the next page.

## Earlier API descriptions

The 2026-12-11 build recognized three dock error tags but did not expose dock discovery, target selection or `captainId` on thread creation. Its tools and required fields matched the 2026-12-09 build.

The 2026-12-09 build (v0.1.0) changed message and event IDs from exactly 26 characters to 13–26. In `capy_issue_update`, `dueAt` and `parent` now accept strings only. The tool rejects `null`, so it cannot clear those fields.

Builds pinned to either older description need a matching local copy. `--fetch` stops when the published description differs from the build's pin.

## Clients

| Client | Sign-in | Status |
|---|---|---|
| ChatGPT custom MCP connectors | built in | Used with earlier private builds of this code. Not yet connected to this package. |
| Claude (`claude.ai` custom connectors) | built in, off unless `OAUTH_CLIENTS` names it | Connected to the author's own deployment of an earlier private build on 10 December 2026. With v0.1.0 of this package: sign-in, approval and token issue verified on a test deployment the same day; no Capy read. |
| Any other remote MCP client | only at addresses listed in `OAUTH_REDIRECT_URIS` | Exercised by the test suite with stand-in clients only. No real client has been tried. |

**Upgrading.** The Worker's own default is unchanged: with no `OAUTH_CLIENTS` setting, only ChatGPT may sign in, as before. Claude and other clients are admitted only by the settings above, on new and existing installs alike. One narrowing: a client that is not ChatGPT can no longer add or remove thread watches, and removing a client from the settings now also stops its pending sign-ins and token refreshes, not only its tool calls.

Event subscriptions, notifications and changes to the thread watch list are offered to ChatGPT only. See [INSTALL.md](../INSTALL.md), Claude and other MCP clients.
