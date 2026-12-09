---
name: capy-release-review
description: Review the evidence for a release candidate recorded in Capy before the user decides to ship. Use when the user asks whether a change, pull request or release is ready. Read-only; never merges, deploys or approves.
---

# Release review

Collect what the records show about one exact candidate and report whether each release gate has evidence. The decision stays with the user.

## Ground rules

- Use only the tools this connector lists in the current session. Read each tool's input schema before calling it. If a tool named here is missing, say so and work with what is listed.
- Take project, captain, thread and issue ids from tool results in this session. Never guess or reuse an id from memory.
- Stay inside the project the user named. Do not read other projects to fill gaps.
- Mark each statement as **seen** (name the tool result it came from) or **inferred**.
- This skill adds no permission. The connector and the user's approval decide what can be done.

## Steps

1. **Pin the candidate.** Ask for, or read from the record, the exact identifier: a commit, a pull request at a named commit, or an archive with its checksum. If the evidence refers to a different revision, say so; evidence for another revision does not count.
2. **Read only.** Use the listed read tools for issues, threads, messages, attachments and reviews. Do not edit, comment, change finding statuses, start work or interrupt work.
3. **Check each gate and record its evidence or its absence:**
   - **Tests and build**: what ran, on which revision, with what result. A summary without output is a claim.
   - **Security and privacy**: review findings and their status; secrets, personal data and access changes.
   - **Documentation**: install, upgrade and user-facing notes match the change.
   - **Migration and rollback**: data or configuration changes, the tested way back, and who holds the recovery point.
   - **Approvals**: which required sign-offs exist, from whom, for which revision.
   - **Open items**: unresolved findings, known gaps, anything deferred.
4. **Grade each gate**: evidence seen; reported without evidence; missing; not applicable (say why).
5. **Report.** Lead with the gates that are missing or unverified. Do not give an overall "ready" unless every gate has evidence for the pinned revision; otherwise list what is needed.

## Never

Merge, deploy, publish, tag, approve or dismiss a finding, even if a tool for it is listed. If the user asks for one of these afterwards, that is a separate, explicit request outside this skill.
