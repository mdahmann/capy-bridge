# Where the contracts come from

## contract.json: not in this repository

The Worker builds its Capy tools from `contracts/contract.json`. That file is derived from Capy's published API description, which is Capy's material, so it is **not shipped here**: not the description, not the derived file, not a built Worker. You generate it on your own machine from a copy of the description that you obtain yourself.

- Description this release was qualified against: `https://docs.capy.ai/openapi.json` as fetched on 2026-12-11 (UTC), SHA-256 `a608bb76d94c6c9d0261a5dbf25dba4cfb23923bf9edb7c0e4b88fb857275ce2`, 351096 bytes, 122 operations.
- Contract the generator must produce from it: SHA-256 `a5ab7d14d96b0a1beb4e5853228e792663353a6c43138a3986736a3a016b34da`, 196004 bytes.
- `tools/contract/generate.mjs` accepts only that description and writes only that contract. Anything else stops with an explanation and writes nothing; tests and builds refuse to run without the pinned contract in place.
- **Capy updates its description from time to time.** When it does, a copy fetched that day no longer matches the pin and is refused. That is deliberate: a changed description is reviewed, and its effect on every tool compared, before a new release pins it. It is never accepted automatically. Until then, `--fetch` stops and there is no supported way to install from public sources; only someone who already holds a copy of the pinned description can build. This project does not distribute one.
- Whether you may obtain and use Capy's API description is between you and Capy's terms. This project grants no rights in it.

## This project's own policy, applied on top

The description decides nothing about what is offered. Three original files do:

- `contracts/policy.csv` gives every operation a tool name, a category and a scope. An operation with no row stops generation.
- The Worker offers only operations on its own allowlist (`OPERATIONS` in `src/capytools.mjs`) plus nine newer ones it defines itself, of which the five writes stay off unless named in `CAPY_OPTIONAL_WRITES`. A new operation in the description is therefore never offered by being published.
- `contracts/field-policy.csv` fixes single fields whatever the description says. Today: listing and creating threads always require `projectId`, although the description has made it optional, the `captainId` field on thread creation is removed until it is reviewed, and so is the `dock` field (where work runs) on thread creation and on creating or changing an automation.

What in this repository is original work, under the project licence:

- `tools/contract/generate.mjs`, the generator.
- `contracts/policy.csv` and `contracts/field-policy.csv`. The identifiers and field names in them are the names Capy's API uses; they are needed to refer to them. The files contain no description or schema text.
- `tools/contract-audit`, which compares a generated contract with a newer description.

## capy-activity-summary.schema.json

- SHA-256: 19571fb52bfa9023d7bd8cb29df153ed4afc193af6009836bd30c4a53c8397b8
- Size: 4587 bytes
- Origin: written for this project. It is the payload schema of the `capy.issue.activity` event.
- Used by: `src/issues.mjs`.
- Rights: covered by the project licence.
