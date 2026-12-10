# Verification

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

See [compatibility](COMPATIBILITY.md), [installation](../INSTALL.md) and [releases](https://github.com/mdahmann/coyote-bridge-capy/releases). Report exact revisions, environments and scope for future checks without disclosing private data.
