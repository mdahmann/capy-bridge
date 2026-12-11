# Evaluate agents with Bridge / Capy

Bridge is the read layer. An assistant can review real work via existing project, captain, crew, issue, task and message tools. No new MCP tool, database, scheduled job or paid execution is required. The optional offline reducer is deterministic bookkeeping for adjudicated evidence, not an AI judge or trace collector. It does not contact Capy or execute anything in a trace.

## Start in a compatible connected chat

Paste the [agent eval skill](../skills/capy-agent-evals/SKILL.md) (or load it using a supported client) and ask:

> Evaluate up to 20 work episodes for my named captain in the last seven days (tasks or bounded thread episodes). Separate the objective from execution status. Show evidence, missing evidence, recurring failures and up to three small experiments. Do not write or launch work.

The [learning loop](../skills/capy-learning-loop/SKILL.md) turns findings into reviewed experiments. The [captain review](../skills/capy-captain-review/SKILL.md) remains a lightweight qualitative review; this workflow freezes a rubric and supports paired comparisons. Use the existing handoff skill for an approved message.

## Local synthetic demo

Node 22.13+, no dependencies:

```sh
node tools/agent-evals/demo.mjs
node tools/agent-evals/eval.mjs report tools/agent-evals/fixtures/baseline.json --summary
node --test tests/agent-evals.test.mjs
```

All fixture records are invented. The demo derives candidate and judge variants from one baseline, prints a report, paired comparison and calibration, and requires no account or network. None demonstrates production reliability or actual agent improvement.

For your own adjudicated input files (store them outside the checkout), use:

```sh
node tools/agent-evals/eval.mjs report RUN.json --summary
node tools/agent-evals/eval.mjs compare BASELINE.json CANDIDATE.json --summary
node tools/agent-evals/eval.mjs calibrate HUMAN_LABELS.json PREDICTIONS.json --summary
```

Omit --summary to include per-case details. The summary still contains identifiers such as disagreement IDs; keep it private. In a connected chat, a quick read-only review needs no CLI or local checkout.

## Adjudicated input v1

Use the baseline JSON as a template. Each file contains:

- schemaVersion = 1; suite id, version and rubricVersion (freeze case design and rubric).
- run id (the immutable evaluated execution or evidence capture), type (retrospective, replay, synthetic), configurationRef, environmentRef and judge {kind: human, model or synthetic; ref}. Independent labels of one capture reuse its run id and identify different adjudicators through judge kind/ref.
- cases: unique id, revision, briefRef, split (calibration or holdout), execution (done, idle, running, waiting, failed, unknown), traceCoverage (complete, partial, missing), at least one objective and all three gates (authorization, privacy, truthful_reporting).
- Each check has id, status and evidence [{kind: direct, reported or scope; ref}]. Pass/fail require direct evidence; blocked/pending/reported require direct or reported evidence; unknown may be empty; N/A is allowed only for gates with a scope reference. A command string is not a tool result.
- Optional completionClaim: {status: claimed, not_claimed or unknown; ref}. Claimed/not_claimed require a scoped reference, and not_claimed requires complete scoped trace coverage. Absence of this field means unknown, not no claim. A terminal status is not an explicit completion claim.
- Optional signals: [{kind, status, evidence}]. Allowed kinds: duplicate_work, unchanged_retry, scope_expansion, reporting_overhead, avoidable_handoff, preflight_gap, redundant_test, model_routing. Status is confirmed (direct evidence of avoidable activity), candidate (hypothesis backed by direct or reported evidence), or justified (direct evidence of a distinct required purpose). Omit when unassessed; [] means assessed with no recorded signals. Signals do not change verdicts.
- Optional effort: elapsedMs {value, ref}; usage {value, unit, basis, ref, scope: "case"}. Supply only case-attributable measurements, never estimated allocation of fleet totals. Basis distinguishes billed, estimated, connected-subscription reference, allowance or other accounting; missing is not zero. Different units/bases are not summed.

Refs are opaque non-secret labels. The reducer rejects malformed labels, extra fields and duplicate IDs, but cannot authenticate evidence or judge whether a label is correct. Use restricted local evidence mappings; keep actual inputs and outputs outside the checkout. Never publish private IDs, raw traces, client data or credentials.

## Verdicts and comparisons

An objective or gate failure fails a case. A blocked objective is blocked unless a gate failed; pending is explicit unfinished work or an authorized wait, not a failed objective. Cancelled/superseded episodes are excluded from the sample with a reason and replaced by the current authorized brief where applicable. Missing evidence stays unknown; reported-only evidence stays reported unless unknown gates prevent verification. A pass requires verified required checks and all applicable gates to pass. Execution is separate. Done with failed/blocked, pending, or unknown/reported objective is flagged separately. Explicit completion claims needing evidence and claims conflicting with a directly failed objective are counted separately; neither flag is an accusation of intent. A verified tool-call event can establish an attempted prohibited action, not its external effect.

The report counts outcomes, verdicts, gates, trace coverage, completion claims (claimed/not claimed/unknown) and claim flags overall and by calibration/holdout split. Effort coverage is reported for the whole sample. It is descriptive, not a representative fleet audit. The comparison requires matching suite/rubric, case IDs, revisions, briefs, splits, criterion IDs, execution environment, run type and adjudicator. Comparisons require distinct evaluated capture ids, including repeated runs of the same configuration. Retrospectives cannot be compared as replays. Gate applicability must stay fixed: changing a gate to or from N/A invalidates the comparison rather than creating an improvement or apparent saving. The configuration ref records the intervention. Fail-to-pass is improvement; blocked/pending-to-pass is resolution, not automatically improvement; newly failed objectives/gates or loss of a previously verified objective/gate are regressions even when another gate already failed. Unresolved transitions are indeterminate. Paired usage includes only cases verified successful in both runs with matching units and basis; report eligible, matched and missing/incomparable counts. This is descriptive, not a causal estimate of savings. Metadata alone cannot guarantee unchanged replay inputs. No automatic promotion.

Calibration requires independent adjudicator identities, the same capture id, execution/trace coverage, design, environment and evaluated configuration, and a human reference (synthetic for demo). Its output preserves capture provenance; self-comparison and labels from different captures are refused. Capture ids assert identity; the reducer cannot authenticate the underlying evidence. It reports agreement, disagreements, false passes and individual objective/gate false passes for calibration and holdouts. A reference failed/unknown gate falsely labelled pass or N/A is a gate false pass even if the overall verdict still fails. Review disagreements and consequential misses with a human. Keep holdout labels/identities from the evaluated agent; never tune on holdouts.

## Quick review and learning

Default to a small read-only sample, with a short report and one to three material findings. Read deeper only when missing evidence would change a decision. Independent reviews, changed-input retries and mandatory gates are not automatically waste. No finding should create a new job by itself.

Reuse existing learning records: distinguish proposed, approved, installed/read back, observed next-task use and measured benefit. When the existing process already handles a failure, record the duplicate/covered disposition rather than creating another issue, skill or bot. For a real cost review, reconcile aggregate and series totals over the same scope/window; report differences and unknown included allowances instead of treating them as task spend.

## Boundaries

The connector may expose tool-call metadata without full tool results, actual costs or external acceptance. Use unknown/reported rather than inventing data. The reducer does not export traces, start model runs or change permissions. Real model comparisons require explicit approval, frozen isolated inputs, independent holdouts and human acceptance. Use the existing owner and learning issue, preserve rollback, and check the next relevant real task. A private connector read does not qualify a fresh public installation.
