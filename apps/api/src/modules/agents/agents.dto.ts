import { Transform } from 'class-transformer';
import { IsIn, IsNumber, IsObject, IsOptional, IsString, Length, Matches, Max, MaxLength, Min } from 'class-validator';

const Trim = (): PropertyDecorator => Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));

export class CreateAgentRunDto {
  /** Defaults to the Overseer (objective → plan → delegation). */
  @IsOptional()
  @Matches(/^[a-z][a-z0-9_]{1,39}$/)
  agentKey?: string;

  @Trim()
  @IsString()
  @Length(1, 4000)
  objective!: string;

  /** Optional structured context for single-agent runs (validated against the agent's input schema). */
  @IsOptional()
  @IsObject()
  context?: Record<string, unknown>;
}

export class ApprovalDecisionDto {
  @IsIn(['approved', 'rejected'])
  decision!: 'approved' | 'rejected';

  @IsOptional()
  @Trim()
  @IsString()
  @MaxLength(1000)
  comment?: string;
}

/** Dollar amounts in the API; stored as integer micro-dollars. */
export class UpdateBudgetDto {
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1_000_000)
  monthlyLimitUsd!: number;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1_000_000)
  perRunLimitUsd!: number;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1_000_000)
  approvalThresholdUsd!: number;
}

export const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.:-]{8,200}$/;
