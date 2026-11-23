# ADR-0012: External anchoring of evidence hash chains

- **Status:** Accepted (Module 03, stage 8)

## Threat

Hash chains detect edits to one row. A privileged database user can rewrite a row **and recompute every later hash**, and the chain then verifies. The internal check cannot see this.

## Decision

Periodically write each chain head (sequence number and hash) to a **separate S3-compatible bucket with Object Lock**, and verify live chains against those copies.

- **What is anchored:** each terminal run's `workflow_events` and `agent_execution_logs` chains, and each tenant's `rights_evidence` chain.
- **Document content:** ids and hashes only, plus the previous anchor's id and SHA-256 (so anchors form their own chain). No evidence content leaves the database.
- **Write-once:** objects are written with `ObjectLockMode` and a retain-until date, under `anchors/t/<tenant>/…`. Reads use the stored `VersionId`, so overwriting the key later does not hide the original.
- **Order:** verify the chain first; a chain that already fails is **never anchored** and is reported. Then write the external object, then insert the `evidence_anchors` row, so the table never points at a missing object. Keys include the head hash, so a retry after a crash is idempotent.
- **Verification:** `GET /evidence-anchors/verify` fetches each anchor, compares its SHA-256 with the stored one, checks the link to the previous anchor, and compares the anchored hash with the hash **now** at that sequence number. Statuses: `consistent`, `tampered`, `rows_missing`, `anchor_modified`, `anchor_missing`, `link_broken`.
- **Lock mode:** `COMPLIANCE` in production (nobody, including the account owner, can shorten retention), with at least 365 days. Startup refuses anything weaker in production. Dev and test use `GOVERNANCE` with one day, so they can be cleaned up.
- **Cadence:** worker job every `ANCHOR_INTERVAL_SECONDS` (default 300).

## Limits

- A rewrite made **after** an anchor is detected. A rewrite made **before** the first anchor of that chain is not. Anchor promptly.
- Open (non-terminal) run chains are anchored only once the run ends.
- Someone who controls both the database and the anchor bucket's account can still collude. Keep the bucket in a separate account with separate credentials in production.
