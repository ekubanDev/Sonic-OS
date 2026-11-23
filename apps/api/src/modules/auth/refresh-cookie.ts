import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import type { CookieOptions, Request, Response } from 'express';
import { AppError } from '../../common/errors';
import { HttpStatus } from '@nestjs/common';

export const REFRESH_COOKIE = 'sonic_rt';
export const REFRESH_COOKIE_PATH = '/api/v1/auth';
export const CSRF_HEADER = 'x-sonic-csrf';

/**
 * The refresh token lives only in this cookie:
 *  - httpOnly: unreadable by JavaScript, so XSS cannot exfiltrate it;
 *  - SameSite=Strict + scoped Path: never sent on cross-site requests nor to
 *    non-auth endpoints;
 *  - Secure: HTTPS only (configurable off for plain-http local dev).
 * The short-lived access token is returned in the JSON body and kept in memory
 * by the SPA (never localStorage).
 */
export function refreshCookieOptions(secure: boolean, expires?: Date): CookieOptions {
  return { httpOnly: true, secure, sameSite: 'strict', path: REFRESH_COOKIE_PATH, expires };
}

export function setRefreshCookie(res: Response, token: string, secure: boolean, expires: Date): void {
  res.cookie(REFRESH_COOKIE, token, refreshCookieOptions(secure, expires));
}

export function clearRefreshCookie(res: Response, secure: boolean): void {
  res.clearCookie(REFRESH_COOKIE, refreshCookieOptions(secure));
}

export function readRefreshCookie(req: Request): string | null {
  const value = (req.cookies as Record<string, unknown> | undefined)?.[REFRESH_COOKIE];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * CSRF defence-in-depth for cookie-authenticated endpoints (refresh, logout,
 * switch-tenant). SameSite=Strict already blocks cross-site sends; requiring a
 * custom header additionally forces a CORS preflight, which a cross-origin
 * attacker page cannot pass.
 */
@Injectable()
export class CsrfHeaderGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest<Request>();
    if (req.headers[CSRF_HEADER] !== '1') {
      throw new AppError(HttpStatus.FORBIDDEN, 'CSRF_HEADER_MISSING', `Missing ${CSRF_HEADER} header`);
    }
    return true;
  }
}
