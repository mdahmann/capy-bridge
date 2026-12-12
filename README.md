# Bridge / Capy

**001 · Coyote Bridge** · [Bridge / Devin](https://github.com/withcoyote/devin-mcp-bridge)

Read Capy conversations, reply to a Captain and hand off work from ChatGPT or another compatible assistant. You host the MCP connector on Cloudflare.

![ChatGPT and opt-in Claude connect through a self-hosted MCP bridge to Capy projects, issues and captain threads. Other clients are unverified; Dot notifications are experimental.](docs/images/overview.svg)

## Work with a Captain

| Goal | Try asking |
| --- | --- |
| Catch up | “Read the Mobile Captain’s conversation. Who’s waiting on me, and what do they need?” |
| Reply in the same thread | “Draft a reply with the agreed release date. Let me review it before sending.” |
| Start a crew thread | “Prepare a test run for the Mobile Captain’s crew. List available docks and show me the brief before starting.” |

A new crew thread reports back to its Captain. Capy chooses where it runs by default. [Enable machine selection](INSTALL.md#choosing-where-work-runs) to specify a dock, pool or known paired device.

You can also [review issues and thread notes, get a second opinion or check progress](docs/guide-run-captains-from-chatgpt.md). A personal Dot can use its own Capy account. Experimental event notifications are off by default.

## Evaluate and improve your agents

> Evaluate my captain’s last 20 tasks. Which outcomes were actually verified, what keeps going wrong, and what small changes should we test? Read-only.

The [agent evaluation workflow](docs/agent-evals.md) compares outcomes against evidence and includes an optional offline tool for summarizing matched tests.

## Quickstart

Node.js 22.13+, a Cloudflare account, a Capy API key and a compatible remote MCP client.

```sh
npm ci --ignore-scripts
npm run contract -- --fetch
npm test
npm run build
```

Follow [INSTALL.md](INSTALL.md) for Worker, D1, Access approval and client configuration. Stop if the API description differs from the [pinned version](contracts/PROVENANCE.md).

## For agents

Start with [AGENTS.md](AGENTS.md). [Optional skills](skills/README.md) guide reviews, handoffs, progress checks and evaluations. They grant no additional permissions.

## Permissions

Approved clients can read **and write** in every project accessible to the installed Capy key, including starting or interrupting work. Use a restricted key and approve consequential writes. Ordinary chats do not wake automatically.

## Compatibility

ChatGPT is enabled by default. Claude is opt-in. Both clients have been used with earlier private builds. The v0.1.0 public package test covered Claude sign-in without a Capy key. Other clients are untested.

[Capy 0.12 compatibility](docs/COMPATIBILITY.md) · [Verification](docs/VERIFICATION.md) · [Security](SECURITY.md) · [Privacy](PRIVACY-NOTICE-TEMPLATE.md) · [Acceptable use](ACCEPTABLE-USE.md) · [Contributing](CONTRIBUTING.md) · [Recovery](docs/RECOVERY.md)

[MIT license for original code](LICENSE) · [Dependency notices](THIRD-PARTY-NOTICES.md) · [API provenance](contracts/PROVENANCE.md)

This independent community project has no affiliation with or endorsement from Capy, OpenAI, Anthropic or Cloudflare.

Made by Miles Dahmann · [Coyote Labs](https://withcoyote.com)
