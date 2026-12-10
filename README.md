# Capy Bridge

Work with your Capy captains from ChatGPT, without the tab switching.

**Independent community project, not affiliated with or endorsed by Capy.**

![Plan with your dot in ChatGPT, build in Capy, review with Claude](docs/images/overview.png)

<sub>Illustration: the app interfaces are recreated for this image, and the issues, pull requests and numbers in it are made up.</sub>

I built this because I was planning work in ChatGPT and constantly switching over to Capy to send briefs, check on my agents, and find out what had shipped. I wanted to do that from the same conversation.

If you already run Capy captains and do your planning in ChatGPT, this self-hosted MCP connector brings them into that conversation. Sometimes I ask ChatGPT to research a question or give a second opinion on a thread before deciding whether to start a Capy run; that reasoning runs on my ChatGPT plan, and starting Capy work is optional and costs whatever that work costs.

## Regular threads and Dots

I work with Capy from ChatGPT in two ways.

**A regular thread** is for work I ask for in the moment: read a captain's thread, give me a second opinion, send a brief, tell me what shipped.

**A Dot** is a ChatGPT conversation with its own Capy account. In my setup:

- I assign it a Capy issue or tag it, and it wakes up, re-reads the issue and answers there.
- It hands work to my captains and checks back in on it.
- It is a second set of eyes on my projects and on how my captains are working.

That is how I run my own setup, on earlier private builds of this code. In this package the wake-up half ships switched off: see [Setup and current status](#setup-and-current-status) for what has and has not been checked.

## Start here

Try asking:

> Review my captain's recent work and tell me how to improve its workflow.

Other everyday asks:

> Read this captain thread and give me a second opinion before I start any new Capy work.

> Send this plan to my captain. Show me the draft first.

> Has the work I handed off this morning been picked up, and is anything waiting on me?

> What needs my attention across my Capy projects?

For a short walkthrough of a session and the shape of the output to expect, see [docs/guide-run-captains-from-chatgpt.md](docs/guide-run-captains-from-chatgpt.md).

## What it does

- Reads your projects, issues, threads and captain updates when you ask.
- Lets you think through a thread or plan in ChatGPT first, with any write or new Capy work left optional.
- Sends a brief to a captain, and creates or updates issues. Ask to see the draft first.
- Checks replies and progress when you ask.

## Optional skills

[skills/](skills/README.md) holds four short instruction files an assistant can follow with this connector: reviewing a captain's workflow, handing off work, checking progress, and reviewing release evidence. They are plain text and add no access. Load them if your client supports skills, or paste one into the conversation; nothing is installed for you, and no client's skill loading has been tested.

## Setup and current status

You run it yourself: a Cloudflare Worker with a D1 database, your own Capy API key, and ChatGPT with custom MCP connectors. You need Node.js 22.13 or newer.

Follow [INSTALL.md](INSTALL.md) from top to bottom.

**Pre-release.** What has been checked for this packaged release:

- The build and the test suite pass locally from a clean copy.
- On a live Cloudflare account, v0.1.0 was deployed to a test Worker on 10 December 2026: database, secrets and deploy ran as written, and Claude was connected to it. The owner signed in through Cloudflare Access, approved the pairing code, tokens were issued, and Claude called the bridge's status tool and got a healthy answer. A Capy read or write through this package is not yet verified: the test Worker had no Capy key. ChatGPT has not been connected to this package.
- Capy reads and writes are in daily use from ChatGPT against my own deployment, which runs an earlier private build of this code. Claude was connected to that deployment on 10 December 2026 and works there.
- Dots and wake-ups: the notification and wake features ship off by default and have not been run on a fresh install of this package. They run on my own deployments of earlier private builds, with ChatGPT only, and that is not evidence that a new install works end to end. A regular thread reads or writes only when you ask and never wakes on its own. Setting up a Dot needs its own Capy account and event subscriptions: see Notifications in [INSTALL.md](INSTALL.md).
- Clients: ChatGPT is admitted as shipped. Claude (`claude.ai`) can be switched on with one line in the configuration; Claude sign-in is verified on v0.1.0, as above. Claude gets the tools only, with no wake-ups. Any other MCP client has to be listed by you and is untested: see [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

## Permissions

Approving a connection lets the assistant **read and change** your Capy data with the API key you installed, in **every project that key can reach**. It can send messages, create and edit issues, and start or interrupt work. It is not read-only, whatever the sign-in screen calls it, and by default it is not limited to one project. Use a key whose reach you are comfortable handing over.

Only you can approve a connection, signed in through Cloudflare Access. The sign-in page includes a short notice, with a link to your own privacy notice once you set one; [PRIVACY-NOTICE-TEMPLATE.md](PRIVACY-NOTICE-TEMPLATE.md) lists what is stored and logged.

More: [SECURITY.md](SECURITY.md) · [ACCEPTABLE-USE.md](ACCEPTABLE-USE.md) · [CONTRIBUTING.md](CONTRIBUTING.md) · [docs/RECOVERY.md](docs/RECOVERY.md) · [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md)

## Licence

MIT for this project's original code: [LICENSE](LICENSE). Bundled packages keep their own licences: [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md). Capy's API description is not in this repository and is not covered by the MIT licence: [contracts/PROVENANCE.md](contracts/PROVENANCE.md).

Independent community project. Not affiliated with, endorsed by, or supported by Capy, OpenAI, or Cloudflare. Product names are used only to say what this works with.

Made by Miles Dahmann · [Coyote Labs](https://withcoyote.com)
