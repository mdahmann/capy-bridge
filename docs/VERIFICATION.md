# Verification

## Capy 0.12 compatibility update — December 12, 2026 (UTC)

The source update was checked on Node.js 24.24.0, starting from `efb6a72ce44ad4b50f30418a6d999bf0dcd45f4a`. Runtime changes are recorded in `e5cd2a49d3b912007794391a56c550f10de0bf39`.

| Check | Result |
| --- | --- |
| Baseline `npm test` with the exact previous contract | 751 passed, zero failures. |
| Updated `npm test` | 757 passed, zero failures. Covers conversation reads and replies, Captain/project matching, target validation, project and ownership boundaries, held messages, sorting, and the existing regression suite. |
| `npm run build` | Passed. Worker SHA-256: `992dcaf31d18a2e7c18a9bfe4e21f46298fa774a6925edb274318f9fdbe65de2`. |
| Contract generation and verification | Passed with the reviewed local description and explicit `--fetch`. Both source and generated-file pins remain enforced. |
| Contract audit tests | 18 passed, zero failures. |
| Existing tool catalog comparison | No tool, existing input field, required-field rule or permission annotation removed. Added dock discovery, Captain crew creation and issue sorting. The issue cursor accepts the new formats. Execution target fields appear only with the operator setting and an unrestricted connection. |

The tests use synthetic Capy responses and local D1 stand-ins. They verify bridge behavior, not live device placement, permission grants or a production rollout. No fresh installation or live Capy write was performed for this update. The upstream comparison and its response-schema limit are recorded in [API provenance](../contracts/PROVENANCE.md).

## Dock discovery opt-in follow-up

The default catalogs now contain 70 tools (75 with all optional writes). An unrestricted connection gets dock discovery only with the exact execution-target setting `true`. Project-limited connections still cannot enumerate docks or choose execution targets. The default, opt-in and limited cases were checked with synthetic Capy responses; no requests were sent to the live Capy service. On Node.js 22.20.0: 757 tests, 18 contract-audit tests and the build passed. Worker SHA-256: `98aaad7e4832d3ae5996033266d0e52042f7b650e09ed3251c9c612ce2ad0a46`.

## Earlier evidence

Historical v0.1.0 package tests and earlier private deployments are separate evidence sources.

| Capability | Evidence |
| --- | --- |
| Local build and regression tests | Passed on clean source copies. |
| Cloudflare setup | A v0.1.0 test Worker with D1, secrets and Access was deployed; health and approval routes checked. |
| Claude | On the v0.1.0 test Worker, sign-in, owner approval, token issuance and a status call succeeded. No Capy key was installed. |
| ChatGPT | Daily use of earlier private builds; not connected to the fresh public package in the recorded test. |
| Live Capy reads and writes | Used with earlier private deployments; not verified on a fresh public-package install. |
| Dot wake-ups | Used with earlier private builds and ChatGPT only; optional notifications are off by default and not verified on a fresh install. |
| Other clients and skill loading | No real additional client or client skill loader tested. |

The Cloudflare and Claude package test was performed on December 10, 2026, with v0.1.0's single-step approval flow, not the later two-step approval page. The test infrastructure was removed. Do not treat that test as verification of a later build or full production installation.

See [compatibility](COMPATIBILITY.md), [installation](../INSTALL.md) and [releases](https://github.com/withcoyote/capy-mcp-bridge/releases). Report exact revisions, environments and scope for future checks without disclosing private data.
