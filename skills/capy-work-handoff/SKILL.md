---
name: capy-work-handoff
description: Turn a plan from the conversation into one clear brief and hand it to a Capy captain. Use when the user asks to send work, a plan or a brief to a captain. Drafts first, sends once after approval, and returns a receipt.
---

# Work handoff

Write one brief the receiver can act on without the conversation, send it once, and report what was sent.

## Ground rules

- Use only the tools this connector lists in the current session. Read each tool's input schema before calling it. If a tool named here is missing, say so and work with what is listed.
- Take project, captain, thread and issue ids from tool results in this session. Never guess or reuse an id from memory.
- Stay inside the project the user named. Do not read other projects to fill gaps.
- Mark each statement as **seen** (name the tool result it came from) or **inferred**.
- This skill adds no permission. The connector and the user's approval decide what can be done.

## Steps

1. **Verify the destination.** Match the project and Captain using the listed tools. Ask if either is ambiguous.
   - To reply, use the Captain’s `id` as `threadId` in `capy_message_send`. For a new crew thread, pass that ID as `captainId` to `capy_thread_create` in the same project.
   - If the user named a machine for new work, resolve a dock or pool with `capy_docks_list`, or use the paired device ID and workspace the user supplied. If the target is unavailable or unsupported, stop and report it. Never silently substitute another machine.
2. **Draft the brief**, as short as it can be while complete:
   - **Goal**: the outcome wanted, in one or two sentences.
   - **Not in scope**: what to leave alone.
   - **Constraints**: limits on access, spending, publishing, deadlines or anything that needs approval.
   - **Deliverables**: what should come back, and where.
   - **Acceptance checks**: how both sides will know it is done; each one testable.
   - **Open questions**: anything the receiver should ask before starting.
3. **Ask before an ambiguous write.** If the goal, the destination or an acceptance check is unclear, ask the user one question. Do not fill the gap with a guess.
4. **Show the draft and wait.** Send only after the user approves the text and destination, including any selected machine and workspace.
5. **Send once.** Use the chosen message, thread or issue tool. Creating a thread sends the brief as its first message. If the call fails or its outcome is unclear, do not resend. Check whether it arrived and report.
6. **Return a receipt.** The project, the captain, the id and link the tool returned, the time, and the text as sent. If the tool returned no id, say that the send is unconfirmed.

## Keep out

No credentials, keys or private data in a brief unless the user put them there on purpose and confirmed it. Do not start, interrupt or cancel other work as a side effect.
