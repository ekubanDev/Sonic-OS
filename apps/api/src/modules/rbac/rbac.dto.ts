import { Transform } from 'class-transformer';
import {
  ArrayMaxSize, ArrayUnique, IsArray, IsIn, IsInt, IsOptional, IsString, IsUUID, Length, Matches, Max, MaxLength, Min,
} from 'class-validator';
import { EmailDto } from '../auth/auth.dto';
import { PERMISSIONS, Permission } from './permissions';

const Trim = (): PropertyDecorator => Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));

export class UpdateMemberDto {
  @IsOptional()
  @IsUUID()
  roleId?: string;

  @IsOptional()
  @IsIn(['active', 'suspended'])
  status?: 'active' | 'suspended';
}

export class CreateInvitationDto extends EmailDto {
  @IsUUID()
  roleId!: string;
}

export class CreateRoleDto {
  @Matches(/^[a-z][a-z0-9_]{1,39}$/, { message: 'key must be 2-40 chars of lowercase letters, digits or underscore' })
  key!: string;

  @Trim()
  @IsString()
  @Length(1, 80)
  name!: string;

  @IsOptional()
  @Trim()
  @IsString()
  @MaxLength(500)
  description?: string;

  // Custom roles can never reach owner rank (also enforced by a DB CHECK).
  @IsInt()
  @Min(1)
  @Max(99)
  rank!: number;

  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(PERMISSIONS.length)
  @IsIn(PERMISSIONS, { each: true })
  permissions!: Permission[];
}

export class UpdateRoleDto {
  @IsOptional()
  @Trim()
  @IsString()
  @Length(1, 80)
  name?: string;

  @IsOptional()
  @Trim()
  @IsString()
  @MaxLength(500)
  description?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(99)
  rank?: number;

  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(PERMISSIONS.length)
  @IsIn(PERMISSIONS, { each: true })
  permissions?: Permission[];
}
