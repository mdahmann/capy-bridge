# Database schema

## New installs

Run `schema.sql` once on an empty D1 database. It is the complete schema for v0.1. Nothing else needs applying.

## The other SQL files

| File | For |
|---|---|
| `migrations/0001-dot2.sql`, `migrations/0002-legacy-identities.sql`, `migrations/single-endpoint.json` | upgrading a database created by a private build that predates this release |
| `identities-schema.sql`, `legacy-identities-schema.sql`, `oauth-hardening-schema.sql`, `chat-routing-schema.sql`, `crew-schema.sql`, `crew-events-schema.sql`, `work-feedback-schema.sql` | the same tables as fragments, used by those upgrades and by the tests |
| `ownership-schema.sql`, `owned-creation-schema.sql`, `migrations/0002-ownership.sql`, `migrations/0003-owned-creation.sql`, `crew-connection-delegation-schema.sql` | features that are off and not part of v0.1; do not apply |

These files are kept because the tests prove the upgrade path with them. A new install ignores them.

## Upgrading an older database

There is no version number in the database; read the actual tables and columns first. Take a D1 Time Travel bookmark before any change. The upgrades change primary keys, so the Worker version from before an upgrade cannot run against the upgraded database: restoring the bookmark is the only way back, and it discards whatever was written after it. Stop the cron trigger and wait for running requests to finish before applying anything.

## Rolling back a Worker version

A Worker built from this release needs the schema of this release. Roll back only to a version made for the same schema.
