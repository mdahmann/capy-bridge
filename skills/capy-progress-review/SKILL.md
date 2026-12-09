---
name: capy-progress-review
description: Check where handed-off Capy work stands and what is waiting on the user. Use when the user asks for progress, status, what needs attention, or whether something has been picked up or finished. Reads on request only and reports evidence, not assumptions.
---

# Progress review

Reconcile what was asked for with what the records show now, and tell the user what needs a decision.

## Ground rules

- Use only the tools this connector lists in the current session. Read each tool's input schema before calling it. If a tool named here is missing, say so and work with what is listed.
- Take project, captain, thread and issue ids from tool results in this session. Never guess or reuse an id from memory.
- Stay inside the project the user named. Do not read other projects to fill gaps.
- Mark each statement as **seen** (name the tool result it came from) or **inferred**.
- This skill adds no permission. The connector and the user's approval decide what can be done.

## Steps

1. **Scope.** Confirm the project, and the captain, issues or threads to check. If the user said "everything", list the projects the connector can reach and ask which.
2. **Read the current state once.** Use the listed issue, thread, message, captain and digest read tools. One pass per item. This runs when the user asks; it does not wake anything, and it must not loop or wait for change.
3. **Reconcile.** For each piece of work, compare the request with the latest record:
   - **Done with a receipt**: name the receipt (a link, a test result, a reply that states the outcome).
   - **Reported done, no receipt**: say so. Do not upgrade it.
   - **In progress**: the last activity and its time.
   - **Not picked up**: nothing after the request.
   - **Blocked or waiting**: on whom, and for what.
4. **Decisions.** List what is waiting on the user, each as one question with the options the record shows.
5. **Limits.** Say what you did not read and when the reading was taken. State is only as fresh as this pass.

## Do not claim

Never say that tests pass, that something is merged, deployed or live, or that a person accepted it, unless a tool result in this session shows it. Quote the source. "The thread says it was deployed" is a report, not a confirmation.

## Output

A short list grouped as: needs your decision; blocked; in progress; done with receipts; not verified. Offer follow-up messages as drafts only.
