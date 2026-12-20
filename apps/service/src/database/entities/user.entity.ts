import { Column, Entity, OneToOne, PrimaryColumn } from 'typeorm';

import { UserSettingsEntity } from './user-settings.entity';

/** Hand-mapped to the live `users` table; ids and timestamps are app-supplied (no DB defaults). */
@Entity('users')
export class UserEntity {
  @PrimaryColumn('uuid')
  id!: string;

  /** One account holds an address confirmed, in any letter case (`ix_users_confirmed_email`); unconfirmed ones may share it. */
  @Column({ type: 'varchar', length: 255 })
  email!: string;

  /** The subject a retired sign-in stored: Clerk's user id, or an OIDC `sub` from the retired bearer sign-in; nothing writes it now. */
  @Column({ name: 'clerk_user_id', type: 'varchar', length: 64, unique: true, nullable: true })
  clerkUserId!: string | null;

  /** scrypt hash of the account's password; null when it has none. */
  @Column({ name: 'hashed_password', type: 'varchar', length: 255, nullable: true })
  hashedPassword!: string | null;

  /** When the account's password was last checked against the breached list; null when it never was. */
  @Column({ name: 'password_checked_at', type: 'timestamptz', nullable: true })
  passwordCheckedAt!: Date | null;

  @Column({ type: 'varchar', length: 255 })
  name!: string;

  /** Whether the account holds its email: false when single sign-on made it from an address its provider did not confirm, or it gave the address up; no invite is matched to an address it does not hold. */
  @Column({ name: 'email_verified', type: 'boolean', default: true })
  emailVerified!: boolean;

  /** Whether an invite vouches for its email while the instance sent no mail, nothing having proved it: it holds the address only while no other account holds it confirmed (constitution row 20); false once it is confirmed. */
  @Column({ name: 'email_vouched', type: 'boolean', default: false })
  emailVouched!: boolean;

  @Column({ name: 'created_at', type: 'timestamptz', nullable: true })
  createdAt!: Date | null;

  @Column({ name: 'updated_at', type: 'timestamptz', nullable: true })
  updatedAt!: Date | null;

  /** The addresses it moved away from while it held them confirmed, lower-cased, kept beside `held_addresses` for an earlier version to read, until its deletion's finish clears them (constitution row 29); null when none. */
  @Column({ name: 'former_emails', type: 'text', array: true, nullable: true })
  formerEmails!: string[] | null;

  /** When the account was deleted: from then on it is a tombstone every door refuses (constitution row 29). */
  @Column({ name: 'deleted_at', type: 'timestamptz', nullable: true })
  deletedAt!: Date | null;

  @OneToOne(() => UserSettingsEntity, (s) => s.user)
  settings?: UserSettingsEntity | null;
}
