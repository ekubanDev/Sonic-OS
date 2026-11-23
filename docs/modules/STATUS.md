# Module implementation status

| Module | Status | Key documents |
|---|---|---|
| 01 Foundation scaffold | ✅ Complete | README |
| 01.2 Authentication, multi-tenancy, RBAC | ✅ Complete | [auth API](../api/auth.md), ADR-0001…0005 |
| 02 Hermes agent orchestration | ✅ Complete (see the open items below) | [agents API](../api/agents.md), ADR-0006…0008 |

## Module 02 — delivered

- **Infrastructure:**
  - Temporal dev server (`temporal` service).
  - Dedicated Hermes runtime (`hermes` profile), pinned by digest, with every native tool and memory feature off.
  - Worker process: `pnpm dev:worker`.
- **Database:** migrations 005–007:
  - 16 tenant-aware tables with RLS;
  - composite tenant foreign keys;
  - locks on terminal states;
  - hash-chained, append-only evidence;
  - 7 new permissions;
  - a catalogue of 15 agents (Overseer, Market Scout and A&R Director active; 12 inactive with a stated reason).
- **Runtime:**
  - the provider-independent `AgentRuntime` port;
  - a deterministic fake runtime;
  - the Hermes HTTP adapter, checked by a contract test and verified live against Hermes v0.21.5 with `claude-opus-5-5`.
- **Policy:**
  - the prompt-injection boundary;
  - structured-output validation with one repair attempt;
  - the SONIC-side tool policy (initiator permissions apply);
  - budget reservations;
  - approval gates with separation of duties;
  - idempotent runs.
- **Workflows:**
  - single-agent task;
  - Overseer workflow: plan, server-side validation, approval, delegation through a dependency graph, report;
  - cancellation, timeouts, retries and recovery from worker interruption.
- **UI:** Agent Control Center with registry, execution history, run and task details, workflow monitor, approval queue, budget and logs.
- **Tests:**
  - API: 188 (unit, integration and security, including 25 orchestration tests on real Temporal and Postgres);
  - web: 31;
  - live Hermes: 2 (opt-in with `HERMES_LIVE=1`).

## Module 02 — open items

1. **Production Temporal:** Temporal Cloud or self-hosted, with mTLS, per-environment namespaces, and versioning for in-flight workflow changes.
2. **Live web research:** a SONIC-controlled `web_search` tool. It needs a search API key and goes through the same policy engine. Until then, research is labelled `model_knowledge`.
3. **Pricing source:** `MODEL_PRICING_JSON` is maintained by hand. Consider syncing it from Hermes `/api/model/options` pricing.
4. **Evidence anchoring:** periodically anchor each run's chain-head hash to a write-once external store.
5. **Hermes hardening for production:** run it in its own network namespace with egress limited to provider APIs, and add `terminal.backend: docker` as defence in depth.
6. **Approval notifications:** email or chat when a gate opens. Currently approvers watch the queue.
7. **Budget overrun bound:** a single runtime call can exceed its reservation by its own cost, because Hermes has no per-request token cap. Revisit if Hermes adds `max_tokens` to runs.
8. **Agent version management UI and API** (`agents:manage`): versions are currently changed only through migrations.

## Recommended next module

**Module 03 — Catalog, Rights & Originality foundation.**
- Projects become a real catalogue: artists, works, recordings, assets in object storage.
- Add rights and originality records.
- Activate the **Rights Verifier** agent with SONIC tools that read the catalogue under RLS.

Every production phase in the Overseer's report already requires rights approval, and publishing, distribution and licensing all depend on verified rights. The catalogue and rights records are therefore the prerequisite for any of the remaining 12 agents to do real work safely.
