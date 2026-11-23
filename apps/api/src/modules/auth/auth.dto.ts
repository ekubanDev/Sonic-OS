import { Transform } from 'class-transformer';
import { IsEmail, IsOptional, IsString, IsUUID, Length, Matches, MaxLength, MinLength, ValidateIf } from 'class-validator';
import { OPAQUE_TOKEN_PATTERN } from '../../common/crypto';
import { PASSWORD_MAX_LENGTH } from './password.service';

/** Emails are trimmed and lower-cased before validation; DB uniqueness is case-insensitive (citext). */
export const NormalizeEmail = (): PropertyDecorator =>
  Transform(({ value }) => (typeof value === 'string' ? value.trim().toLowerCase() : value));
const Trim = (): PropertyDecorator => Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));

export class EmailDto {
  @NormalizeEmail()
  @IsEmail({ allow_display_name: false, require_tld: true })
  @MaxLength(254)
  email!: string;
}

export class RegisterDto extends EmailDto {
  // Length policy beyond these bounds is enforced by PasswordService.checkPolicy.
  @IsString()
  @MaxLength(PASSWORD_MAX_LENGTH)
  password!: string;

  @Trim()
  @IsString()
  @Length(1, 120)
  displayName!: string;

  /** Required unless joining via invitation: name of the workspace to create. */
  @ValidateIf((o: RegisterDto) => !o.invitationToken)
  @Trim()
  @IsString()
  @Length(1, 120)
  organizationName?: string;

  @IsOptional()
  @Matches(OPAQUE_TOKEN_PATTERN, { message: 'invitationToken is malformed' })
  invitationToken?: string;
}

export class LoginDto extends EmailDto {
  @IsString()
  @MinLength(1)
  @MaxLength(PASSWORD_MAX_LENGTH)
  password!: string;

  /** Optional preferred workspace; ignored if the user is not an active member. */
  @IsOptional()
  @IsUUID()
  tenantId?: string;
}

export class TokenDto {
  @Matches(OPAQUE_TOKEN_PATTERN, { message: 'token is malformed' })
  token!: string;
}

export class ResetPasswordDto extends TokenDto {
  @IsString()
  @MaxLength(PASSWORD_MAX_LENGTH)
  password!: string;
}

export class SwitchTenantDto {
  @IsUUID()
  tenantId!: string;
}
