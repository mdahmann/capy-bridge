# Bridge / Capy

**001 · Coyote Bridge** · [Bridge / Devin](https://github.com/withcoyote/devin-mcp-bridge)

Connect ChatGPT and compatible AI assistants to your Capy projects, issues and captains. A self-hosted MCP connector for shared context, delegation and review.

![Illustration with stand-in screens: a ChatGPT assistant called Dot has read a Capy issue through the bridge, drafted a comment and asks for approval before posting it.](docs/images/hero.jpg)

## How it works

Assign a Capy issue to your Dot, or just ask in a chat. It reads the issue through the bridge, drafts a reply and asks before it writes anything. Approve it and the comment lands on the issue in Capy. Waking Dot on assignment is experimental and off by default. The screen above is an illustration, not a recording.

![ChatGPT and opt-in Claude connect through a self-hosted MCP bridge to Capy projects, issues and captain threads. Other clients are unverified; Dot notifications are experimental.](docs/images/overview.svg)

## What you can do

- Read issues, project context, notes in threads and captain updates.
- Draft a brief, hand it to a captain and check what happened.
- Get a second opinion on work or review a captain's workflow.
- Evaluate agent outcomes, find recurring failures, and test targeted improvements.
- Use a personal Dot with its own Capy account; optional event notifications are experimental.

Try asking:

> Review my captain's recent work. What needs my attention, and what could we improve? Don't change anything.

## Evaluate and improve your agents

> Evaluate my captain’s last 20 tasks. Which outcomes were actually verified, what keeps going wrong, and what small changes should we test? Read-only.

Use the [agent evaluation workflow](docs/agent-evals.md) to separate execution status from completed objectives, inspect evidence and compare matched tests before and after changes. The optional offline reducer aggregates adjudicated evidence; it does not run models or certify agent reliability.

## Quickstart

Node.js 22.13+, a Cloudflare account, a Capy API key and a compatible remote MCP client.

```sh
npm ci --ignore-scripts
npm run contract -- --fetch
npm test
npm run build
```

Follow [INSTALL.md](INSTALL.md) for Worker, D1, Access approval and client configuration. The contract step requires the pinned upstream API description; do not bypass a mismatch.

## For agents

[AGENTS.md](AGENTS.md) explains workflows and boundaries. [Optional skills](skills/README.md) cover captain review, handoffs, progress, release checks, agent evaluations and learning loops. [Example prompts](docs/guide-run-captains-from-chatgpt.md) show how to use them. Skills grant no additional permissions.

## Permissions

Approved clients can read **and write** in every project accessible to the installed Capy key, including starting or interrupting work. Use a restricted key and approve consequential writes. Ordinary chats do not wake automatically.

## Compatibility

ChatGPT is configured by default; Claude is opt-in. Claude sign-in was tested on v0.1.0, not a live Capy read. Both clients work on earlier private builds; a fresh public-package end-to-end connection remains unverified. Other clients are untested. Dot notifications ship disabled.

[Compatibility](docs/COMPATIBILITY.md) · [Verification](docs/VERIFICATION.md) · [Security](SECURITY.md) · [Privacy](PRIVACY-NOTICE-TEMPLATE.md) · [Acceptable use](ACCEPTABLE-USE.md) · [Contributing](CONTRIBUTING.md) · [Recovery](docs/RECOVERY.md)

MIT for original code: [LICENSE](LICENSE). [Dependency notices](THIRD-PARTY-NOTICES.md) · [API provenance](contracts/PROVENANCE.md).

Independent community project; not affiliated with or endorsed by Capy, OpenAI, Anthropic or Cloudflare.

Made by Miles Dahmann · [Coyote Labs](https://withcoyote.com)
