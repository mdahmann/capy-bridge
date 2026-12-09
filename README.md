# Capy Bridge

A self-hosted MCP connector for Capy.

**Independent community project, not affiliated with or endorsed by Capy.**

I built this because I was planning work in ChatGPT and constantly switching over to Capy to send briefs, check on my agents, and find out what had shipped. I wanted to do that from the same conversation.

## What it does

- Reads your projects, issues, threads and captain updates.
- Sends a brief to a captain, and creates or updates issues.
- Reads replies and checks on progress when you ask.

Try asking:

> What needs my attention across my Capy projects?

> Send this plan to my captain.

> Has the work I handed off this morning been picked up, and is anything waiting on me?

> Review my captain's recent work and tell me how to improve its workflow.

## Optional skills

[skills/](skills/README.md) holds four short instruction files an assistant can follow with this connector: reviewing a captain's workflow, handing off work, checking progress, and reviewing release evidence. They are text only and add no access. Load them if your client supports skills, or paste one into the conversation; nothing is installed for you, and no client's skill loading has been tested.

## Setup

You run it yourself: a Cloudflare Worker with a D1 database, your own Capy API key, and ChatGPT with custom MCP connectors. You need Node.js 22.13 or newer.

Follow [INSTALL.md](INSTALL.md) from top to bottom.

**Pre-release.** The build and tests are verified locally. The database, secrets and deploy steps were run once on a real Cloudflare account. Protecting the approval page with Cloudflare Access, approving a connection and the first tool call have not been verified on a live account yet, and those steps are marked as such. Other MCP clients are untested.

## Permissions

Approving a connection lets the assistant **read and change** your Capy data with the API key you installed, in **every project that key can reach**. It can send messages, create and edit issues, and start or interrupt work. It is not read-only, whatever the sign-in screen calls it, and by default it is not limited to one project. Use a key whose reach you are comfortable handing over.

Only you can approve a connection, signed in through Cloudflare Access. The sign-in page includes a short notice, with a link to your own privacy notice once you set one; [PRIVACY-NOTICE-TEMPLATE.md](PRIVACY-NOTICE-TEMPLATE.md) lists what is stored and logged.

The assistant checks progress when you ask. Automatic wake-ups of ordinary chats are not verified, and notifications are off by default.

More: [SECURITY.md](SECURITY.md) · [ACCEPTABLE-USE.md](ACCEPTABLE-USE.md) · [CONTRIBUTING.md](CONTRIBUTING.md) · [docs/RECOVERY.md](docs/RECOVERY.md) · [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md)

## Licence

MIT for this project's original code: [LICENSE](LICENSE). Bundled packages keep their own licences: [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md). Capy's API description is not in this repository and is not covered by the MIT licence: [contracts/PROVENANCE.md](contracts/PROVENANCE.md).

Independent community project. Not affiliated with, endorsed by, or supported by Capy, OpenAI, or Cloudflare. Product names are used only to say what this works with.
