# ADR-0007: Hermes integration, tool boundary and prompt-injection defence

- **Status:** Accepted (Module 02)
- **Context:** This was verified in the Module 02 audit against Hermes Agent v0.21.5's docs and source code (`gateway/platforms/api_server*.py`). SONIC needs:
  - asynchronous runs with idempotency, status, cancellation and usage reporting. The **API server provides all of these** (`/v1/runs`, `Idempotency-Key`, `/v1/runs/{id}`, `/stop`, `usage`, `runtime`).
  - **structured output.** The API server has **no JSON-schema / `response_format` option**.
  - **per-agent, per-tenant tool control.** Hermes resolves toolsets from **server-side profile config** (`platform_toolsets.api_server`), not per request, and **executes its own tools itself**. It never hands pending tool calls back to the caller.
- **Decisions:**
  1. **Port and adapter.** `AgentRuntime` is the only interface business code uses.
     - `HermesHttpRuntime` talks to the documented HTTP surface.
     - `FakeAgentRuntime` is deterministic and used by tests and offline development.
     - The worker refuses to start unless the runtime advertises submission, status, stop and *durable* idempotency.
  2. **A dedicated, isolated Hermes instance** (`hermes` compose profile, image pinned by digest):
     - its own named volume and API key, published only on `127.0.0.1:8650`;
     - `platform_toolsets.api_server: []`, verified live as 0 of 29 toolsets enabled;
     - memory and user-profile learning disabled;
     - `approvals.unattended_mode: deny`;
     - config mounted read-only, so the agent can't change its own configuration;
     - provider keys read **only** by this container (`infra/hermes/hermes.env`).

     A personal `~/.hermes` profile must never be used: it carries memories, credentials and shell access.
  3. **SONIC owns every tool.** Agents return a JSON envelope, either `final` or `needs_tools` with `toolRequests`. `tool-policy.ts` decides in deny-first order:
     1. unknown tool
     2. not on the agent's allow-list
     3. arguments fail their schema
     4. the initiating user lacks the permission (re-read at execution time)
     5. per-task call limit reached
     6. approval required

     Allowed tools run as activities under RLS, as the initiating user. Every decision is recorded in the append-only `agent_tool_invocations` table. Module 02 ships one read tool (`projects.list`) and one write tool (`projects.create_draft`, always behind approval). There are no publishing, financial or raw-database tools.
  4. **Structured output in SONIC.**
     - The prompt states the envelope and embeds the output schema.
     - Output is capped at 64 KB and parsed as JSON only (code fences are tolerated).
     - Ajv validates it in strict mode against the agent version's schema.
     - Invalid output gets **one** repair attempt, which includes the validation errors; after that the task fails as `InvalidOutput`.
     - The assembled *input* is also validated against the agent's input schema.
  5. **Prompt-injection boundary** (`prompting.ts`, in code so catalogue rows can't weaken it):
     - Trusted SONIC rules, the role, schemas, granted tools and the agent roster go in Hermes `instructions`.
     - Everything else (objectives, upstream agent outputs, tool results) goes into `<untrusted_data>` blocks, JSON-encoded with `<` and `>` escaped, so data cannot close a block.
     - Each attempt uses a fresh `session_id`, so no conversation state carries over between tasks or tenants.
     - No tenant identifiers or SONIC credentials are sent to Hermes.
  6. **Cost.** Hermes reports tokens and the model that served the run, not money. SONIC prices usage from `MODEL_PRICING_JSON`, falling back to a deliberately high rate, and records the pricing source with every usage row.
  7. **Models.** Agent versions name a *route* (`reasoning`, `research`, `standard`). `AGENT_MODEL_ROUTES` maps each route to a provider and model, currently `anthropic/claude-opus-5-5` for all three. Vendor model IDs never live in migrations.
- **Trade-offs:**
  - No live web research in Module 02. Market Scout output is labelled `model_knowledge`, and the schema requires it to state its limitations. A SONIC-controlled `web_search` tool is the planned next step.
  - Hermes's own sub-agent and delegation features go unused; Temporal does delegation instead.
  - If Hermes ever adds native JSON-schema output or per-request toolsets, both can be adopted behind the adapter without changing business code.
