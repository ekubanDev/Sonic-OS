import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { ThrottlerException } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { AppError, ErrorCode } from './errors';

interface ErrorBody {
  statusCode: number;
  error: ErrorCode;
  message: string | string[];
  requestId?: string;
}

const STATUS_CODES: Partial<Record<number, ErrorCode>> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHENTICATED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  429: 'RATE_LIMITED',
};

/**
 * Normalises every error into one response shape and guarantees that
 * unexpected errors (DB failures, bugs) never leak stack traces, SQL or
 * internal identifiers to clients. Details are logged server-side with the
 * request id so support can correlate.
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('ExceptionFilter');

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const req = ctx.getRequest<Request>();
    const res = ctx.getResponse<Response>();
    const requestId = (req as Request & { id?: string }).id;

    let body: ErrorBody;
    if (exception instanceof AppError) {
      body = { statusCode: exception.getStatus(), error: exception.code, message: exception.message, requestId };
    } else if (exception instanceof ThrottlerException) {
      body = { statusCode: 429, error: 'RATE_LIMITED', message: 'Too many requests, please try again later', requestId };
    } else if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const response = exception.getResponse() as string | { message?: string | string[] };
      const message = typeof response === 'string' ? response : response.message ?? exception.message;
      const isValidation = status === 400 && Array.isArray(message);
      body = {
        statusCode: status,
        error: isValidation ? 'VALIDATION_FAILED' : STATUS_CODES[status] ?? (status >= 500 ? 'INTERNAL_ERROR' : 'BAD_REQUEST'),
        message,
        requestId,
      };
    } else {
      this.logger.error({ err: exception, requestId }, 'Unhandled exception');
      body = { statusCode: HttpStatus.INTERNAL_SERVER_ERROR, error: 'INTERNAL_ERROR', message: 'Internal server error', requestId };
    }
    res.status(body.statusCode).json(body);
  }
}
