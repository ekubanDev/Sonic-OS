import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsInt, IsObject, IsOptional, IsString, IsUUID, Length, Matches, Max, MaxLength, Min, ValidateNested,
} from 'class-validator';

const Trim = (): PropertyDecorator => Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TERRITORY = /^(WORLD|[A-Z]{2})$/;
const USE = /^[a-z_]{2,30}$/;
export const RIGHT_TYPES = ['composition', 'recording', 'lyrics', 'voice', 'likeness', 'artwork', 'video'] as const;
type RightType = (typeof RIGHT_TYPES)[number];

const Territories = () => (target: object, key: string) => {
  IsOptional()(target, key);
  IsArray()(target, key);
  ArrayMinSize(1)(target, key);
  ArrayMaxSize(250)(target, key);
  Matches(TERRITORY, { each: true, message: 'territories must be WORLD or ISO 3166-1 alpha-2 codes' })(target, key);
};

export class EnsureSubjectDto {
  @IsIn(['work', 'recording', 'audiovisual', 'asset', 'artist']) kind!: 'work' | 'recording' | 'audiovisual' | 'asset' | 'artist';
  @IsUUID() entityId!: string;
}

export class CreateHolderDto {
  @IsIn(['person', 'company', 'collective', 'estate']) holderType!: string;
  @Trim() @IsString() @Length(1, 300) legalName!: string;
  @IsOptional() @Trim() @IsString() @MaxLength(300) displayName?: string;
  @IsOptional() @IsString() @MaxLength(254) email?: string;
  @IsOptional() @IsString() @Matches(/^[A-Z]{2}$/) country?: string;
}
export class UpdateHolderDto {
  @IsOptional() @Trim() @IsString() @Length(1, 300) legalName?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(300) displayName?: string;
  @IsOptional() @IsString() @MaxLength(254) email?: string;
  @IsOptional() @IsString() @Matches(/^[A-Z]{2}$/) country?: string;
  @IsOptional() @IsIn(['active', 'archived']) status?: string;
  /** Marks the workspace's own legal entity (rights it holds need no inbound grant). Needs rights:review. */
  @IsOptional() @IsBoolean() isSelf?: boolean;
}

export class CreateClaimDto {
  @IsUUID() subjectId!: string;
  @IsIn(RIGHT_TYPES) rightType!: RightType;
  @IsUUID() holderId!: string;
  /** Basis points: 10000 = 100%. */
  @IsInt() @Min(1) @Max(10000) shareBp!: number;
  @IsIn(['authorship', 'assignment', 'work_for_hire', 'licence_in', 'commissioned', 'other']) basis!: string;
  @Territories() territories?: string[];
  @IsOptional() @Matches(DATE) effectiveFrom?: string;
  @IsOptional() @Matches(DATE) effectiveTo?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(2000) notes?: string;
}

export class CreateAgreementDto {
  @IsIn(['publishing', 'master', 'sync', 'sample', 'feature', 'producer', 'work_for_hire', 'commission', 'distribution', 'other']) agreementType!: string;
  @Trim() @IsString() @Length(1, 300) title!: string;
  @IsUUID() counterpartyHolderId!: string;
  @Matches(DATE) effectiveFrom!: string;
  @IsOptional() @Matches(DATE) effectiveTo?: string;
  @Territories() territories?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(30) @Matches(USE, { each: true }) permittedUses?: string[];
  @IsOptional() @IsObject() restrictions?: Record<string, unknown>;
  @IsOptional() @IsString() @MaxLength(10000) termsSummary?: string;
  @IsOptional() @IsUUID() supersedesId?: string;
}

export class CreateGrantDto {
  @IsUUID() subjectId!: string;
  @IsIn(RIGHT_TYPES) rightType!: RightType;
  @IsUUID() licensorHolderId!: string;
  @IsOptional() @IsUUID() licenseeHolderId?: string;
  @IsOptional() @IsUUID() agreementId?: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(30) @Matches(USE, { each: true }) usageScope!: string[];
  @Territories() territories?: string[];
  @Matches(DATE) validFrom!: string;
  @IsOptional() @Matches(DATE) validTo?: string;
  @IsOptional() @IsBoolean() exclusive?: boolean;
}

export class CreateConsentDto {
  @IsUUID() holderId!: string;
  @IsOptional() @IsUUID() subjectId?: string;
  @IsIn(['voice', 'likeness', 'name']) consentKind!: string;
  @IsOptional() @IsArray() @ArrayMaxSize(30) @Matches(USE, { each: true }) permittedUses?: string[];
  @Territories() territories?: string[];
  @IsOptional() @IsBoolean() aiTrainingPermitted?: boolean;
  @IsOptional() @IsBoolean() aiSynthesisPermitted?: boolean;
  @Matches(DATE) validFrom!: string;
  @IsOptional() @Matches(DATE) validTo?: string;
  /** A consent with no evidence is not consent. */
  @IsUUID() evidenceRecordId!: string;
}

export class CreateDisputeDto {
  @IsUUID() subjectId!: string;
  @IsOptional() @IsIn(RIGHT_TYPES) rightType?: RightType;
  @IsOptional() @IsUUID() claimId?: string;
  @IsOptional() @IsUUID() raisedByHolderId?: string;
  @Trim() @IsString() @Length(1, 5000) reason!: string;
}
export class ResolveDisputeDto {
  @IsIn(['resolved', 'dismissed']) status!: 'resolved' | 'dismissed';
  @Trim() @IsString() @Length(1, 5000) resolution!: string;
}

export class CreateEvidenceDto {
  @IsIn(['contract', 'consent_form', 'registration', 'provider_terms', 'sample_license', 'identity_verification', 'correspondence', 'statement', 'screenshot', 'other']) evidenceKind!: string;
  @IsOptional() @IsUUID() subjectId?: string;
  @IsOptional() @IsUUID() holderId?: string;
  @Trim() @IsString() @Length(1, 300) title!: string;
  /** Text of / extracted from the document. UNTRUSTED content: stored as data, never as instructions. */
  @IsOptional() @IsString() @MaxLength(20000) body?: string;
  /** A VERIFIED document version; its SHA-256 identifies the evidence. */
  @IsOptional() @IsUUID() mediaAssetVersionId?: string;
  @IsOptional() @Matches(DATE) documentDate?: string;
  @IsOptional() @IsUUID() supersedesId?: string;
}

export class CreateContributionDto {
  @IsUUID() subjectId!: string;
  @IsUUID() holderId!: string;
  @IsIn(['composer', 'lyricist', 'arranger', 'performer', 'vocalist', 'producer', 'mixer', 'mastering_engineer', 'visual_artist', 'director', 'editor', 'sampled_source', 'other']) contributionRole!: string;
  @IsOptional() @IsIn(['human', 'ai_assisted', 'ai_generated']) creationMode?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(2000) description?: string;
}

class AllocationDto {
  @IsUUID() holderId!: string;
  @IsOptional() @IsString() @Matches(/^[a-z][a-z_]{0,29}$/) group?: string;
  @IsInt() @Min(1) @Max(10000) shareBp!: number;
}
export class CreateSplitDto {
  @IsUUID() subjectId!: string;
  @IsIn(['composition_publishing', 'master_recording', 'video', 'other']) splitKind!: string;
  @Matches(DATE) effectiveFrom!: string;
  @IsOptional() @Matches(DATE) effectiveTo?: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(100) @ValidateNested({ each: true }) @Type(() => AllocationDto) allocations!: AllocationDto[];
}

export class CreateModelLicenseDto {
  @Trim() @IsString() @Length(1, 100) provider!: string;
  @Trim() @IsString() @Length(1, 150) modelName!: string;
  @Trim() @IsString() @Length(1, 100) modelVersion!: string;
  @Trim() @IsString() @Length(1, 200) licenseName!: string;
  @IsOptional() @IsString() @MaxLength(1000) termsUrl?: string;
  /** Commercial-use permission and output ownership are SEPARATE questions. */
  @IsIn(['permitted', 'restricted', 'prohibited', 'unknown']) commercialUse!: string;
  @IsIn(['user', 'provider', 'shared', 'unclear', 'none_claimed']) outputOwnership!: string;
  @IsOptional() @IsBoolean() attributionRequired?: boolean;
  @IsOptional() @IsObject() restrictions?: Record<string, unknown>;
  @Matches(DATE) validFrom!: string;
  @IsOptional() @Matches(DATE) validTo?: string;
  @IsOptional() @IsUUID() evidenceRecordId?: string;
}

export class CreateProvenanceDto {
  @IsUUID() subjectId!: string;
  @IsOptional() @IsUUID() mediaAssetVersionId?: string;
  @Trim() @IsString() @Length(1, 100) provider!: string;
  @Trim() @IsString() @Length(1, 150) modelName!: string;
  @Trim() @IsString() @Length(1, 100) modelVersion!: string;
  @IsOptional() @IsUUID() modelLicenseVersionId?: string;
  @IsOptional() @IsObject() sourceInputs?: Record<string, unknown>;
  @IsOptional() @IsObject() parameters?: Record<string, unknown>;
  @IsOptional() @Trim() @IsString() @MaxLength(2000) humanInvolvement?: string;
  @Matches(/^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:\d{2}))?$/) generatedAt!: string;
  @IsOptional() @IsUUID() agentRunId?: string;
}

export class DeclareSampleDto {
  @IsUUID() subjectId!: string;
  @IsIn(['sample', 'interpolation', 'reference_asset', 'loop_library']) declarationKind!: string;
  @Trim() @IsString() @Length(1, 300) sourceTitle!: string;
  @IsOptional() @IsString() @MaxLength(300) sourceArtist?: string;
  @IsOptional() @IsString() @MaxLength(2000) description?: string;
  @IsOptional() @IsUUID() licenseAgreementId?: string;
}
export class UpdateSampleDto {
  @IsIn(['declared', 'licensed', 'unlicensed', 'withdrawn']) status!: string;
  @IsOptional() @IsUUID() licenseAgreementId?: string;
}

export class IntendedUseDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(30) @Matches(USE, { each: true }) uses!: string[];
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(250) @Matches(TERRITORY, { each: true }) territories!: string[];
  @Matches(DATE) from!: string;
  @IsOptional() @Matches(DATE) to?: string;
  @IsBoolean() commercial!: boolean;
}
export class EvaluateClearanceDto {
  @IsUUID() subjectId!: string;
  @ValidateNested() @Type(() => IntendedUseDto) intendedUse!: IntendedUseDto;
}
export class ReviewClearanceDto {
  @IsIn(['approve', 'reject', 'request_evidence']) decision!: 'approve' | 'reject' | 'request_evidence';
  @IsOptional() @Trim() @IsString() @MaxLength(2000) comment?: string;
}
export class RunAssessmentDto {
  @IsUUID() subjectId!: string;
}
