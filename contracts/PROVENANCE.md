# Where the contracts come from

## contract.json: not in this repository

The Worker builds its Capy tools from `contracts/contract.json`. That file is derived from Capy's published API description, which is Capy's material, so it is **not shipped here**: not the description, not the derived file, not a built Worker. You generate it on your own machine from a copy of the description that you obtain yourself.

- The description fetched from [Capy's API reference](https://docs.capy.ai/openapi.json) on 2026-12-12 (UTC) contains 122 operations in 351692 bytes. Its SHA-256 is `4d118cf932eb8da55b10c64e81b6811e3a304c7b8fc5d3cb41a0126b41a2ee94`.
- The generator must produce a 197835-byte contract with SHA-256 `8ff72e6cb26d67f6f34457452e751827c6e0b98d8d9ea5670cc98452e2ca96b8`.
- `tools/contract/generate.mjs` accepts only that description and writes only that contract. Anything else stops with an explanation and writes nothing; tests and builds refuse to run without the pinned contract in place.
- **Capy updates its description from time to time.** When it does, a copy fetched that day no longer matches the pin and is refused. That is deliberate: a changed description is reviewed, and its effect on every tool compared, before a new release pins it. It is never accepted automatically. Until then, `--fetch` stops and there is no supported way to install from public sources; only someone who already holds a copy of the pinned description can build. This project does not distribute one.
- Whether you may obtain and use Capy's API description is between you and Capy's terms. This project grants no rights in it.

## What changed since 2026-12-11

We reconstructed the prior generated contract for comparison and verified its full 196004 bytes against the previous SHA-256 pin, `a5ab7d14d96b0a1beb4e5853228e792663353a6c43138a3986736a3a016b34da`. We used the previous policy, date and source fingerprint, removed the two issue sort parameters and restored the prior issue cursor pattern. The original upstream file was unavailable, so this comparison cannot establish whether response schemas changed.

Under the previous policy, only `issues.list` changed. It accepts optional `order` and `direction` parameters and more cursor formats. All 122 operation IDs and routes, the other request schemas and all 26 error tags matched. The additional changes below come from the bridge's own policy.

## This project's own policy, applied on top

The description decides nothing about what is offered. Three original files do:

- `contracts/policy.csv` gives every operation a tool name, a category and a scope. An operation with no row stops generation.
- The Worker offers only operations on its own allowlist and the tools it defines explicitly in `src/capytools.mjs`. Publishing an endpoint does not enable it.
- `contracts/field-policy.csv` keeps `projectId` mandatory when listing or creating threads and removes `dock` from automation creation. The generated contract now retains `captainId` and `dock` on thread creation, and `dock` on automation updates.

The Worker checks access to the selected Captain. Choosing a `dock` or a paired `device` requires an unrestricted project scope and `CAPY_EXECUTION_TARGETS_ENABLED=true`. Changing an automation's Dock also requires `capy_automation_update` in `CAPY_OPTIONAL_WRITES`. See [Compatibility](../docs/COMPATIBILITY.md) for client-visible behavior.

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
