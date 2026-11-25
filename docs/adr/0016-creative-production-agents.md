# ADR-0016: Creative production agents

- **Status:** Accepted (Module 04, stage 3)

## Decisions

**Agents return JSON; SONIC acts.** The Lyricist, Composer, Vocal Director and Audio Producer have only read tools. They cannot save lyrics, create a generation request, spend money or approve anything. SONIC stores what they return, after validation (migration 023).

| Agent | Version | Produces | Tools (all read-only) |
|---|---|---|---|
| A&R Director | 1.1.0 | The Module 02 artist concept, plus an **optional** structured `productionBrief` in `production_brief` mode | `projects.list`, `projects.create_draft` (inherited, human-approved), `catalogue.get_artist_persona` |
| Lyricist | 1.0.0 | Title, language, sections, up to 2 alternates, themes, originality notes, limitations | `production.get_job`, `production.get_lyrics`, `catalogue.get_artist_persona` |
| Composer | 1.0.0 | Tempo, key, rhythm and cultural influences, instrumentation, structure, harmony, a generator prompt, duration | `production.get_job`, `production.get_lyrics`, `catalogue.get_artist_persona` |
| Vocal Director | 1.0.0 (new) | Vocal presence, voice identity mode, characteristics, delivery, performance guidance | job, lyrics, composition spec, `rights.list_voice_consents`, persona |
| Audio Producer | 1.0.0 | Generation strategy, mix, mastering profile, delivery formats, risks | job, composition spec, quality report |
| Rights Verifier | 1.1.0 | The same advisory assessment, now also for a **production job's** outputs and provenance | the five rights tools plus `production.get_job_provenance`, quality report, job, lyrics, voice consents |

Earlier versions stay as history. A&R Director 1.1.0 only adds an optional field, so Module 02 flows are unchanged. The Rights Verifier's input is exactly one of `subjectId` or `productionJobId`.

**Tools run as the initiating user under RLS.** Another workspace's job is "not found". A tool the agent was not granted is denied, and a granted tool is still denied if the initiating user lacks its permission (a creator has no `rights:read`, so the Vocal Director cannot list voice consents for them). Every tool result containing text from people or agents is flagged untrusted and reaches the model only inside escaped `<untrusted_data>` blocks. A test confirms an injected closing tag cannot break out, and that an agent obeying the injected text still cannot create a project, authorize a release or approve a job.

**SONIC checks what a JSON Schema cannot** (`creative-output-checks.ts`). A violation gives the agent one repair attempt with the reason, then the task fails (the same mechanism as the provenance guard):
- **Originality hygiene.** Prompts, lyrics and delivery notes that ask to imitate a named artist or work, or contain links or e-mail addresses, are refused. This is a **heuristic screen, not proof of originality**: it cannot see copied lyrics or a resembling melody. Genre and tradition words ("Ghanaian highlife") are not flagged.
- **Voice policy.** `cloned_voice` is always refused (no cloning provider is integrated and none may be added without an ADR and sign-off). `persona_voice` needs a consent record id. The id is only a claim: the database checks it again when a generation request is stored (migration 022).
- **Processing limits.** The Audio Producer's mix must pass the same range checks as the mixer, and its profiles must be real mastering and conversion profiles. The Composer's duration may not exceed the provider maximum or ask for more music than its structure describes (a short excerpt of a longer structure is fine, because providers generate short clips).
- **Brief mode.** In `production_brief` mode the A&R Director must return the brief.

**No provider tool.** The Audio Producer is told what the configured provider can do through `context.providerLimits`, supplied by SONIC, rather than by a tool. It must not assume a capability that is not listed.

**Nothing claims originality.** The instructions forbid claiming originality or clearance. Lyric and composition outputs carry `originalityNotes` and `limitations` fields. They go through the Module 03 originality assessment and rights review like any other work.

## Consequences

Activating these agents turns on real model spend when `AGENT_RUNTIME=hermes`, within the existing per-task budgets (Lyricist and Composer 0.50 USD, others 0.30 USD) and approval thresholds. With the fake runtime, outputs are deterministic samples (a labelled demonstration, not creativity).
