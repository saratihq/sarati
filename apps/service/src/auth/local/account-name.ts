import { applyDecorators } from '@nestjs/common';
import { IsString, Matches } from 'class-validator';

/** A name as a person types it, for a sign-up and a name edit alike: a string of at most 80 characters, counted in code points as Postgres counts them, where @MaxLength counts a character and its variation selector as one. */
export const IsAccountName = (): PropertyDecorator =>
  applyDecorators(IsString(), Matches(/^[\s\S]{0,80}$/u, { message: 'name must be at most 80 characters' }));

/** A display name without control or format characters, which would garble or reverse it wherever it is shown, nor the `�` a broken one arrives as. */
export function cleanName(raw: string): string {
  return raw.replace(/[\p{Cc}\p{Cf}\ufffd]/gu, '').trim();
}
