# ADR-0018: AI artistic assessment and cost visibility

- **Status:** Accepted (Module 04, stage 5)

## AI artistic assessment

**A model cannot hear audio.** The Production Quality Reviewer (migration 025) gives an artistic *opinion*, and every rule below exists so that opinion cannot pass as measurement or as listening.

- **What it reads:** the brief, the lyrics, the composition specification (including the vocal direction), and the numbers the technical checks measured. Nothing else. Its output schema pins `listenedToAudio` to `false`, and it must say so in `basisStatement`.
- **What it may say:** `positive`, `mixed`, `concerns` or `not_assessed` for five dimensions (brief alignment, arrangement coherence, vocal intelligibility, production consistency, genre suitability), each with a basis (what it read) and a confidence. Never `pass`, `fail`, a score or a recommendation. The database enforces the vocabulary (migration 021).
- **What it must not claim:** `vocal_intelligibility` needs listening, so it must be `not_assessed` with no basis. An opinion needs a named basis. An overall `positive` is refused when fewer than three dimensions could be assessed. These are checked after schema validation, with one repair attempt (ADR-0016).
- **It never gates a production.** The workflow records the opinion in its own step and carries on whatever it says. If the agent cannot produce a valid opinion, the production continues without one.
- **How it is stored:** a `quality_assessments` row of kind `ai_artistic`, with method (`document-based-review`), version, the model and provider that gave it (from the run's usage), the agent run id, and the dimensions as evidence. Technical checks are a different kind with different outcomes (`pass`, `warn`, `fail`) and stated thresholds. The report and the UI keep them apart.
- **Limitation:** the model's stylistic and cultural judgement may be wrong, and the model version is whatever the runtime reports (`unreported` if it reports none).

## Cost visibility

`GET /production/costs` and `GET /production/jobs/:id/costs` (permission `production_costs:read`) never blend three kinds of number:

1. **Provider-reported charges**: the provider said so.
2. **Counted estimates**: SONIC's estimate, counted as spend only when the provider reported nothing for that attempt and category (an unreported charge is never treated as free).
3. **Reasoning cost**: LLM cost from the agent runs that served the job, from `model_usage`.

Local audio processing has no charge and is shown as zero. Categories (generation, retry, failed attempt) stay separate. Each job shows the exposure the approver accepted (job limit, plan estimate, plan maximum, exposure class, whether the provider is simulated). Overruns (settled spend above a reservation) are listed per job and request and are never netted against under-spend. Plans whose provider cannot cap spending are counted. The tenant view covers the current month and reconciles with the budget: provider spend is part of the monthly total.

## Consequences

The artistic opinion is deliberately modest. Its value is to prompt a person's attention (for example, "the lyrics drift from the brief"), not to replace listening. The cost views show estimated figures honestly as estimates, which will often be the case for real providers because none of the documented ones reports charges.
