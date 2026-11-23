# ADR-0010: Provider-independent media storage with quarantine and server-side verification

- **Status:** Accepted (Module 03)

## Decisions

- **Port and adapters.** Business code uses the `ObjectStore` port. The S3 adapter works with MinIO, AWS S3 and any S3-compatible store. A fake adapter with failure injection serves unit tests. `STORAGE_PROVIDER=fake` is refused in production.
- **Keys are tenant-scoped.** A database CHECK requires `quarantine/t/<tenant>/…` or `assets/t/<tenant>/…`. Clients never choose keys.
- **Presigned upload.** `POST /catalogue/assets/:id/uploads` returns a PUT URL signed for one key, one content type, one length and one `x-amz-checksum-sha256` value. The header is made unhoistable so the store enforces it. MinIO ignores a checksum placed in the query string, so we verified header enforcement against real MinIO.
- **Quarantine, then verify.** Uploads land under `quarantine/`. `POST …/uploads/:uploadId/complete` makes the **server** read the object and check size, SHA-256 and sniffed file type against the per-kind policy (`media-policy.ts`). Only then is the object copied to `assets/…`, and the version becomes `verified`. A mismatch rejects the version. The client's claims are never trusted.
- **Immutability.** Asset version content is immutable. A change is a new version. Evidence can only reference verified versions.
- **Cleanup.** A lifecycle rule expires `quarantine/` after one day. A worker job (`media_list_abandoned_uploads()`, a definer function for the tenant-less worker) removes abandoned uploads and their rows.
- **Downloads** are short-lived presigned GETs, authorised by `media:download` and audited.

## Consequences

Large uploads go straight to storage, not through the API. Verification reads the object once, so very large files cost one extra read.
