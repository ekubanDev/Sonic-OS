/** Module 03 API contract types — mirror apps/api catalogue/rights endpoints (see docs/api/catalogue-rights.md). */

export interface Artist { id: string; name: string; artistType: 'human' | 'virtual' | 'hybrid'; status: string; bio: string | null; createdAt: string; updatedAt: string }
export interface PersonaReference { id: string; referenceKind: string; mediaAssetVersionId: string | null; authorizationStatus: string; consentRecordId: string | null; description: string | null }
export interface Persona { id: string; version: number; displayName: string; personaSummary: string; identityGuidelines: Record<string, unknown>; status: string; createdAt: string; references: PersonaReference[] }
export interface ArtistDetail extends Artist { personas: Persona[] }

export interface Work { id: string; title: string; iswc: string | null; language: string | null; status: string; createdAt: string; updatedAt: string }
export interface Recording { id: string; title: string; isrc: string | null; status: string; workId: string | null; artistId: string | null; workTitle: string | null; artistName: string | null; createdAt: string; updatedAt: string }
export interface RecordingDetail extends Recording {
  versions: { id: string; version: number; versionKind: string; durationMs: number | null; notes: string | null; mediaAssetVersionId: string | null; createdAt: string }[];
  assets: { id: string; name: string; assetKind: string; status: string }[];
}
export interface Video { id: string; title: string; videoKind: string; status: string; recordingId: string | null; artistId: string | null }

export interface AssetVersion { id: string; version: number; status: string; sizeBytes: string; sha256: string; mimeType: string | null; originalFilename: string | null; verifiedAt: string | null; rejectionReason: string | null; createdAt: string }
export interface Asset { id: string; name: string; assetKind: string; status: string; workId: string | null; recordingId: string | null; audiovisualWorkId: string | null; artistId: string | null; createdAt: string }
export interface AssetDetail extends Asset { versions: AssetVersion[] }
export interface UploadAuthorization { uploadId: string; versionId: string; version: number; upload: { url: string; method: 'PUT'; headers: Record<string, string>; expiresAt: string }; replayed: boolean }

export type SubjectKind = 'work' | 'recording' | 'audiovisual' | 'asset' | 'artist';
export type ClearanceOutcome = 'ELIGIBLE' | 'NEEDS_REVIEW' | 'BLOCKED';
export interface Finding { code: string; severity: 'BLOCK' | 'REVIEW' | 'INFO'; message: string; refs?: string[] }
export interface IntendedUse { uses: string[]; territories: string[]; from: string; to: string | null; commercial: boolean }
export interface Clearance {
  id: string; subjectId: string; outcome: ClearanceOutcome; policyVersion: string; status: 'current' | 'stale' | 'superseded'; subjectRevision: string;
  intendedUse: IntendedUse; findings: Finding[]; explanation: string; evidenceFingerprint: string; createdAt: string;
  latestReview: { decision: string; comment: string | null; reviewedBy: string; reviewedByName: string | null; createdAt: string } | null;
  /** True only if a human approved THIS current, non-blocked clearance. */
  humanApproved: boolean;
}
export interface QueuedClearance extends Clearance { subjectTitle: string; subjectKind: string }

export interface Holder { id: string; holderType: string; legalName: string; displayName: string | null; email?: string | null; country: string | null; status: string; isSelf: boolean }
export interface Claim { id: string; rightType: string; holderId: string; holderName: string; shareBp: number; basis: string; status: string; territories: string[] | null; effectiveFrom: string | null; effectiveTo: string | null; verifiedAt: string | null }
export interface Contribution { id: string; holderId: string; holderName: string; role: string; creationMode: string; description: string | null; status: string }
export interface Dispute { id: string; subjectId?: string; rightType: string | null; reason: string; status: string; resolution: string | null; openedAt: string; resolvedAt: string | null }
export interface EvidenceItem { id: string; seq: number; evidenceKind: string; title: string; documentDate: string | null; createdAt: string; contentSha256: string }
export interface Provenance {
  id: string; provider: string; modelName: string; modelVersion: string | null; generatedAt: string; humanInvolvement: string; sourceInputs: unknown; parameters: unknown; fingerprint: string; agentRunId: string | null;
  licenseId: string | null; licenseName: string | null; commercialUse: string | null; outputOwnership: string | null;
}
export interface SubjectSummary {
  id: string; kind: SubjectKind; rightsRevision: string; title: string;
  claims: Claim[]; contributions: Contribution[]; grants: { id: string; rightType: string; usageScope: string | null; exclusive: boolean; status: string; validFrom: string | null; validTo: string | null }[];
  evidence: EvidenceItem[]; disputes: Dispute[]; samples: { id: string; declarationKind: string; sourceTitle: string; sourceArtist: string | null; status: string }[];
  splits: { id: string; version: number; splitKind: string; status: string; allocations: { holderId: string; holderName: string; group: string; shareBp: number }[] }[];
  provenance: Provenance[]; consents: { id: string; consentKind: string; status: string; aiSynthesisPermitted: boolean; aiTrainingPermitted: boolean }[];
}

export interface OriginalityResult { id: string; method: string; methodVersion: string; referenceCorpusLabel: string; score: string | null; finding: string; summary: string; details: Record<string, unknown> }
export interface OriginalityAssessment { id: string; subjectId: string; status: string; stale: boolean; summary: { disclaimer?: string } & Record<string, unknown>; createdAt: string; results?: OriginalityResult[] }
export interface AgentAdvice { runId: string; status: string; createdAt: string; advice?: unknown; invalidReferences?: string[]; disagreesWithPolicy?: boolean; needsHumanAttention?: boolean }
