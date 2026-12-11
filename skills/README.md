# Optional skills

Six short instruction files for common ways of using this connector with Capy captains from ChatGPT (see also [docs/guide-run-captains-from-chatgpt.md](../docs/guide-run-captains-from-chatgpt.md)). They are plain text: no scripts, no settings, nothing installed by the Worker. They give an assistant a procedure to follow with the tools the connector already offers. They grant no access and change nothing about what the connector can do.

| Skill | Use it to |
|---|---|
| [capy-captain-review](capy-captain-review/SKILL.md) | review a captain's recent work and get one to three small workflow improvements |
| [capy-work-handoff](capy-work-handoff/SKILL.md) | turn a plan into one clear brief, send it once, and get a receipt |
| [capy-progress-review](capy-progress-review/SKILL.md) | see where handed-off work stands and what is waiting on you |
| [capy-release-review](capy-release-review/SKILL.md) | check the evidence for a release candidate before you decide |
| [capy-agent-evals](capy-agent-evals/SKILL.md) | evaluate task outcomes and evidence, calibrate judges and compare matched tests |
| [capy-learning-loop](capy-learning-loop/SKILL.md) | turn a failure into a scoped, tested, reversible improvement |

## Using one

Each folder holds a `SKILL.md` with a name, a description and instructions, in the common Agent Skills layout.

- **If your client supports skills**, add the folder the way that client documents. This project has not tested any client's skill loading and does not install skills for you.
- **Otherwise, paste it.** Open the `SKILL.md`, copy everything below the second `---` line, and paste it into the conversation (or your client's custom instructions) before your request. That works wherever the connector works.

Then ask in your own words, for example:

> Review my captain's recent work and tell me how to improve its workflow.

> Send this plan to my captain as a brief. Show me the draft first.

> Has the work I handed off this morning been picked up, and is anything waiting on me?

> Is this release candidate ready? Show me the evidence for each gate.

> Evaluate my captain’s last 20 tasks; separate done status from actual outcomes. Read-only.

> Turn these evaluation findings into a small regression test and proposed workflow improvement.

See the [evaluation guide](../docs/agent-evals.md) for the optional dependency-free offline reducer and synthetic demo.

## What to expect

- The skills read by default, so you can ask for research or a second opinion first. Any write or new Capy work is optional, drafted and shown first, and sent only after you confirm the exact text.
- The reasoning in this workflow runs on your ChatGPT plan; starting Capy work costs whatever that work costs.
- They run when you ask in a regular thread. Nothing here wakes a conversation, checks in the background, or sets up Dot wake-ups.
- An assistant follows instructions imperfectly. Read drafts before approving them, and treat a review as a sample of the record, not a full audit.
- The connector's permissions are unchanged: see [Permissions](../README.md#permissions).
