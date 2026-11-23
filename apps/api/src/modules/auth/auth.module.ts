import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { RbacModule } from '../rbac/rbac.module';
import { TenancyModule } from '../tenancy/tenancy.module';
import { AuthContextService } from './auth-context.service';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { PasswordService } from './password.service';
import { SessionService } from './session.service';
import { TokenService } from './token.service';

@Module({
  // Secret/algorithm are passed explicitly on every sign/verify call (TokenService),
  // so no defaults are registered here that could be silently relied upon.
  imports: [JwtModule.register({}), TenancyModule, RbacModule],
  providers: [AuthService, PasswordService, TokenService, SessionService, AuthContextService],
  controllers: [AuthController],
  exports: [TokenService, AuthContextService],
})
export class AuthModule {}
