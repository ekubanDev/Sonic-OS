# ADR-0013: Release authorization lifecycle, commercial gate, remediation and outbox

- **Status:** Accepted (Module 04, Step 0). Supersedes the "released items stay released" limitation recorded for Module 03.

## Problem

`release_authorize()` checked clearances once. After that, a rights change marked a clearance `stale` but the release stayed `authorized`, and nothing recorded that its legal basis was gone.

## Decisions

**History, not a flag.** `release_authorizations` records every authorization: who, when, and the exact clearances it relied on (`release_authorization_basis`). Records are never deleted. Once invalidated, a record is frozen by trigger.

**Invalidation in the same transaction as its cause.** A trigger fires when a basis clearance stops being current or its approval is withdrawn:
- the authorization becomes `invalidated` with a reason (`rights_changed`, `clearance_superseded`, `approval_withdrawn`);
- a release never used commercially becomes `suspended`;
- a release already used commercially (a completed distribution or licensing operation) becomes `remediation` and opens a `release_remediations` record;
- pending commercial operations are marked `blocked`;
- an outbox event is written in the same transaction.

**Dependency coverage.** The audit found changes that affect what is cleared but did not bump the rights revision: holder edits, new lyrics, new recording versions, newly verified media, re-pointing a recording to another composition, persona-reference authorisation, royalty allocations, and adverse originality findings. Migration 020 covers them, and a test exercises each. Not covered by design: `rights_evidence_links` (extra support never removes support). A newer non-adverse originality result does not invalidate.

**Commercial gate.** Nothing in the product distributes or licenses yet. `release_request_commercial_operation()` is the only door future code may use. It requires `releases:authorize`, the release to be `authorized` with an active authorization, no open remediation, and a live re-check of every clearance (current, not blocked, no open dispute, latest human review is `approve`). The live re-check does not trust the invalidation trigger. A test disables the trigger and proves the gate still blocks. `release_complete_commercial_operation()` re-runs the gate, so rights that changed between request and execution block completion.

**Remediation.** A release in `remediation` cannot be edited or used. It can leave that state only by:
1. a new clearance plus a new human `release_authorize()` (this closes the remediation as `reauthorized`), or
2. a person with `releases:authorize` attesting, with a note of at least 10 characters, that it was withdrawn downstream. The release becomes `suspended` and still needs a new clearance and authorization to resume.

**Trust boundary.** `sonic_app` may only take editing edges (draft, in review, archive, resubmit). Every other edge is taken by SECURITY DEFINER functions, enforced by the `releases_transition` trigger. `authorization_id` and `distribution_status` are not writable by the application role.

**Lock order.** Authorization locks clearance rows first (`FOR SHARE`) and the release row last. The invalidation path holds the clearance row (it is being updated) and then locks the release. The two never wait on each other in a cycle. A concurrency test runs repeated races and asserts no deadlock and no standing stale authorization.

**Transactional outbox.** Producers insert `outbox_events` in the same transaction as the change. A worker claims events with a lease (`FOR UPDATE SKIP LOCKED`), delivers at least once, retries with backoff, and marks an event `dead` after 8 attempts. The only consumer today creates an in-app notification, unique per event, so redelivery is harmless. There are no external consumers yet, and none are simulated.

**Migration of existing data.** Releases authorized under the old rules get a history record. If every track and work still has a current clearance, the authorization stays active. Otherwise (or if the release has no tracks) it is recorded as `invalidated` with `migration_unverified` and the release becomes `suspended`.

## Consequences

An authorized release can become `suspended` at any time because rights data changed. That is intended. Resuming is deliberately slow: it needs fresh evidence and a person.
