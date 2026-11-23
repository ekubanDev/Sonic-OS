# API contract: agent orchestration (Module 02)

**Conventions:**
- Base path is `/api/v1`. Every endpoint needs a Bearer access token.
- Endpoints act on the caller's **active tenant**. Another tenant's IDs return **404**.
- Error shape and codes are as in [auth.md](auth.md). Unknown body fields return 400 `VALIDATION_FAILED`.
- Money fields named `*Micros` are integer micro-dollars (1 USD = 1,000,000), returned as numbers or numeric strings.

## Permissions

| Permission | owner | admin | manager | creator | viewer |
|---|:-:|:-:|:-:|:-:|:-:|
| `agents:read` (registry, runs, tasks, workflows, approval list) | ✓ | ✓ | ✓ | ✓ | ✓ |
| `agents:run` (start runs; cancel own runs) | ✓ | ✓ | ✓ | ✓ | |
| `agents:manage` (cancel any run) | ✓ | ✓ | | | |
| `approvals:decide` | ✓ | | ✓ | | |
| `budgets:read` | ✓ | ✓ | ✓ | | |
| `budgets:manage` | ✓ | | | | |
| `agent_logs:read` (logs, events, evidence) | ✓ | ✓ | ✓ | | |

On top of the route permission, an agent requires its own `requiredPermissions` from the initiating user. The A&R Director, for example, also needs `project:read`.

## Registry

### `GET /agents` — `agents:read`

Returns the 15 agents (current version each):
- identity: `id`, `key`, `name`, `role`, `description`, `status`, `statusReason`, `version`
- limits and model: `modelRoute`, `maxTaskBudgetMicros`, `timeoutSeconds`
- access: `requiredPermissions`, `capabilities[]`, `tools[]` (each with `toolKey`, `requiredPermission`, `requiresApproval`, `maxCallsPerTask`)
- schemas: `inputSchema`, `outputSchema`
- `health`: `status` (`healthy`, `degraded`, `idle` or `inactive`), `runs24h`, `failures24h`, `lastRunAt`

## Runs

### `POST /agent-runs` — `agents:run` (rate limit 20/min)

```json
{ "agentKey": "overseer", "objective": "Research a commercially promising Afro-fusion …", "context": { } }
```

- `agentKey` defaults to `overseer`, which runs an **objective** (plan → approval → delegation → report). Any other active agent runs a **single_agent** run.
- `context` (optional, object) is validated against the agent's input schema.
- **Idempotency:** send `Idempotency-Key: <8–200 chars of [A-Za-z0-9_.:-]>`. A repeat returns the original run with **200** and `Idempotency-Replayed: true`. A new run returns **201**.

**Errors:**
- 404: unknown agent.
- 409: agent not operational.
- 403: missing an agent's required permission.
- 400: input fails the agent's schema.
- 503: orchestrator unavailable. The run is marked failed; retry with a new key.

### `GET /agent-runs?status=&limit=` — `agents:read`

Newest first, limit ≤ 200. Each item: `id`, `kind`, `objective`, `status`, `estimatedCostMicros`, `actualCostMicros`, `result`, `error`, `createdAt`, `startedAt`, `completedAt`, `initiatedBy`, `initiatedByName`, `agentKey`, `agentName`.

Run statuses: `pending`, `planning`, `awaiting_approval`, `running`, `completed`, `completed_with_errors`, `failed`, `cancelled`.

### `GET /agent-runs/:id` — `agents:read`

The run, plus:
- `tasks[]`: `id`, `stepKey`, `purpose` (`plan`, `step`, `report` or `single`), `dependsOn`, `status`, `statusReason`, costs, agent, version;
- `approvals[]`.

For a completed objective run, `result` is the Overseer report: `kind: "report"`, `title`, `executiveSummary`, `researchBrief`, `productionPlan.phases[]`, `risks`, `nextSteps`, `dataProvenance`.

### `POST /agent-runs/:id/cancel` — `agents:run`

Allowed for the initiator, or anyone with `agents:manage`. Returns **202** `{status: "cancelling"}`. A terminal run returns 409. The run reaches `cancelled` only after the remote runtime run has been stopped.

### Evidence and live state

| Endpoint | Permission | Returns |
|---|---|---|
| `GET /agent-runs/:id/events` | `agent_logs:read` | Hash-chained events: `seq`, `eventType`, `payload`, `createdAt`, `hash` |
| `GET /agent-runs/:id/evidence` | `agent_logs:read` | `{valid, chains:[{table, rowsChecked, valid, firstInvalidSeq}]}`, a recomputation of both chains |
| `GET /agent-runs/:id/live` | `agents:read` | Temporal `{status, historyLength, live:{phase, attempts, waitingForApproval}}`, or `null` |

### `GET /agent-tasks/:id` — `agents:read`

The task plus `input`, the validated `output`, and:
- `attempts[]`: `attemptNumber`, `kind` (`initial`, `tool_followup` or `repair`), `runtime`, `runtimeRunId`, `status`, `outputValid`, `rawOutputSha256`, `provider`, `model`, tokens, `costMicros`, `pricingSource`;
- `toolInvocations[]`: `toolKey`, `arguments`, `decision` (`allowed`, `denied`, `approved` or `rejected`), `denialReason`, `status`, `result`.

### `GET /agent-workflows?runId=&limit=` — `agents:read`

Temporal workflow instances: `temporalWorkflowId`, `workflowType`, `namespace`, `taskQueue`, `status`, `startedAt`, `closedAt`, `objective`.

### `GET /agent-logs?runId=&level=&limit=` — `agent_logs:read`

Append-only execution logs, newest first (limit ≤ 500).

## Approvals

### `GET /approvals?status=&limit=` — `agents:read`

Each item: `kind` (`budget`, `plan` or `tool`), `reason`, `details` (estimate and threshold, or tool and arguments), `status`, `requestedBy`, `requestedByName`, `objective`, `expiresAt`, and the decision with `decidedByName`.

### `POST /approvals/:id/decision` — `approvals:decide`

```json
{ "decision": "approved" | "rejected", "comment": "optional, ≤1000 chars" }
```

**Errors:**
- 403: deciding a request from a run you started, unless you are an owner.
- 409: already decided or expired.

The decision is immutable and audited, and the workflow resumes. Returns `{id, status, signalled}`. If `signalled` is false, the decision is still durable and the workflow picks it up when its timer fires.

## Budget

### `GET /agent-budget` — `budgets:read`

Returns:
- `policy`: monthly, per-run and threshold amounts in micro-dollars;
- `periodStart`, `spentMicros`, `reservedMicros`, `availableMicros`;
- `reservations[]` (most recent 50);
- `usageByModel[]` for the current month.

### `PUT /agent-budget` — `budgets:manage` (owners only)

```json
{ "monthlyLimitUsd": 25, "perRunLimitUsd": 3, "approvalThresholdUsd": 1 }
```

Up to 2 decimal places. The per-run limit can't exceed the monthly limit. The change is audited as `budget.updated` with before and after values.

## Audit actions added

- `agent_run.created`, `agent_run.cancel_requested`, `agent_run.completed`, `agent_run.completed_with_errors`, `agent_run.failed`, `agent_run.cancelled`
- `approval.requested`, `approval.approved`, `approval.rejected`
- `agent_tool.executed` (write tools)
- `budget.updated`
