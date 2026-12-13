import { Column, Entity, PrimaryColumn } from 'typeorm';

import type { SignInProviderId } from '../../config/sign-in-providers';

/** What a sign-in flow is for: entering an account, connecting an identity to the signed-in one, or confirming it is still its holder. */
export type OidcFlowPurpose = 'sign_in' | 'link' | 'reverify';

/** One browser sign-in from its start until 10 minutes after it was spent; single-use, and keyed by a hash so a database read cannot finish it. */
@Entity('oidc_login_states')
export class OidcLoginStateEntity {
  /** sha256(state), hex. */
  @PrimaryColumn({ name: 'state_hash', type: 'varchar', length: 64 })
  stateHash!: string;

  @Column({ type: 'varchar', length: 64 })
  nonce!: string;

  @Column({ name: 'code_verifier', type: 'varchar', length: 128 })
  codeVerifier!: string;

  /** base64url(sha256(binding)) — the tab that started the flow holds the binding itself. */
  @Column({ name: 'binding_hash', type: 'varchar', length: 64 })
  bindingHash!: string;

  @Column({ type: 'varchar', length: 16 })
  purpose!: OidcFlowPurpose;

  /** The provider that began the flow; only its own callback may finish it. */
  @Column({ type: 'varchar', length: 16 })
  provider!: SignInProviderId;

  /** The account a `link` or `reverify` flow is for; null for `sign_in`. */
  @Column({ name: 'user_id', type: 'uuid', nullable: true })
  userId!: string | null;

  /** The session a `reverify` flow confirms; null for any other. */
  @Column({ name: 'session_id', type: 'uuid', nullable: true })
  sessionId!: string | null;

  /** An org invite the signer-in carried from its link. */
  @Column({ name: 'invite_token', type: 'varchar', length: 80, nullable: true })
  inviteToken!: string | null;

  @Column({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  /** When an unspent flow lapses; once spent, the moment it was, so an earlier release reads it as expired. */
  @Column({ name: 'expires_at', type: 'timestamptz' })
  expiresAt!: Date;

  /** When the provider's answer spent it; null until then. */
  @Column({ name: 'spent_at', type: 'timestamptz', nullable: true })
  spentAt!: Date | null;

  /** The session a `sign_in` flow opened, which the tab that began it may still end. */
  @Column({ name: 'opened_session_id', type: 'uuid', nullable: true })
  openedSessionId!: string | null;
  /** The bot check's token a Google or GitHub sign-in began with, where TURNSTILE_* is set; Cloudflare is asked about it as the sign-in begins. */
  @Column({ name: 'bot_token', type: 'text', nullable: true })
  botToken!: string | null;

  /** The idempotency key Cloudflare is asked about `botToken` under, so asking again is a retry, not a replay. */
  @Column({ name: 'bot_check_key', type: 'uuid', nullable: true })
  botCheckKey!: string | null;

  /** Cloudflare's verdict on `botToken`, kept once it answers; only a sign-in that would make an account reads it. */
  @Column({ name: 'bot_verdict', type: 'varchar', length: 12, nullable: true })
  botVerdict!: string | null;
}
