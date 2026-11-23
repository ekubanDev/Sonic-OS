# ADR-0009: Provider exposure controls and source provenance

- **Status:** Accepted (Module 03, stage 8)

## Context

Hermes has no per-request token cap. A single runtime call can therefore exceed the budget reserved for its task. A rights or research agent also declares where its facts came from, and a model can claim sources it never consulted.

## Decisions

**Exposure controls.** Where the runtime enforces a limit, we set it. Where it does not, we bound exposure in SONIC and record the overrun.

| Control | Where | Enforced by |
|---|---|---|
| Reasoning effort per model route | `model_options.reasoning_effort` on each run | Hermes (supported) |
| Turns per run, concurrent runs, gateway timeout | `infra/hermes/config.yaml` | Hermes |
| Prompt size | `AGENT_MAX_PROMPT_CHARS`; larger prompts fail before any runtime call | SONIC |
| Active runs per tenant | `AGENT_MAX_ACTIVE_RUNS_PER_TENANT`; further starts get HTTP 429 | SONIC |
| Task budget | reserved before the call, settled after | SONIC |
| Output tokens per request | **not enforceable** | n/a |

**Overrun accounting.** When a settled cost exceeds the reservation, the difference (`overrunMicros`) is written to the evidence chain and the execution log, counted against the monthly limit, and shown on the Budget page. We do not hide it and we do not pretend the call was capped.

**Source provenance.** Every agent output declares `dataProvenance.source`: `model_knowledge`, `internal_tools` or `mixed`.
- SONIC checks the claim against what happened. `internal_tools` or `mixed` needs at least one successful SONIC tool call in that task. Otherwise the output is invalid, the model gets one repair attempt, and a persistent false claim fails the task.
- An Overseer report cannot claim stronger provenance than its weakest input.
- SONIC has no live research tool. Nothing is ever labelled "externally verified". The UI labels model-only output as "Model knowledge — not verified against live or authoritative sources".

## Consequences

Cost can exceed a reservation by one call. The monthly limit still holds for later work, because settlement uses real spend. If Hermes adds a request token cap, set it and remove the "not enforceable" row.
