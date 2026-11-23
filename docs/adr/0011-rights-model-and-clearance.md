# ADR-0011: Rights model, originality assessments and the clearance engine

- **Status:** Accepted (Module 03)

## Rights model

- **Anchor.** `rights_subjects` gives every rightable item (work, recording, audiovisual work, asset, artist) one anchor row with a `rights_revision`. Triggers bump the revision on any change to its claims, grants, consents, disputes, samples, splits, contributions or provenance. They also mark the current clearance `stale`.
- **Shares** are basis points (10000 = 100%). Verified claims per right cannot exceed 100%. An exclusive grant that conflicts with another is refused by trigger. Royalty split sets sum to 100% per group on activation, and active sets cannot overlap in time (`EXCLUDE` with `btree_gist`).
- **Claims start `asserted`.** Only a user with `rights:review` verifies one.
- **Evidence** is append-only and hash-chained per tenant (`verify_rights_evidence()`). It must reference a *verified* upload, and the same document cannot be recorded twice for the same subject, kind and holder.
- **Model licences keep two facts apart:** `commercial_use` (may we sell output?) and `output_ownership` (who owns output?). Treating them as one is a known source of wrong clearances.
- **Provenance** records provider, model, version, human involvement, source inputs and parameters, with a database-computed fingerprint.

## Originality

- Pluggable analysers: exact duplicate (SHA-256), title match, lyric similarity (word 3-gram Jaccard and containment), provenance and licence checks, sample declarations.
- Each result names the **reference collections it was checked against**. The result vocabulary has no "original" and no "cleared". A database CHECK enforces it.
- **Audio fingerprinting is an interface only.** It reports `not_run` until an authorised reference corpus and an analyser are configured.
- A result is tied to the `rights_revision` it saw and shows as out of date when rights change.

## Clearance engine

- `clearance-policy/1.0.0` is a pure function of a locked snapshot. It returns `ELIGIBLE`, `NEEDS_REVIEW` or `BLOCKED`, with findings that cite record ids.
- Rules, in order: R1 open disputes block; R2 undeclared or unlicensed samples; R3 consent for likeness and AI synthesis; R4 provider terms (commercial use); R5 ownership claims must be verified and cover the right; R6 grants cover the use, territory and dates; R7 restrictions and exclusivity; R8 contributors are identified; R9 evidence, originality and splits are present and current.
- **Idempotent.** The evidence fingerprint is stable, so re-evaluating unchanged data returns the same row.
- **Consistent.** `rights_lock_subject()` takes the lock before any read, so no rights change commits mid-evaluation.
- **Immutable and invalidating.** Clearances are never edited. A rights change marks the current one `stale`. A database trigger refuses a clearance written against an old revision.
- **A machine outcome is not an approval.** `ELIGIBLE` means the rule checks passed. A human records `approve`, `reject` or `request_evidence` against that exact clearance. The database refuses approval of `BLOCKED` and of non-current clearances.
- **Release authorization is a separate human action.** `release_authorize()` re-checks `releases:authorize` and requires a human-approved, current clearance for every recording on the release **and its work**. Nothing else can set a release to `authorized`.

## Rights Verifier agent

Advisory and read-only. It has five SONIC read tools, needs `agents:run` and `rights:read`, and returns a strict schema. SONIC checks that every record it cites exists, flags disagreement with the deterministic policy, and shows the output beside, never instead of, the policy result. It cannot change ownership, approve a clearance or touch a release.

## Consequences

Rights data changes invalidate clearances by design, so a busy catalogue will see re-evaluation work. An already authorized release is not un-authorized when rights change later. Only new authorizations are guarded. That is a known limit (see STATUS).
