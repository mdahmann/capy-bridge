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

## 2. Read or reply to a Captain’s conversation

> Read the Mobile Captain’s conversation and the linked issue. What’s blocking the release? Give me a second opinion and draft a reply. Don’t send anything.

The assistant finds the Captain in `capy_captains_list` and uses its `id` as the `threadId` for `capy_messages_list`. It can check `needsYou` and `ask` on the Captain when present. For a crew conversation, find its thread ID in `capy_captain_crew`. For other project conversations, use `capy_threads_list`.

Message history starts with the oldest page. For recent context, follow `cursor` as `after` until it is null. If the cursor repeats or you reach the agreed reading limit, say where you stopped. A partial transcript can miss a later decision.

After you approve a reply, `capy_message_send` posts it to the same thread. The bridge queues it by default so current work can finish. Drafting happens in ChatGPT. Sending a message can start billable Capy work.

## 3. Hand off a plan without switching tabs (optional write)

![Shape the plan, see the draft brief, say okay, it is sent once, the captain works it in Capy](images/handoff.svg)

To give the Captain a new piece of work with its own history, ask for a crew thread.

> Prepare a new crew thread under the Mobile Captain to test the release. Check whether the Build dock is available. Show me the project, Captain, dock and brief, then wait for my approval.

With [machine selection enabled](../INSTALL.md#choosing-where-work-runs), the assistant can use a dock or pool ID from `capy_docks_list`. For a paired device, supply its ID and workspace. If the target is missing or unavailable, the assistant should ask before switching machines.

Once approved, `capy_thread_create` sends the brief as the first message with the project’s `projectId` and the Captain’s `captainId`. Keep the returned thread ID to check progress. The [handoff skill](../skills/capy-work-handoff/SKILL.md) covers drafting, approval and checking an uncertain send.

## 4. Check what is waiting on you

When you come back later in the same conversation:

> Has the work I handed off this morning been picked up, and is anything waiting on me?

For a compact status check across handed-off items, use [skills/capy-progress-review/SKILL.md](../skills/capy-progress-review/SKILL.md).

## 5. Review from Claude (optional)

If you have switched Claude on in your configuration, it signs in to the same bridge and gets the same Capy tools, apart from the two that add or remove a thread watch. Claude is a tools-only client: it reads and writes when you ask, with no wake-ups.

> Review the five most recently updated issues in the Mobile project. Which ones need a decision from me?

The assistant can ask `capy_issues_list` for `order: "updated"` and `direction: "desc"` to see recent changes first.

Claude's sign-in has been checked on a test deployment of v0.1.0; a Capy read through it has not. See Limits.

## 6. Evaluate outcomes and learn from failures

> Evaluate up to 20 recent tasks in my named captain’s project. Which objectives are verified, blocked or unverified? Show evidence and propose at most three experiments. Read-only.

Use [capy-agent-evals](../skills/capy-agent-evals/SKILL.md) for bounded sampling and an explicit rubric, and [capy-learning-loop](../skills/capy-learning-loop/SKILL.md) for reviewed, reversible improvements. A task marked done is not necessarily successful. A historical review is not a causal model comparison. See the [evaluation guide](agent-evals.md) for the optional offline reducer, paired comparison, judge calibration and synthetic demo. New work and writes still require explicit approval.

## Limits

- **Ordinary chats** run when you ask. Personal Dot notifications are a separate, opt-in setup.
- **Write access** extends across the projects the installed key can reach. See [Permissions](../README.md#permissions).
- **Coverage** depends on the tools your connector offers. See [Compatibility](COMPATIBILITY.md) for supported actions and [Verification](VERIFICATION.md) for public-package tests and earlier private deployments.
