import { HttpException, HttpStatus } from '@nestjs/common';

/**
 * Stable, machine-readable error codes returned in `error`. Clients branch on
 * these, never on human-readable messages.
 */
export type ErrorCode =
  | 'BAD_REQUEST'
  | 'VALIDATION_FAILED'
  | 'UNAUTHENTICATED'
  | 'INVALID_CREDENTIALS'
  | 'EMAIL_NOT_VERIFIED'
  | 'ACCOUNT_DISABLED'
  | 'SESSION_EXPIRED'
  | 'INVALID_TOKEN'
  | 'CSRF_HEADER_MISSING'
  | 'TENANT_REQUIRED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'RATE_LIMITED'
  | 'INTERNAL_ERROR';

export class AppError extends HttpException {
  constructor(status: HttpStatus, readonly code: ErrorCode, message: string) {
    super({ error: code, message }, status);
  }
}

export const Errors = {
  unauthenticated: (msg = 'Authentication required') => new AppError(HttpStatus.UNAUTHORIZED, 'UNAUTHENTICATED', msg),
  invalidCredentials: () => new AppError(HttpStatus.UNAUTHORIZED, 'INVALID_CREDENTIALS', 'Invalid email or password'),
  sessionExpired: () => new AppError(HttpStatus.UNAUTHORIZED, 'SESSION_EXPIRED', 'Session expired, please sign in again'),
  invalidToken: (msg = 'This link is invalid or has expired') => new AppError(HttpStatus.BAD_REQUEST, 'INVALID_TOKEN', msg),
  forbidden: (msg = 'You do not have permission to perform this action') => new AppError(HttpStatus.FORBIDDEN, 'FORBIDDEN', msg),
  tenantRequired: () => new AppError(HttpStatus.FORBIDDEN, 'TENANT_REQUIRED', 'Select a workspace first'),
  notFound: (what = 'Resource') => new AppError(HttpStatus.NOT_FOUND, 'NOT_FOUND', `${what} not found`),
  conflict: (msg: string) => new AppError(HttpStatus.CONFLICT, 'CONFLICT', msg),
  badRequest: (msg: string) => new AppError(HttpStatus.BAD_REQUEST, 'BAD_REQUEST', msg),
};
