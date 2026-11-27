# ADR-0019: Rights and provenance of produced audio

Status: accepted (Module 04, Stage 6)

## Decision
- Every generated output gets a `generation_provenance` record linked to a `model_license_versions` row. SONIC records what the provider configuration *declares*: `commercial_use` is `unknown` unless verified, `output_ownership` is always `unclear`. A person may record a verified licence later.
- Processing history (mix, master, delivery formats, tool versions, result checksums) is stored in provenance `parameters.processing`. Processed copies are new assets with derived provenance (`sonic-audio-pipeline`); originals are never overwritten.
- Catalogue registration copies provenance onto the recording, adds per-agent provenance on the work (marked simulated when the runtime was the fake runtime), and records `ai_generated` contributions only when the workspace already has an `is_self` rights holder. SONIC never invents a holder.
- Before registering, the workflow re-checks rights (open disputes on output assets, voice consent still valid). If something changed, nothing is registered and the job returns to `needs_revision`.
- Clearance policy 1.1.0: `simulated_output` BLOCKs; `ai_authorship_uncertain` REVIEWs when no human authorship contribution is recorded. AI authorship and copyright are jurisdiction-dependent and need legal review.

## Consequences
A simulated production can never be cleared. A real one needs verified provider terms, recorded human contribution and a human `approve` on the current clearance.
