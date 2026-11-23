import { Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { AppConfigService } from '../../config/app-config.service';

/** Claims carried by the short-lived access token. Intentionally minimal: no
 *  roles/permissions — those are resolved from the DB per request. */
export interface AccessClaims {
  sub: string; // user id
  sid: string; // session (refresh-token family) id — enables server-side revocation
  tid: string | null; // active tenant id
  typ: 'access';
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Access-token issuing/verification.
 *
 * Security notes:
 *  - Algorithm is pinned to HS256 on BOTH sign and verify. Accepting the
 *    algorithm from the token header is the classic `alg: none` / key
 *    confusion vulnerability.
 *  - `iss` and `aud` are verified so tokens minted for another service using
 *    the same secret are rejected.
 *  - HS256 (shared secret) is adequate while the API is a single modular
 *    monolith. When other services must verify tokens, migrate to EdDSA/ES256
 *    with a published JWKS so verifiers never hold signing keys (see ADR-0003).
 */
@Injectable()
export class TokenService {
  constructor(
    private readonly jwt: JwtService,
    private readonly config: AppConfigService,
  ) {}

  get accessTtlSeconds(): number {
    return this.config.get('ACCESS_TOKEN_TTL_SECONDS');
  }

  sign(claims: Omit<AccessClaims, 'typ'>): Promise<string> {
    return this.jwt.signAsync(
      { ...claims, typ: 'access' } satisfies AccessClaims,
      {
        secret: this.config.get('JWT_SECRET'),
        algorithm: 'HS256',
        expiresIn: this.accessTtlSeconds,
        issuer: this.config.get('JWT_ISSUER'),
        audience: this.config.get('JWT_AUDIENCE'),
      },
    );
  }

  /** Returns validated claims, or null for any invalid/expired/tampered token. */
  async verify(token: string): Promise<AccessClaims | null> {
    try {
      const claims = await this.jwt.verifyAsync<AccessClaims & Record<string, unknown>>(token, {
        secret: this.config.get('JWT_SECRET'),
        algorithms: ['HS256'],
        issuer: this.config.get('JWT_ISSUER'),
        audience: this.config.get('JWT_AUDIENCE'),
      });
      const shapeOk =
        claims.typ === 'access' &&
        typeof claims.sub === 'string' && UUID_RE.test(claims.sub) &&
        typeof claims.sid === 'string' && UUID_RE.test(claims.sid) &&
        (claims.tid === null || (typeof claims.tid === 'string' && UUID_RE.test(claims.tid)));
      return shapeOk ? { sub: claims.sub, sid: claims.sid, tid: claims.tid, typ: 'access' } : null;
    } catch {
      return null;
    }
  }
}
