import { Transform } from 'class-transformer';
import { IsBoolean, IsIn, IsNumber, IsObject, IsOptional, IsString, IsUUID, Length, Max, MaxLength, Min } from 'class-validator';

const Trim = () => Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));

export class CreateProductionJobDto {
  @Trim() @IsString() @Length(1, 300) title!: string;
  @Trim() @IsString() @Length(1, 5000) objective!: string;
  @IsOptional() @IsUUID() artistId?: string;
  /** The most this job may cost, in US dollars (provider spend). A plan above it cannot be stored. */
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) @Max(10_000) maxExposureUsd!: number;
  /** Optional human-written structured brief. If omitted, the A&R Director writes one when production starts. */
  @IsOptional() @IsObject() brief?: Record<string, unknown>;
}

export class StartProductionDto {
  /** For a job that needs revision: what to change. Passed to the creative agents as revision notes. */
  @IsOptional() @Trim() @IsString() @MaxLength(4000) revisionNotes?: string;
}

export class ProductionDecisionDto {
  @IsIn(['plan', 'final']) kind!: 'plan' | 'final';
  @IsIn(['approved', 'rejected']) decision!: 'approved' | 'rejected';
  @IsOptional() @Trim() @IsString() @MaxLength(2000) comment?: string;
  /** Required to approve a plan whose provider cannot cap spending: the approver accepts that exposure explicitly. */
  @IsOptional() @IsBoolean() acknowledgeUnboundedExposure?: boolean;
}

export class CancelProductionDto {
  @Trim() @IsString() @Length(1, 500) reason!: string;
}

export class SelectOutputDto {
  @IsBoolean() selected!: boolean;
}
