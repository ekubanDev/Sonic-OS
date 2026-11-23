import { Body, Controller, Get, HttpCode, HttpStatus, Post, Req, Res, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { Auth, AuthContext, ClientInfo, ClientMeta, Public } from '../../common/request-context';
import { AppConfigService } from '../../config/app-config.service';
import { EmailDto, LoginDto, RegisterDto, ResetPasswordDto, SwitchTenantDto, TokenDto } from './auth.dto';
import { AuthResult, AuthService, MeResponse, TokenResponse } from './auth.service';
import { clearRefreshCookie, CsrfHeaderGuard, readRefreshCookie, setRefreshCookie } from './refresh-cookie';

const MINUTE = 60_000;

/**
 * Authentication API — see docs/api/auth.md for the full contract.
 * Per-IP rate limits here are stricter than the global default because these
 * endpoints are the targets of credential stuffing and email bombing.
 */
@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly config: AppConfigService,
  ) {}

  @Public()
  @Throttle({ default: { limit: 5, ttl: MINUTE } })
  @Post('register')
  async register(@Body() dto: RegisterDto, @ClientInfo() client: ClientMeta, @Res({ passthrough: true }) res: Response) {
    const { status, body } = await this.auth.register(dto, client);
    res.status(status);
    return body;
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: MINUTE } })
  @Post('login')
  @HttpCode(HttpStatus.OK)
  async login(@Body() dto: LoginDto, @ClientInfo() client: ClientMeta, @Res({ passthrough: true }) res: Response): Promise<TokenResponse> {
    return this.withCookie(res, await this.auth.login(dto, client));
  }

  @Public()
  @UseGuards(CsrfHeaderGuard)
  @Throttle({ default: { limit: 30, ttl: MINUTE } })
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  async refresh(@Req() req: Request, @ClientInfo() client: ClientMeta, @Res({ passthrough: true }) res: Response): Promise<TokenResponse> {
    try {
      return this.withCookie(res, await this.auth.refresh(readRefreshCookie(req), client));
    } catch (e) {
      clearRefreshCookie(res, this.secure);
      throw e;
    }
  }

  @Public()
  @UseGuards(CsrfHeaderGuard)
  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  async logout(@Req() req: Request, @ClientInfo() client: ClientMeta, @Res({ passthrough: true }) res: Response): Promise<void> {
    await this.auth.logout(readRefreshCookie(req), client);
    clearRefreshCookie(res, this.secure);
  }

  @Post('logout-all')
  @HttpCode(HttpStatus.NO_CONTENT)
  async logoutAll(@Auth() auth: AuthContext, @ClientInfo() client: ClientMeta, @Res({ passthrough: true }) res: Response): Promise<void> {
    await this.auth.logoutAll(auth, client);
    clearRefreshCookie(res, this.secure);
  }

  @UseGuards(CsrfHeaderGuard)
  @Post('switch-tenant')
  @HttpCode(HttpStatus.OK)
  async switchTenant(
    @Auth() auth: AuthContext,
    @Body() dto: SwitchTenantDto,
    @Req() req: Request,
    @ClientInfo() client: ClientMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<TokenResponse> {
    return this.withCookie(res, await this.auth.switchTenant(auth, dto.tenantId, readRefreshCookie(req), client));
  }

  @Get('me')
  me(@Auth() auth: AuthContext): Promise<MeResponse> {
    return this.auth.me(auth);
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: MINUTE } })
  @Post('verify-email')
  @HttpCode(HttpStatus.OK)
  verifyEmail(@Body() dto: TokenDto, @ClientInfo() client: ClientMeta) {
    return this.auth.verifyEmail(dto.token, client);
  }

  @Public()
  @Throttle({ default: { limit: 3, ttl: MINUTE } })
  @Post('resend-verification')
  @HttpCode(HttpStatus.ACCEPTED)
  resendVerification(@Body() dto: EmailDto) {
    return this.auth.resendVerification(dto.email);
  }

  @Public()
  @Throttle({ default: { limit: 3, ttl: MINUTE } })
  @Post('forgot-password')
  @HttpCode(HttpStatus.ACCEPTED)
  forgotPassword(@Body() dto: EmailDto, @ClientInfo() client: ClientMeta) {
    return this.auth.forgotPassword(dto.email, client);
  }

  @Public()
  @Throttle({ default: { limit: 5, ttl: MINUTE } })
  @Post('reset-password')
  @HttpCode(HttpStatus.OK)
  resetPassword(@Body() dto: ResetPasswordDto, @ClientInfo() client: ClientMeta) {
    return this.auth.resetPassword(dto, client);
  }

  private get secure(): boolean {
    return this.config.get('COOKIE_SECURE');
  }

  private withCookie(res: Response, result: AuthResult): TokenResponse {
    setRefreshCookie(res, result.session.refreshToken, this.secure, result.session.familyExpiresAt);
    // Tokens must never be cached by browsers or intermediaries.
    res.setHeader('Cache-Control', 'no-store');
    return result.body;
  }
}
