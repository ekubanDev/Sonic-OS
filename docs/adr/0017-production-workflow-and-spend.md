# ADR-0017: Production workflow, provider spend and crash safety

- **Status:** Accepted (Module 04, stage 4)

## The workflow

One Temporal workflow (`productionWorkflow`, id `production-<job>-<run>`) runs the pipeline on the same worker and task queue as the agent workflows. It follows the determinism rules of the agent workflows: it imports only `@temporalio/workflow`, its types and activity *types*. Every side effect is an idempotent activity.

| Step | Who | Notes |
|---|---|---|
| Preflight | SONIC | The person who started it must hold every permission the pipeline needs, because every step runs **as them**. |
| Brief | A&R Director, or a person's brief | A person's brief is never overwritten. |
| Lyrics, composition, vocal direction, audio plan | Lyricist, Composer, Vocal Director, Audio Producer | Stored as immutable versions; the primary lyric draft is the latest version. |
| Plan | SONIC | Provider, model, real or simulated, estimate, **maximum exposure**, exposure class. Stored as a plan version. |
| **Plan approval** | **A person** | The workflow waits. Nothing is spent before this. |
| Generation | Provider | One request per variant. See below. |
| Processing | ffmpeg | Analysis, mix, master, delivery formats, each a new asset. |
| Technical quality checks | SONIC | Deterministic. |
| Provenance | SONIC | One rights subject and provenance record per output. |
| Rights review | Originality checks, Rights Verifier | Advisory. A simulated output is **never** `pass`. |
| **Final approval** | **A person** | Needs a selected variant. |
| Catalogue registration | SONIC | A **draft** work and recording with **no clearance**. |

**Deviation from the brief: the Overseer does not plan.** The brief asked the Overseer to plan the production. The existing Overseer workflow always delegates to specialists and gates on its own approvals, so calling it would spend on market research and create a second approval flow. The pipeline is therefore a fixed, deterministic sequence of SONIC steps, and the plan records each step's owner. A plan-only Overseer mode would be needed to honour the original intent and is listed as future work.

**Signals only wake the workflow.** After a signal (or a timeout) it re-reads the decision from the database, so a lost or duplicated signal cannot change an outcome. The wake-up flag is cleared *before* the read, so a signal that arrives mid-read is not lost (a test caught this race). An unanswered decision returns the job for revision after `PRODUCTION_APPROVAL_TIMEOUT_SECONDS`.

## Spend

1. **Estimates and exposure.** Per attempt, per variant, from the provider. A request is reserved at its **allowed attempts** (one retry), because a failed attempt may still be charged. The plan's maximum exposure covers every variant, every allowed attempt, and one alternate provider. It cannot exceed the job's own limit (database trigger). If it does, the number of variants is reduced; if one variant still does not fit, the plan is refused with the figures.
2. **Reserve before calling.** The reservation is made under a lock on the tenant's budget policy, so concurrent requests cannot jointly overspend. If it would exceed the monthly limit, the provider is never called.
3. **Same budget as agents.** `budget_reservations` now belongs to either an agent task or a generation request. Provider spend counts in the monthly total: the provider's reported charge if it reports one, **otherwise the SONIC estimate** (an unreported charge is never treated as free). LLM cost stays in `model_usage` and is not counted twice.
4. **Settlement and overruns.** On finish, the reservation settles at the effective cost; spend above the reservation is audited (`production.cost_overrun`) and is never hidden. Failed attempts, retries and generation are separate cost categories. Estimates are labelled as estimates.
5. **Providers that cannot cap spend** produce plans in the `unbounded_by_provider` class. An approver must explicitly accept the exposure.

## Provider failures and crashes

- **Classification decides the action.** Retryable and rate-limited errors retry once with backoff; quota exhaustion fails over immediately; content-policy, authentication, permanent and unknown errors are never retried and never tried elsewhere. A provider that is not at least as good on every rights, privacy and technical term is never a failover target (ADR-0015).
- **The unknown-outcome rule.** If a worker crashes after a provider accepted a job but before SONIC recorded its id:
  - a provider **with** idempotency is safe: the same key returns the same job, so it is resumed and charged once;
  - a provider **without** idempotency (the documented providers do not offer it) would be charged twice if resubmitted, so SONIC does **not** resubmit. The attempt is recorded as an *unknown outcome* with a conservative **estimated** charge, and that variant fails. Other variants continue.
- **Limitation:** for a *synchronous* provider, a crash between "the provider returned the audio" and "SONIC stored it" loses output that was paid for. This cannot be eliminated; it is recorded as above, never retried blindly.
- **Everything after the provider call is idempotent:** outputs are unique per attempt and index, ingest keys are deterministic, cost records are unique per attempt and category, and processing results are keyed by source and parameters. A crash after storing audio, or a worker restart mid-generation, produces no duplicate outputs or assets.
- **Duplicate callbacks** (polling a finished job again) return the same terminal state and change nothing.
- **Cancellation** stops provider jobs where the provider can, records a conservative estimated charge for those it cannot stop, settles every reservation, and only then marks the job cancelled. Failure, cancellation and settlement do not need the initiator to still be an active member, so a removed user cannot leave a job stuck.

## Authority

Activities load the initiator's **current** permissions each time. If they are removed or lose a right mid-run, the pipeline stops with a clear reason instead of acting with stale authority. The creative agents, tools and services all run as that person. This means creators (who lack `rights:*`) cannot start a production; a manager, admin or owner starts it. This is deliberate least privilege, not an omission.

## Consequences

Production is slow, careful and visible. The plan's maximum exposure can be several times the expected cost because it includes retries and failover; reservations return what is not used.
