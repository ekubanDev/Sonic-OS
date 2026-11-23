import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Errors } from '../../common/errors';
import { AuthedRequest, IS_PUBLIC } from '../../common/request-context';
import { AuthContextService } from './auth-context.service';
import { TokenService } from './token.service';

/**
 * Global authentication guard — every route is protected unless explicitly
 * marked @Public(). Deny-by-default means a newly added controller can never
 * be accidentally exposed.
 */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly tokens: TokenService,
    private readonly contexts: AuthContextService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [ctx.getHandler(), ctx.getClass()])) return true;

    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const header = req.headers.authorization;
    const match = typeof header === 'string' ? /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(header) : null;
    if (!match) throw Errors.unauthenticated();

    const claims = await this.tokens.verify(match[1]);
    if (!claims) throw Errors.unauthenticated('Invalid or expired access token');

    const auth = await this.contexts.load(claims);
    if (!auth) throw Errors.sessionExpired();

    req.auth = auth;
    return true;
  }
}
