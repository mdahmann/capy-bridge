---
name: capy-captain-review
description: Review how one Capy captain has been working and suggest small workflow improvements. Use when the user asks to review a captain's recent work, find what slows it down, or improve how it delegates, reports or hands back. Read-only unless the user approves a specific write.
---

# Captain review

Review one captain's recent work from the records, then propose a few small changes the user can try.

## Ground rules

- Use only the tools this connector lists in the current session. Read each tool's input schema before calling it. If a tool named here is missing, say so and work with what is listed.
- Take project, captain, thread and issue ids from tool results in this session. Never guess or reuse an id from memory.
- Stay inside the project the user named. Do not read other projects to fill gaps.
- Mark each statement as **seen** (name the tool result it came from) or **inferred**.
- This skill adds no permission. The connector and the user's approval decide what can be done.

## Steps

1. **Scope.** Confirm the project and the captain with the user if either is unclear. Have the connector list the available projects and captains and let the user pick; do not assume. Agree a window (default: the last seven days) and a ceiling on how much to read (default: twenty items).
2. **Read a sample.** Use the captain, crew, digest, thread, message and issue read tools that are listed. Read each item once. Do not poll or re-read to see whether something changed.
3. **Look for these, and note the evidence for each:**
   - work sitting idle, or blocked with no named owner or next step;
   - work split across more threads than the task needed;
   - the same work done twice, or reopened after being called done;
   - briefs or issues with no acceptance check, or one that cannot be tested;
   - repeated retries or status checks that changed nothing;
   - results reported as done without a link, test result or other receipt.
4. **Say what you could not see.** A sample is not the whole record. Name what was left out.
5. **Propose one to three experiments.** For each: the change, who would own it, one measurable signal, and how and when to check it. Prefer the smallest change that would show a difference.
6. **Draft, do not send.** If a suggestion needs a message to the captain or an issue edit, write the draft and show it. Send or edit only after the user approves that exact text.

## Keep out

Do not quote private conversation text beyond the line needed as evidence. Do not include names, email addresses or other personal details of people in the summary; refer to roles. Do not judge people; describe the workflow.

## Output

A short report: scope and sample size; findings, each tagged seen or inferred with its source; what was not examined; the one to three experiments; any drafts awaiting approval.
