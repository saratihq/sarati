import { IsOptional, IsString, MaxLength } from 'class-validator';

import type { SecondFactor } from './second-factors';

const MAX_CODE_LENGTH = 64;

/** A second factor as a request body gives it: an authenticator code or a backup code. */
export class SecondFactorDto {
  @IsOptional()
  @IsString()
  @MaxLength(MAX_CODE_LENGTH)
  totp?: string;

  @IsOptional()
  @IsString()
  @MaxLength(MAX_CODE_LENGTH)
  backup_code?: string;
}

/** The one second factor `body` gives; null when it gives neither or both. */
export function factorOf(body: SecondFactorDto): SecondFactor | null {
  if (body.totp !== undefined && body.backup_code === undefined) return { totp: body.totp };
  if (body.backup_code !== undefined && body.totp === undefined) return { backupCode: body.backup_code };
  return null;
}
