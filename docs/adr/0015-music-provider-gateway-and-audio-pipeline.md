# ADR-0015: Music provider gateway, provider research and the audio pipeline

- **Status:** Accepted (Module 04, stage 2)

## Provider research (read from official documentation on 2026-11-25)

Only facts the official pages state are recorded. "Not stated" means the page does not say, and the gateway treats it as unknown.

| | ElevenLabs Music | Google Lyria 2 (`lyria-002`, Vertex AI) |
|---|---|---|
| Endpoint | `POST https://api.elevenlabs.io/v1/music` ([compose reference](https://elevenlabs.io/docs/api-reference/music/compose)) | `POST …/publishers/google/models/lyria-002:predict` ([generate music](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/music/generate-music)) |
| Completion | Response is "the generated audio file" (synchronous return implied; not stated explicitly) | "The response will directly contain the audio data" (synchronous) |
| Duration | 3–600 s per the reference page; 3 s–5 min per the [capabilities page](https://elevenlabs.io/docs/overview/capabilities/music). The two pages disagree. | 32.8 s per clip, up to 4 clips per prompt |
| Vocals and lyrics | `prompt` or a `composition_plan`; `force_instrumental` option | Instrumental only. Vocals, lyrics and song generation are listed as "Not supported". |
| Output format | MP3 and PCM family per the reference enum; the capabilities page also says WAV. The two pages disagree. | 48 kHz WAV |
| Stems | Not stated on these pages | Not stated |
| Cost or usage in the response | Not stated | Not stated |
| Spend limit parameter | None stated | None stated |
| Idempotency key | Not stated | Not stated |
| Rate limits | Not stated | "10 … per minute" per region per base model (as written on the page) |
| Seed | Yes (`seed`; "exact reproducibility is not guaranteed") | Yes (`seed`, mutually exclusive with `sample_count`) |
| Watermarking | `sign_with_c2pa` (MP3 only, off by default); SynthID not stated | "Audio watermarking: Not supported" on the model page (SynthID is not mentioned there) |
| Commercial use | Capabilities page says "cleared for nearly all commercial uses" and points to the separate [music terms](https://elevenlabs.io/music-terms) (not read); v1 terms were archived on 21 Nov 2025 | Not stated on these pages |
| Voice cloning or likeness | Not stated | Not stated |
| Pricing | Not stated on these pages | Refers to the Vertex AI pricing page (not read) |

[Suno](https://www.digitalmusicnews.com/2026/07/03/suno-is-opening-an-api-partner-program/) has no official public API (a partner program is only being explored), and its commercial rights are in active litigation. Third-party wrappers are unofficial and probably breach its terms. It is excluded.

## Consequences for the gateway

1. **Completion is not always asynchronous.** Both documented providers return audio in the response. `submit()` can therefore return a finished state, and the caller must persist the artifacts immediately: the provider has already charged for output that would be lost if the worker crashed before saving it.
2. **No provider documents idempotency, a spend cap or cost reporting.** Capabilities declare `idempotency`, `spendLimit.maxCostEnforced` and `costReporting` explicitly. For both documented providers a plan would be `unbounded_by_provider` (the only bounds are duration and number of clips), so a human must accept the exposure (ADR-0014). Costs are recorded as SONIC estimates, labelled as estimates, until a provider reports them.
3. **Capabilities are declared, never assumed.** Stems, vocals, lyrics, seeds, voice modes, retention, training use and watermarking are fields. Commercial use is `permitted`, `restricted`, `prohibited` or `unknown`, with a source URL and verification date. `unknown` is restrictive.
4. **Failover must not weaken any term.** A candidate qualifies only if it is at least as good on commercial use, retention, training, watermarking, spend-cap enforcement, stems and voice capabilities, and has the same real or simulated nature. Anything unproven counts as weaker.
5. **No real adapter yet.** An adapter needs an account and a key from the workspace owner, the provider's current terms read in full, and a decision on exposure. Until then `MUSIC_PROVIDERS` accepts only `simulated`, and an unknown key stops the application at startup rather than falling back to the simulation. The first candidate to build is ElevenLabs (it can return vocals), after its terms are read.

## Simulated provider

Deterministic synthetic tones, labelled as simulated in its capabilities, in a metadata chunk inside every WAV file, and in every record derived from it (`simulated` columns). It can model synchronous and polled completion, every failure class, a missing idempotency key, missing cost reporting, an unenforced spend cap, duplicate callbacks, late cancellation and delivered stems. It is for building and testing the workflow. It is not music generation.

## Audio pipeline

- **Tools:** ffmpeg and ffprobe, installed on the host (8.1.1 verified). `FFMPEG_PATH`, `FFPROBE_PATH`, `AUDIO_PROCESS_TIMEOUT_SECONDS`, `AUDIO_MAX_INPUT_BYTES`. There is no Docker image for the API or worker in this repository yet, so the requirement is documented, not packaged.
- **Untrusted input:** provider output is untrusted. Tools run via `execFile` (no shell) with `-protocol_whitelist file` and `-format_whitelist` limited to audio containers. A playlist or concat script disguised as audio, which points at a network URL or a local path, is refused ("Format not on whitelist"). This was verified against crafted files. A wall-clock timeout kills the process, output is bounded, and oversized files are refused before any process starts.
- **Measurements:** format, duration, sample rate, channels, integrated loudness (EBU R128), loudness range, true peak, sample peak, clipping, leading/trailing/total silence, a waveform summary, and a recomputed checksum. Clipping is a heuristic (samples at the file's peak when that peak reaches full scale) and is documented as such. A silent file reports loudness as "not measurable", never a number.
- **Non-destructive processing:** every result is a new asset stored through `MediaService.ingestBytes`, which uses the same quarantine, size, SHA-256 and type verification as a browser upload. The source version is only read. Results are checked before they are stored (a master that misses its loudness target is a failed job, not an asset) and re-read afterwards to prove the stored bytes match.
- **Mix parameters** are a closed, range-checked set (gain, high-pass, low-pass, fades, trim silence). **Mastering and conversion profiles** are a fixed catalogue (streaming −14 LUFS, quiet −16, broadcast −23, WAV 16-bit, FLAC, MP3 320).
- **Idempotent and resumable:** the same source and parameters return the existing record. Transient problems (timeout, storage outage) are rethrown for the workflow to retry and leave the record `running`. Only deterministic problems mark a job `failed`.
- **Stems:** only provider-delivered stems can be recorded. No source-separation tool is installed, so SONIC does not derive stems. The schema allows `derived_by_separation` for a future tool, which must be named.
- **Technical quality checks** (`technical-checks/1.0.0`) are pure functions of measurements and stated thresholds. They are kept separate from AI artistic assessments (ADR-0014).
