# Guide: running Capy captains from ChatGPT

**Independent community project, not affiliated with or endorsed by Capy.**

This guide is for people who already run Capy captains and do their thinking and planning in ChatGPT. It assumes you have deployed your own connector with [INSTALL.md](../INSTALL.md) and approved a connection in ChatGPT.

Everything here happens when you ask: the assistant reads or writes on request. Nothing runs in the background or wakes an ordinary chat.

The examples are illustrations written by hand, and the image is a diagram, not a screenshot. They are not recordings of a live session; see Limits below for what has been verified.

## 1. Review a captain's recent work

Start with the workflow review prompt:

> Review my captain's recent work and tell me how to improve its workflow.

For a tighter, repeatable structure, paste the body of [skills/capy-captain-review/SKILL.md](../skills/capy-captain-review/SKILL.md) into the conversation before asking.

What should happen:

1. The assistant asks the connector for your projects and captains and confirms which captain and time window (for example, the last seven days) to inspect.
2. It reads a bounded sample of recent threads, issues and messages for that captain.
3. It reports what it saw in the records, separates what it saw from what it inferred, names what it did not read, and proposes one to three small changes to try.

### Expected output (illustrative shape, not a live transcript)

Every name and number below is made up to show the format:

```text
Scope: Captain A in the Example project, last 7 days (sampled 14 threads, 9 issues).

Findings:
- [seen] Three handed-off tasks sat idle for over a day with no named next owner.
- [seen] Two completed items were reported done without a link or test result, then reopened.
- [inferred] Briefs without an explicit acceptance check are driving the extra back-and-forth.

Not examined:
- Threads older than 7 days, and anything outside the 14 sampled threads.

Experiments to try (1 to 3):
1. Add a one-line acceptance check to every brief. Owner: you. Signal: fewer reopened issues over the next 10 handoffs.
2. Require a link or command output before closing an issue. Owner: Captain A's instructions. Signal: no "done without a link" closures this week.

Drafts awaiting your approval:
- None sent. Say if you want a draft message to Captain A about experiment 2.
```

Treat a review as a sample of recent records, not a full audit. If the assistant drafts a message to your captain or an issue edit, read the exact text before approving it.

## 2. Ask for research or a second opinion first

Sometimes I want ChatGPT to read a captain's recent thread or issue and give me a second set of eyes before I decide whether to start a Capy run:

> Read the recent messages on this issue, check whether anything is missing, and give me a second opinion. Do not post or change anything in Capy yet.

That thinking happens in ChatGPT on your ChatGPT plan. Writing back to Capy or starting new Capy work is optional, and costs whatever that Capy work costs.

## 3. Hand off a plan without switching tabs (optional write)

![Shape the plan, see the draft brief, say okay, it is sent once, the captain works it in Capy](images/handoff.svg)

If you decide to hand a plan over after shaping it in ChatGPT, ask for the draft first:

> Send this plan to my captain as a brief. Show me the draft first and wait for my okay before sending.

For a repeatable handoff (one brief, sent once, with a receipt), use [skills/capy-work-handoff/SKILL.md](../skills/capy-work-handoff/SKILL.md).

## 4. Check what is waiting on you

When you come back later in the same conversation:

> Has the work I handed off this morning been picked up, and is anything waiting on me?

For a compact status check across handed-off items, use [skills/capy-progress-review/SKILL.md](../skills/capy-progress-review/SKILL.md).

## 5. Review from Claude (optional)

If you have switched Claude on in your configuration, it signs in to the same bridge and gets the same Capy tools, apart from the two that add or remove a thread watch. Claude is a tools-only client: it reads and writes when you ask, with no wake-ups.

> Review my Capy issues. What actually needs me this week?

Claude's sign-in has been checked on a test deployment of v0.1.0; a Capy read through it has not. See Limits.

## 6. Evaluate outcomes and learn from failures

> Evaluate up to 20 recent tasks in my named captain’s project. Which objectives are verified, blocked or unverified? Show evidence and propose at most three experiments. Read-only.

Use [capy-agent-evals](../skills/capy-agent-evals/SKILL.md) for bounded sampling and an explicit rubric, and [capy-learning-loop](../skills/capy-learning-loop/SKILL.md) for reviewed, reversible improvements. A task marked done is not necessarily successful. A historical review is not a causal model comparison. See the [evaluation guide](agent-evals.md) for the optional offline reducer, paired comparison, judge calibration and synthetic demo. New work and writes still require explicit approval.

## Limits

- **Only when you ask.** This guide covers a regular ChatGPT thread with the connector, which reads or writes only when you ask; do not expect it to wake on its own. A personal Dot with its own Capy account and event subscriptions is a separate setup. Its notification and wake features ship off by default and have not been run on a fresh install of this package.
- **Verification status.** See [Verification](VERIFICATION.md) for tested revisions, private-deployment evidence and limits. These workflows have not been run end to end on a fresh public-package install.
- **Write scope.** Approving a connection grants ordinary Capy writes as well as reads, across every project your installed API key can reach. Ask to see the draft before any write. See [Permissions](../README.md#permissions).
- **Clients.** Capy reads and writes are in daily use from ChatGPT against the author's own deployment, an earlier private build of this code, and Claude works there too. With this package, only the Claude sign-in above is verified. Claude can be switched on in the configuration as a tools-only client. Other MCP clients and client skill loaders are untested.
