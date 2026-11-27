# Module implementation status

| Module | Status | Key documents |
|---|---|---|
| 01 Foundation scaffold | ✅ Complete | README |
| 01.2 Authentication, multi-tenancy, RBAC | ✅ Complete | [auth API](../api/auth.md), ADR-0001…0005 |
| 02 Hermes agent orchestration | ✅ Complete (see the open items below) | [agents API](../api/agents.md), ADR-0006…0008 |
| 03 Catalogue, rights & originality | ✅ Complete (see the open items below) | [catalogue and rights API](../api/catalogue-rights.md), ADR-0009…0012 |
| 04 Autonomous music production factory | 🚧 In progress: Step 0 (release lifecycle), Stage 1 (production domain) and Stage 2 (provider gateway, audio pipeline) and Stage 3 (creative agents) Stage 4 (production workflow, provider spend) and Stage 5 (AI opinion, cost visibility) done | ADR-0013…0018 |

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
4. ~~Evidence anchoring~~ — done in Module 03 (ADR-0012).
5. **Hermes hardening for production:** run it in its own network namespace with egress limited to provider APIs, and add `terminal.backend: docker` as defence in depth.
6. **Approval notifications:** email or chat when a gate opens. Currently approvers watch the queue.
7. **Budget overrun bound:** still open. Overruns are now recorded and shown (ADR-0009), but cannot be prevented until Hermes adds a per-request token cap.
8. **Agent version management UI and API** (`agents:manage`): versions are currently changed only through migrations.

## Module 03 — delivered

- **Database:** migrations 008–017 (see the [migration log](../database/migrations.md)). 40+ tenant tables with composite FKs, forced RLS, append-only evidence and immutable versions, clearances and anchors.
- **Catalogue:** artists with versioned personas, compositions, recordings, videos, releases, media assets with immutable versions.
- **Storage:** provider-independent S3 port; presigned uploads signed for size, type and SHA-256; quarantine; server-side verification before an asset counts (ADR-0010).
- **Rights:** holders, ownership claims, agreements, grants, consents, contributions, royalty splits, disputes, samples, model licence terms, generation provenance, hash-chained evidence (ADR-0011).
- **Originality:** pluggable, bounded assessments that never claim originality. Audio fingerprinting is a plugin interface only.
- **Clearance:** deterministic `clearance-policy/1.0.0`. Rights changes invalidate clearances. A human decision is separate from the engine. Release authorization is a separate human action guarded in the database.
- **Agent:** Rights Verifier v1.0.0 is active: advisory, read-only, escalating.
- **Module 02 carryovers:** exposure controls and overrun accounting, source-provenance enforcement (ADR-0009), external evidence anchoring (ADR-0012).
- **UI:** artist registry and profile, music catalogue, recording details, media library, rights registry, ownership and contributors, originality, clearance queue, disputes, provenance explorer.
- **Tests:** API 396 passed, 2 skipped (live Hermes, opt-in); web 43 passed.

## Module 03 — open items

1. **Audio fingerprinting:** no analyser or authorised reference corpus ships. Audio originality reports `not_run`. Needs a licensed fingerprint service or corpus, a corpus licence recorded as evidence, and a provider behind `AudioFingerprintProvider`.
2. ~~Released items stay released~~ — fixed in Module 04, Step 0 (ADR-0013): a rights change now invalidates the authorization, suspends the release (or opens a remediation if it was already used commercially), and blocks commercial operations. There is still no distribution module, so nothing is recalled downstream automatically; a person attests withdrawal.
3. **Not legal advice:** the policy encodes explicit, auditable rules. It does not interpret law. Territory-specific rules (for example work-for-hire, termination rights) are not modelled.
4. **No live research tool:** model output is `model_knowledge` and is labelled so.
5. **Anchoring:** dev and test use Object Lock `GOVERNANCE` with one day retention. Production needs `COMPLIANCE`, at least 365 days, a separate account for the bucket and a verification alert. A rewrite before a chain's first anchor is not detectable.
6. **Storage credentials:** the local MinIO credentials in `.env.example` are development placeholders. Use a secrets manager and per-environment IAM in production. Add a malware scanner step before `verified` if untrusted users can upload.
7. **Subject discovery:** there is no `GET /rights/subjects` list. The UI reaches an item's rights page from the catalogue. A search endpoint would help large catalogues.
8. **Dispute and contribution editing UI:** the UI covers viewing, resolving disputes, claims and clearances. Creating disputes, grants, consents, evidence uploads and splits is available through the API only.
9. **Releases UI:** release creation, submission and authorization have API endpoints but no UI page yet.
10. **Provider limits:** see Module 02 item 7.

## Recommended next module

**Module 04 — Composition and Audio Production.** Activate the Composer and Audio Producer agents so they generate real draft material, and make each generation write a `generation_provenance` record (model, licence terms, human involvement) automatically through a SONIC tool. Generated files go through the Module 03 quarantine and verification path, then the originality and clearance flow. This reuses everything built here, keeps agents unable to publish, and produces the content that distribution and licensing will later need. Defer Distribution until releases have a UI and a recall workflow.

> Module 04 Stage 6 (rights and provenance, ADR-0019): done. Studio dashboard (Stage 7) and end-to-end demo (Stage 8) remain.
