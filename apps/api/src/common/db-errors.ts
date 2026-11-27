import { HttpStatus } from '@nestjs/common';
import { AppError, Errors } from './errors';
import { PgError } from '../database/database.service';

/** Database rules that carry a message safe and useful to show the caller (raised by our own triggers/constraints). */
const BUSINESS_RULES = new Set([
  'claims_over_allocated', 'exclusive_grant_conflict', 'split_group_not_100', 'split_set_empty', 'split_set_transition', 'split_set_not_draft',
  'split_sets_no_overlap', 'evidence_not_duplicated', 'evidence_document_not_verified', 'asset_not_verified', 'release_not_draft',
  'release_transition_forbidden', 'production_transition_forbidden', 'production_plan_required', 'production_approval_required', 'production_outputs_required', 'production_rights_review_required', 'production_wrong_stage', 'production_separation_of_duties', 'unbounded_exposure_not_acknowledged', 'plan_exposure_exceeded', 'request_matches_plan', 'voice_consent_invalid', 'voice_consent_required', 'job_exposure_cap_exceeded', 'production_reason_required', 'remediation_note_required', 'remediation_not_open', 'commercial_gate_blocked', 'release_not_in_review', 'cannot_approve_blocked', 'clearance_not_current', 'terminal_state_immutable', 'tenant_requires_owner',
]);

/**
 * Translates PostgreSQL integrity errors into stable API errors without leaking
 * schema details. Composite tenant FKs make a cross-tenant reference look
 * exactly like a missing one (404): existence in another tenant is never revealed.
 */
export function mapDbError(e: unknown): never {
  if (e instanceof AppError) throw e;
  if (PgError.isForeignKeyViolation(e)) throw Errors.notFound('Referenced item');
  if (PgError.isUniqueViolation(e)) {
    const c = PgError.constraint(e);
    throw Errors.conflict(c === 'evidence_not_duplicated' ? 'This document is already recorded as evidence for this item' : 'A record with these details already exists');
  }
  if (PgError.isCheckViolation(e)) {
    const c = PgError.constraint(e);
    if (c && BUSINESS_RULES.has(c)) throw Errors.conflict((e as Error).message);
    throw Errors.badRequest('The data violates a validation rule');
  }
  const code = (e as { code?: string }).code;
  if (code === '23P01') throw Errors.conflict('This overlaps an existing active record');          // exclusion_violation
  if (code === '42501') throw Errors.forbidden('You do not have permission to perform this action');
  throw e;
}

export const unprocessable = (msg: string) => new AppError(HttpStatus.UNPROCESSABLE_ENTITY, 'VALIDATION_FAILED', msg);
