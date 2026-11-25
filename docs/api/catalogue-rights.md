# API contract: catalogue, rights and originality (Module 03)

**Conventions:**
- Base path is `/api/v1`. Every endpoint needs a Bearer access token and acts on the caller's **active tenant**. Another tenant's ids return **404**, never 403.
- Errors are as in [auth.md](auth.md). Unknown body fields return 400 `VALIDATION_FAILED`.
- **Idempotency.** Endpoints marked ⟲ accept an `Idempotency-Key` header (8–200 characters of `A-Za-z0-9_.:-`). The same key and request replays the original response with `Idempotency-Replayed: true`. The same key with a different request returns 409. Keys are scoped per tenant and user. A failed request releases its key.
- **Shares** are basis points (`10000` = 100%). Dates are `YYYY-MM-DD`.

## Permissions

| Permission | owner | admin | manager | creator | viewer |
|---|:-:|:-:|:-:|:-:|:-:|
| `catalogue:read` | ✓ | ✓ | ✓ | ✓ | ✓ |
| `catalogue:write` | ✓ | ✓ | ✓ | ✓ | |
| `catalogue:archive` | ✓ | ✓ | ✓ | | |
| `media:upload`, `media:download` | ✓ | ✓ | ✓ | ✓ | |
| `releases:manage` | ✓ | ✓ | ✓ | | |
| `rights:read`, `rights:write`, `consent:manage` | ✓ | ✓ | ✓ | | |
| `rights:review` (verify claims, resolve disputes, decide clearances) | ✓ | | ✓ | | |
| `originality:read`, `originality:run` | ✓ | ✓ | ✓ | ✓ | |
| `releases:authorize` | ✓ | | ✓ | | |

Admins cannot review or authorize, by design: those are decisions about legal exposure.

## Catalogue

| Method and path | Permission | Notes |
|---|---|---|
| `GET /artists`, `GET /artists/:id` | `catalogue:read` | `?status=active\|archived`. Detail includes persona versions and reference authorisation state. |
| `POST /artists`, `PATCH /artists/:id` | `catalogue:write` | `artistType`: `human`, `virtual`, `hybrid`. |
| `POST /artists/:id/personas` | `catalogue:write` | Persona versions are immutable. A change is a new version. Virtual and hybrid artists only. |
| `POST /artists/:id/personas/:personaId/references` | `catalogue:write` | A reference to an asset version needs that version to be `verified`. |
| `GET/POST/PATCH /catalogue/works`, `POST …/:id/versions` | read / write | Composition versions (lyrics, key, tempo) are immutable. |
| `GET/POST/PATCH /catalogue/recordings`, `POST …/:id/versions` | read / write | A recording version references a **verified** asset version. |
| `GET/POST/PATCH /catalogue/videos` | read / write | |
| `GET/POST /catalogue/assets` (⟲ on POST), `GET …/:id` | `catalogue:read` / `media:upload` | Filters: `recordingId`, `workId`, `kind`, `limit`. |
| `POST /catalogue/assets/:id/uploads` (⟲) | `media:upload` | Body: `filename`, `mimeType`, `sizeBytes`, `sha256`. Returns `{uploadId, versionId, version, upload:{url,method,headers,expiresAt}, replayed}`. Send the headers **unchanged**. 60 per minute. |
| `POST /catalogue/assets/uploads/:uploadId/complete` | `media:upload` | The server verifies size, SHA-256 and detected type. Returns the asset. Idempotent. A mismatch marks the version `rejected`. |
| `GET /catalogue/assets/:id/download-url?version=` | `media:download` | Short-lived presigned GET. Audited. |
| `GET/POST/PATCH /catalogue/releases` | read / `releases:manage` | `POST …/:id/tracks`, `DELETE …/:id/tracks/:trackId` while `draft`. |
| `POST /catalogue/releases/:id/submit` | `releases:manage` | Moves a draft to review. |
| `POST /catalogue/releases/:id/authorize` | `releases:authorize` | 409 unless every recording **and its work** has a current, human-approved clearance. This is the only path to `authorized`. |

### Release lifecycle (Module 04)

States: `draft`, `in_review`, `authorized`, `suspended`, `remediation`, `archived`. A rights change after authorization moves an authorized release to `suspended` (never used commercially) or `remediation` (already used). See ADR-0013.

| Method and path | Permission | Notes |
|---|---|---|
| `GET /catalogue/releases/:id` | `catalogue:read` | Adds `authorizationId`, `distributionStatus`, `remediationOpen`, `lastInvalidationReason`. |
| `GET /catalogue/releases/:id/authorizations` | `catalogue:read` | Every authorization with status, who and when, the reason it was invalidated, and its basis clearances. |
| `GET /catalogue/releases/:id/commercial-gate` | `catalogue:read` | Dry run: `{allowed, reasons[]}`. The database enforces the real gate. |
| `GET /catalogue/releases/:id/remediations` | `catalogue:read` | |
| `POST /catalogue/releases/:id/submit` | `releases:manage` | Now also accepts `suspended` and `remediation` releases. Resubmitting grants nothing; it still needs a new clearance and a new authorization. |
| `POST /catalogue/remediations/:id/resolve` | `releases:authorize` | `{note}` (10–2000 characters). A person attests the release was withdrawn downstream. Release becomes `suspended`. |
| `GET /notifications?unread=true`, `POST /notifications/:id/read` | `releases:manage` | In-app notifications from the outbox. |

## Rights

| Method and path | Permission | Notes |
|---|---|---|
| `POST /rights/subjects` | `rights:write` | `{kind, entityId}`. Creates or returns the item's rights anchor. |
| `GET /rights/subjects/:id` | `rights:read` | Full summary: claims, contributions, grants, evidence, disputes, samples, splits, provenance, consents. |
| `GET /rights/subjects/:id/clearance` | `rights:read` | `{current, latest}`. |
| `POST /rights/subjects/:id/agent-review` (⟲) | `agents:run` + `rights:read` | Starts the advisory Rights Verifier run. 10 per minute. |
| `GET /rights/subjects/:id/agent-reviews` | `rights:read` + `agents:read` | Advice with `invalidReferences`, `disagreesWithPolicy`, `needsHumanAttention`. |
| `GET/POST/PATCH /rights/holders` | read / write | `isSelf` needs `rights:review`. |
| `GET/POST /rights/claims` | read / write | New claims are `asserted`. `POST …/:id/verify` and `…/reject` need `rights:review`. `…/withdraw` needs write. |
| `GET/POST /rights/agreements`, `POST …/:id/terminate` | read / write | |
| `GET/POST /rights/grants`, `POST …/:id/revoke` | read / write | A conflicting exclusive grant returns 409. |
| `GET/POST /rights/consents`, `POST …/:id/revoke` | read / `consent:manage` | |
| `GET/POST /rights/disputes`, `POST …/:id/resolve` | read / write / `rights:review` | An unresolved dispute blocks clearance. Resolution text is required. |
| `GET/POST /rights/evidence` | read / write | Append-only, hash-chained. May reference only a verified upload. A duplicate returns 409. |
| `GET /rights/evidence-chain` | `rights:read` | Recomputes the tenant chain. |
| `POST /rights/contributions`, `…/:id/withdraw` | `rights:write` | |
| `POST /rights/splits`, `…/:id/activate` | write / `rights:review` | Activation needs 100% per group and no overlap. |
| `GET/POST /rights/model-licenses`, `POST /rights/provenance`, `POST/PATCH /rights/samples` | read / write | |

## Clearance

| Method and path | Permission | Notes |
|---|---|---|
| `POST /rights/clearances` (⟲) | `rights:write` | `{subjectId, intendedUse:{uses[], territories[], from, to?, commercial}}`. Returns the clearance. Unchanged data returns the same clearance. 30 per minute. |
| `GET /rights/clearances` | `rights:read` | The human queue: stale items and those awaiting a decision. |
| `GET /rights/clearances/:id` | `rights:read` | Includes `findings[]` (`code`, `severity`, `message`, `refs`), `policyVersion`, `status`, `humanApproved`. |
| `POST /rights/clearances/reevaluate` | `rights:write` | Re-evaluates stale clearances. |
| `POST /rights/clearances/:id/review` | `rights:review` | `{decision: approve\|reject\|request_evidence, comment?}`. A comment is required except to approve. 409 for a `BLOCKED` or non-current clearance. |

`outcome` is `ELIGIBLE`, `NEEDS_REVIEW` or `BLOCKED`. **`ELIGIBLE` is not approval.** Use `humanApproved`.

## Originality

| Method and path | Permission | Notes |
|---|---|---|
| `POST /originality/assessments` (⟲) | `originality:run` | `{subjectId}`. 20 per minute. |
| `GET /originality/assessments`, `GET …/:id` | `originality:read` | Each result has `method`, `methodVersion`, `referenceCorpusLabel`, `finding`, `score`, `summary`. `stale` is true once rights changed. |

`finding` is one of a closed list: `match_found`, `high_similarity`, `moderate_similarity`, `no_match_found_in_corpus`, `inconclusive`, `not_run`, `inconsistency`, `requirement_unmet`, `ok`. There is no "original" value. `match_found`, `high_similarity`, `moderate_similarity`, `inconsistency` and `requirement_unmet` are adverse: when one is recorded, the subject's current clearance becomes out of date (see ADR-0013).

## Evidence anchors

| Method and path | Permission | Notes |
|---|---|---|
| `GET /evidence-anchors` | `agent_logs:read` | Anchors recorded for the tenant. |
| `GET /evidence-anchors/verify` | `agent_logs:read` | Compares live chains with the external write-once copies. Returns `{valid, anchorsChecked, anchors[]}` with a status per anchor. |

## Stable error codes

`VALIDATION_FAILED` (400 for malformed input, 422 for database rules such as shares over 100%), `UNAUTHENTICATED` (401), `FORBIDDEN` (403), `NOT_FOUND` (404, including other tenants' ids), `CONFLICT` (409: duplicates, state conflicts, idempotency mismatch, unmet release conditions), `RATE_LIMITED` (429), `INTERNAL_ERROR` (503 when media storage is unavailable: retry).
