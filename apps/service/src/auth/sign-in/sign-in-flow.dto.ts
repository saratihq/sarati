import { IsBoolean, IsNotEmpty, IsOptional, IsString, IsUUID, Matches, MaxLength } from 'class-validator';

// base64url of 32 bytes, or of a sha256 digest.
const BASE64URL_32 = /^[A-Za-z0-9_-]{43}$/;

export class SignInStartDto {
  /** base64url(sha256(binding)) — the binding itself never leaves the tab that started the flow. */
  @Matches(BASE64URL_32)
  binding_hash!: string;

  /** An org invite's token, carried from its link; accepted once the sign-in completes. */
  @IsOptional()
  @IsString()
  @MaxLength(80)
  invite_token?: string;

  /** Ask Google or GitHub to let the person pick another account rather than the one it remembers. */
  @IsOptional()
  @IsBoolean()
  choose_account?: boolean;
  /** The Turnstile token the sign-in screen's bot check gave; a sign-in that would make an account needs one that passed, where TURNSTILE_* is set. */
  @IsOptional()
  @IsString()
  @MaxLength(2048)
  bot_token?: string;
}

/** A flow a signed-in session starts: connecting a provider, or confirming it's you. */
export class SessionFlowStartDto {
  @Matches(BASE64URL_32)
  binding_hash!: string;
}

export class SignInCompleteDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(2048)
  code!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  state!: string;

  @Matches(BASE64URL_32)
  binding!: string;

  /** RFC 9207: the issuer the provider named in its authorization response. */
  @IsOptional()
  @IsString()
  @MaxLength(512)
  iss?: string;
}

/** A sign-in the tab that began it gave up on: a reload came before its answer. */
export class SignInAbandonDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  state!: string;

  @Matches(BASE64URL_32)
  binding!: string;

  /** The session this browser holds, kept should the sign-in have opened it. */
  @IsOptional()
  @IsUUID()
  keep_session_id?: string;
}
