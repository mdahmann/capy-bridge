# Where the contracts come from

## contract.json: not in this repository

The Worker builds its Capy tools from `contracts/contract.json`. That file is derived from Capy's published API description, which is Capy's material, so it is **not shipped here**: not the description, not the derived file, not a built Worker. You generate it on your own machine from a copy of the description that you obtain yourself.

- Description this release was qualified against: `https://docs.capy.ai/openapi.json` as published on 2026-12-09, SHA-256 `999fe1e19bd5072d17975fe2f36b5a06aa3f76ec6c7543212e582c4b4aef25ff`, 346538 bytes, 121 operations.
- Contract the generator must produce from it: SHA-256 `ce4d13db3b05047ca03a7269c77d0e6448a06f5ca77cf4ed7512c1d707c428f9`, 195664 bytes.
- `tools/contract/generate.mjs` accepts only that description and writes only that contract. Anything else stops with an explanation and writes nothing; tests and builds refuse to run without the pinned contract in place.
- **Capy updates its description from time to time.** When it does, a copy fetched that day no longer matches the pin and is refused. That is deliberate: a changed description is reviewed, and its effect on every tool compared, before a new release pins it. It is never accepted automatically. Until then, build with a copy of the pinned description.
- Whether you may obtain and use Capy's API description is between you and Capy's terms. This project grants no rights in it.

## This project's own policy, applied on top

The description decides nothing about what is offered. Three original files do:

- `contracts/policy.csv` gives every operation a tool name, a category and a scope. An operation with no row stops generation.
- The Worker offers only operations on its own allowlist (`OPERATIONS` in `src/capytools.mjs`) plus nine newer ones it defines itself, of which the five writes stay off unless named in `CAPY_OPTIONAL_WRITES`. A new operation in the description is therefore never offered by being published.
- `contracts/field-policy.csv` fixes single fields whatever the description says. Today: listing and creating threads always require `projectId`, although the description has made it optional, and the new `captainId` field on thread creation is removed until it is reviewed.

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
