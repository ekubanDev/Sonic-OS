import { Transform } from 'class-transformer';
import {
  IsIn, IsInt, IsISO8601, IsNumber, IsObject, IsOptional, IsString, IsUUID, Length, Matches, Max, MaxLength, Min,
} from 'class-validator';

const Trim = (): PropertyDecorator => Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));
export const ASSET_KINDS = ['audio', 'stem', 'video', 'image', 'lyrics', 'document', 'other'] as const;

export class CreateArtistDto {
  @Trim() @IsString() @Length(1, 200) name!: string;
  @IsIn(['human', 'virtual', 'hybrid']) artistType!: 'human' | 'virtual' | 'hybrid';
  @IsOptional() @Trim() @IsString() @MaxLength(5000) bio?: string;
}
export class UpdateArtistDto {
  @IsOptional() @Trim() @IsString() @Length(1, 200) name?: string;
  @IsOptional() @IsIn(['human', 'virtual', 'hybrid']) artistType?: 'human' | 'virtual' | 'hybrid';
  @IsOptional() @Trim() @IsString() @MaxLength(5000) bio?: string;
  @IsOptional() @IsIn(['active', 'archived']) status?: 'active' | 'archived';
}
export class CreatePersonaDto {
  @Trim() @IsString() @Length(1, 200) displayName!: string;
  @Trim() @IsString() @Length(1, 5000) personaSummary!: string;
  @IsOptional() @IsObject() identityGuidelines?: Record<string, unknown>;
}
export class UpdatePersonaDto { @IsIn(['draft', 'active', 'retired']) status!: 'draft' | 'active' | 'retired'; }
export class AddPersonaReferenceDto {
  @IsIn(['visual', 'vocal', 'likeness']) referenceKind!: 'visual' | 'vocal' | 'likeness';
  @IsUUID() mediaAssetVersionId!: string;
  @IsOptional() @Trim() @IsString() @MaxLength(1000) description?: string;
}

export class CreateWorkDto {
  @Trim() @IsString() @Length(1, 300) title!: string;
  @IsOptional() @IsString() @Matches(/^T-?\d{3}\.?\d{3}\.?\d{3}-?\d$/) iswc?: string;
  @IsOptional() @IsString() @Matches(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/) language?: string;
}
export class UpdateWorkDto {
  @IsOptional() @Trim() @IsString() @Length(1, 300) title?: string;
  @IsOptional() @IsString() @Matches(/^T-?\d{3}\.?\d{3}\.?\d{3}-?\d$/) iswc?: string;
  @IsOptional() @IsString() @Matches(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/) language?: string;
  @IsOptional() @IsIn(['draft', 'active', 'archived']) status?: 'draft' | 'active' | 'archived';
}
export class CreateCompositionVersionDto {
  @IsOptional() @IsString() @MaxLength(50000) lyrics?: string;
  @IsOptional() @IsString() @MaxLength(20) musicalKey?: string;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 1 }) @Min(1) @Max(399) tempoBpm?: number;
  @IsOptional() @Trim() @IsString() @MaxLength(5000) notes?: string;
}

export class CreateRecordingDto {
  @Trim() @IsString() @Length(1, 300) title!: string;
  @IsOptional() @IsUUID() workId?: string;
  @IsOptional() @IsUUID() artistId?: string;
  @IsOptional() @IsString() @Matches(/^[A-Z]{2}[A-Z0-9]{3}\d{7}$/) isrc?: string;
}
export class UpdateRecordingDto {
  @IsOptional() @Trim() @IsString() @Length(1, 300) title?: string;
  @IsOptional() @IsUUID() workId?: string;
  @IsOptional() @IsUUID() artistId?: string;
  @IsOptional() @IsString() @Matches(/^[A-Z]{2}[A-Z0-9]{3}\d{7}$/) isrc?: string;
  @IsOptional() @IsIn(['draft', 'active', 'archived']) status?: 'draft' | 'active' | 'archived';
}
export class CreateRecordingVersionDto {
  @IsIn(['demo', 'mix', 'master', 'alternate']) versionKind!: 'demo' | 'mix' | 'master' | 'alternate';
  @IsUUID() mediaAssetVersionId!: string;
  @IsOptional() @IsInt() @Min(1) durationMs?: number;
  @IsOptional() @Trim() @IsString() @MaxLength(2000) notes?: string;
}

export class CreateVideoDto {
  @Trim() @IsString() @Length(1, 300) title!: string;
  @IsIn(['music_video', 'lyric_video', 'visualizer', 'performance', 'other']) videoKind!: string;
  @IsOptional() @IsUUID() recordingId?: string;
  @IsOptional() @IsUUID() artistId?: string;
}
export class UpdateVideoDto {
  @IsOptional() @Trim() @IsString() @Length(1, 300) title?: string;
  @IsOptional() @IsIn(['music_video', 'lyric_video', 'visualizer', 'performance', 'other']) videoKind?: string;
  @IsOptional() @IsUUID() recordingId?: string;
  @IsOptional() @IsUUID() artistId?: string;
  @IsOptional() @IsIn(['draft', 'active', 'archived']) status?: 'draft' | 'active' | 'archived';
}

export class CreateAssetDto {
  @Trim() @IsString() @Length(1, 300) name!: string;
  @IsIn(ASSET_KINDS) assetKind!: (typeof ASSET_KINDS)[number];
  @IsOptional() @IsUUID() workId?: string;
  @IsOptional() @IsUUID() recordingId?: string;
  @IsOptional() @IsUUID() audiovisualWorkId?: string;
  @IsOptional() @IsUUID() artistId?: string;
}
export class AuthorizeUploadDto {
  @Trim() @IsString() @Length(1, 255) filename!: string;
  @IsString() @Matches(/^[a-z]+\/[A-Za-z0-9.+-]+(;.*)?$/) @MaxLength(120) mimeType!: string;
  @IsInt() @Min(1) sizeBytes!: number;
  @IsString() @Matches(/^[0-9a-f]{64}$/) sha256!: string;
}

export class CreateReleaseDto {
  @Trim() @IsString() @Length(1, 300) title!: string;
  @IsIn(['single', 'ep', 'album', 'compilation']) releaseType!: string;
  @IsOptional() @IsUUID() artistId?: string;
  @IsOptional() @IsISO8601({ strict: true }) plannedReleaseDate?: string;
}
export class UpdateReleaseDto {
  @IsOptional() @Trim() @IsString() @Length(1, 300) title?: string;
  @IsOptional() @IsIn(['single', 'ep', 'album', 'compilation']) releaseType?: string;
  @IsOptional() @IsUUID() artistId?: string;
  @IsOptional() @IsISO8601({ strict: true }) plannedReleaseDate?: string;
  @IsOptional() @IsIn(['draft', 'archived']) status?: 'draft' | 'archived';
}
export class AddTrackDto {
  @IsUUID() recordingId!: string;
  @IsInt() @Min(1) @Max(500) position!: number;
}

export class ResolveRemediationDto {
  /** What was done downstream (for example "Taken down from X on <date>"). Recorded as the human's attestation. */
  @Trim() @IsString() @Length(10, 2000) note!: string;
}
