# ADR-0014: Production domain, state machine and human gates

- **Status:** Accepted (Module 04, stage 1)

## Model

A **production job** turns a creative objective into audio and a provenance record. Around it sit immutable, versioned records: briefs, plans, lyric versions and composition specs. Generation is recorded as requests, attempts and outputs. Processing is recorded as audio analyses, mixing sessions, mastering jobs and stems. Judgement is recorded as quality assessments, production reviews and human approvals. Money is recorded in a provider usage ledger. A transition log records every state change. All 17 tables have forced RLS and composite tenant foreign keys (migrations 021, 022).

## State machine

```
draft → planned → approved → generating → processing → quality_review → rights_review → human_review → completed
```
- Any non-terminal state can go to `cancelled`. Most can go to `failed`. Review stages and `planned`/`approved` can go to `needs_revision`.
- `needs_revision → planned` is allowed only with a **new plan version**.
- `completed`, `failed` and `cancelled` are terminal.

The allowed edges are rows in `production_transitions`, and a trigger enforces them for every writer. A test checks all 132 ordered pairs of the 12 states against that table.

**Statuses are lowercase** (`quality_review`), matching the rest of the schema, not the capitalised names in the brief.

## Gates, enforced in the database

| Gate | Rule |
|---|---|
| `approved`, `generating` | A human approved **this** plan. A plan that exceeds what its provider can cap (`unbounded_by_provider`) also needs an explicit acknowledgement. |
| Plan integrity | `current_plan_id` can only change on the way into `planned`. It cannot be swapped behind an approval. A revised plan needs its own approval. |
| Generation request | Job is approved or generating; request follows the current approved plan; same provider and model as approved (or a failover the plan named); same real or simulated nature; total estimated cost of all non-cancelled requests stays within the plan's maximum exposure. |
| Voice identity | Persona or cloned voices need a consent record that is active, of kind `voice`, permits AI synthesis, and is within its dates. |
| `rights_review` | There are generated outputs to review. |
| `human_review` | A rights review exists since entering `rights_review`. |
| `completed` | The **latest** human final decision after entering `human_review` is an approval. An agent review is advisory and never satisfies this. |

**Approvals** are inserted only by `production_record_approval()`. It re-checks `production:approve`, the stage, the current plan, separation of duties (you cannot decide on a job you started, unless you are an owner) and the unbounded-exposure acknowledgement. The application role has no INSERT, UPDATE or DELETE on approvals.

## Honesty constraints

- Every plan, request and output records `simulated`. A plan approved as simulated cannot run as real, or the reverse.
- A quality assessment is either `technical` (pass, warn, fail, measured against thresholds) or `ai_artistic` (positive, mixed, concerns, not_assessed). An AI assessment must name its model, version and agent run, and can never be pass or fail.
- A stem is either `provider_delivered` or `derived_by_separation`, and a derived stem names its tool. A stereo mix is never stored as a multitrack stem.
- Processed audio is a new verified asset version. A mix cannot reuse the original provider output, and a master cannot be its own source.
- The cost ledger separates estimates from provider-reported charges. One cost record per attempt and category, so a duplicate callback cannot double-charge.
- A provider job id identifies exactly one attempt, and `(attempt, output index)` is unique, so duplicate callbacks cannot create duplicate outputs.

## Consequences

The database refuses things a buggy worker or agent might try, and the refusal messages are specific. Application code still decides policy (which provider, which limits, what to ask the agents), but it cannot spend without an approved plan. Stage 5 adds provider spend to the monthly budget and reservations (`budget_reservations` is currently task-bound).
