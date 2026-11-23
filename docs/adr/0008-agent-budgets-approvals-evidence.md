# ADR-0008: Agent budgets, approval gates and immutable execution evidence

- **Status:** Accepted (Module 02)

## Budgets

- **Storage:** amounts are integer **micro-dollars** (no floating-point rounding). Each tenant has one `budget_policies` row: a monthly limit, a per-run limit and an approval threshold. It is created on first use from the `AGENT_DEFAULT_*` settings.
- **Reservations:** before any runtime call, a task **reserves** its agent version's `max_task_budget` under a `FOR UPDATE` lock on the policy row, so concurrent tasks cannot jointly overspend. Reservations are idempotent per task.
  - Monthly check: `spent this month + active reservations + amount ≤ monthly limit`.
  - Per-run check: `committed for the run + amount ≤ per-run limit`.
- **Settlement:** after the task, the reservation is settled at metered cost from `model_usage`. It is marked `released` if nothing was spent. Settlement always runs, including on failure or cancellation.
- **Plans:** an Overseer plan's estimate is planning + steps + report. A plan over the per-run limit is rejected before anything is delegated.
- **Limitation:** cost is metered after each runtime call. One call can overrun its reservation by at most that call's actual cost, because the runtime cannot cap tokens per request. Later reservations count the real spend.

## Approval gates

- **Triggers:**
  - a single-agent task estimated above the threshold (`budget`);
  - an objective plan estimated above the threshold (`plan`);
  - any write tool (`tool`).
- **Durability:** requests are durable rows with an expiry (`AGENT_APPROVAL_TIMEOUT_MINUTES`). The workflow waits on a signal or the timer.
- **Decision rules:**
  - The decider needs `approvals:decide`, which owners and managers hold. **Admins can't approve spend.**
  - **Separation of duties:** you cannot approve a gate on a run you started, unless you are an owner. Single-owner workspaces must not deadlock.
  - The database allows **exactly one** decision, only while the request is pending and unexpired (trigger plus a unique constraint).
  - The decision is committed before the workflow is signalled.
- **Ending the gate:** a rejected or expired gate fails the task or run and releases its reservation.
- **Who decides:** gates exist for **humans**. Automation, including AI coding assistants operating this repository, must not approve them.

## Evidence

- **Append-only:** `workflow_events`, `agent_execution_logs`, `approval_decisions`, `model_usage` and `agent_tool_invocations` grant only INSERT and SELECT to `sonic_app`.
- **Terminal states:** runs, tasks, attempts, approvals and reservations in a terminal state cannot be modified (trigger). A completed run's result cannot be rewritten.
- **Hash chains:**
  - `workflow_events` and `agent_execution_logs` are **hash-chained per run** by a database trigger.
  - Each row stores `hash = sha256(prev_hash ‖ canonical(row))`.
  - Rows are ordered by a per-run `seq` assigned under an advisory lock.
  - `created_at` comes from the server clock, and the canonical form is independent of time zone.
  - `verify_run_evidence(run)` and `GET /agent-runs/:id/evidence` recompute the chain. Edits, deletions or reordering are detected, **including edits made with owner or superuser rights**.
- **Cross-tenant integrity:** composite `(id, tenant_id)` foreign keys stop child rows from attaching to another tenant's parent. Plain foreign keys would bypass RLS.
- **Limitation:** someone with full database control could rewrite an entire chain consistently. Periodically anchoring each chain's head hash to an external write-once store is listed as future work.
