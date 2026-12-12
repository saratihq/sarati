import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource, EntityManager } from 'typeorm';

import { DomainError } from '../../common/domain-error';
import type { SignInProviderId } from '../../config/sign-in-providers';
import { ADMISSION_LOCK_SPACE } from '../../database/advisory-lock-spaces';
import { newId, now } from '../../database/ids';
import { UserEntity } from '../../database/entities/user.entity';
import { UserIdentityEntity } from '../../database/entities/user-identity.entity';
import { UserSettingsEntity } from '../../database/entities/user-settings.entity';
import { rawMutate, rawQuery } from '../../database/raw-query';
import { EventsService } from '../../events/events.service';
import { heldAddress } from '../../mail/recipient';
import { OrgManagementService, type RedeemableInvite } from '../../orgs/org-management.service';
import { OrgsService } from '../../orgs/orgs.service';

declare const admitted: unique symbol;

/** Why an account may be created, as {@link AdmissionService.decide} found it: only `decide` makes one, and `createAccount` takes nothing else. */
export type Admission = {
  /** The invite that admits it, held under its locks, or null for the first account and for single sign-on. */
  readonly invite: RedeemableInvite | null;
  /** The admission root whose daily invite emails it shares: the invite chain's, or null when it was admitted on its own. */
  readonly root: string | null;
  readonly [admitted]: true;
};

/** Who asks to be admitted: a password, Google or GitHub sign-up for the address it will hold and the invite it carries, or the `OIDC_*` door, whose provider vouches for it. */
export type AdmissionRequest =
  { door: 'password' | 'google' | 'github'; email: string; inviteToken: string | null } | { door: 'oidc' };

/** The refusal for a sign-up the instance does not admit — one answer, whatever the reason. */
function signupClosed(): DomainError {
  return new DomainError('This instance is not open for signup — ask an owner for an invite link.', 403, {
    code: 'signup_closed',
  });
}

// Only an address the asker proved may hear that an invite went elsewhere; a typed one learns nothing.
function inviteEmailMismatch(email: string): DomainError {
  return new DomainError(
    `This invite was sent to a different email address than ${email}. Ask whoever invited you to invite that address, or sign in with the account the invite was sent to.`,
    403,
    { code: 'invite_email_mismatch' },
  );
}

/** An account about to be created; `email` is already normalized. */
export interface NewAccount {
  email: string;
  name: string;
  /** The hash of a password already checked against the breached list, or null for none. */
  hashedPassword: string | null;
  /** Whether the account holds `email`, so an invite may be matched to it: false for an address single sign-on's provider did not confirm. */
  emailVerified: boolean;
  /** The provider identity it signs in with, or null for a password account. */
  identity: {
    provider: SignInProviderId;
    issuer: string;
    subject: string;
    emailAtLink: string | null;
  } | null;
  admission: Admission;
}

// An address an earlier version may have kept in a spelling other than the one its mailbox is held under.
const RESPELLABLE = `email ~ '[^\\x01-\\x7f]' OR strpos(lower(email), 'xn--') > 0`;

/** The one place a first-party account is born; admissions and address claims take turns on one advisory lock, so two first-run sign-ups cannot both see an empty instance, nor two accounts both take one address. */
@Injectable()
export class AdmissionService implements OnApplicationBootstrap {
  private readonly logger = new Logger(AdmissionService.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly orgs: OrgsService,
    private readonly orgManagement: OrgManagementService,
    private readonly events: EventsService,
  ) {}

  /** The one admission rule, asked inside {@link admitting}: a password, Google or GitHub sign-up is the instance's first account, or carries a redeemable invite to the address it will hold, held under the invite's locks; the `OIDC_*` door is admitted as its provider vouches. Anything else is `signup_closed`, but a provider-proven address the invite was not sent to is `invite_email_mismatch`. */
  async decide(em: EntityManager, request: AdmissionRequest): Promise<Admission> {
    if (request.door === 'oidc') return { invite: null, root: null } as Admission;
    if (!request.inviteToken) {
      if (!(await this.isFirstAccount(em))) throw signupClosed();
      return { invite: null, root: null } as Admission;
    }
    const claimed = await this.orgManagement.claimInvite(em, request.inviteToken, signupClosed());
    if (!claimed.redeemable) throw signupClosed();
    if (heldAddress(claimed.invite.email ?? '') !== request.email) {
      throw request.door === 'password' ? signupClosed() : inviteEmailMismatch(request.email);
    }
    return { invite: claimed, root: await this.orgManagement.inviteChainRoot(em, claimed) } as Admission;
  }

  /** The address the invite `token` was sent to, spelled as {@link heldAddress} spells it, or null for no such invite; read to pick which proven address a sign-up takes, never to admit it. */
  async invitedAddress(em: EntityManager, token: string): Promise<string | null> {
    const [row] = await rawQuery<{ email: string | null }>(
      em,
      'SELECT email FROM org_invites WHERE token = $1',
      [token],
    );
    return row?.email ? heldAddress(row.email) : null;
  }

  /** Run `work` in one transaction as the only admission in flight; its lock is taken before any other. */
  admitting<T>(work: (em: EntityManager) => Promise<T>): Promise<T> {
    return this.dataSource.transaction(async (em) => {
      await em.query('SELECT pg_advisory_xact_lock($1, 0)', [ADMISSION_LOCK_SPACE]);
      return work(em);
    });
  }

  async isFirstAccount(em: EntityManager): Promise<boolean> {
    return (await em.count(UserEntity)) === 0;
  }

  /** Whether an account other than `except` holds `email`, spelled as {@link heldAddress} spells it, confirmed, compared as `ix_users_confirmed_email` compares it — an unconfirmed one holds nothing; ask it under the admission lock. */
  async addressHeld(em: EntityManager, email: string, except?: string): Promise<boolean> {
    const rows = await rawQuery(
      em,
      'SELECT 1 FROM users WHERE lower(email) = lower($1) AND email_verified AND id IS DISTINCT FROM $2',
      [email, except ?? null],
    );
    return rows.length > 0;
  }

  /** Before the instance serves, every live account and every invite holds its address as {@link heldAddress} spells it; an account whose mailbox one already spelled so, or an older one, holds gives it up. A tombstone's address is the deletion's alone to write (constitution row 29). */
  async onApplicationBootstrap(): Promise<void> {
    const [accounts, invites] = await this.admitting(async (em) => [
      await this.respellAccounts(em),
      await respellInvites(em),
    ]);
    if (accounts + invites > 0) {
      this.logger.log(
        `Spelled the addresses of ${accounts} accounts and ${invites} invites as their mailboxes are held`,
      );
    }
  }

  private async respellAccounts(em: EntityManager): Promise<number> {
    const rows = await rawQuery<{ id: string; email: string; email_verified: boolean }>(
      em,
      `SELECT id, email, email_verified FROM users WHERE deleted_at IS NULL AND (${RESPELLABLE})
        ORDER BY created_at NULLS LAST, id FOR UPDATE`,
    );
    let respelled = 0;
    for (const row of rows) {
      const held = heldAddress(row.email);
      if (held === row.email) continue;
      const yields = row.email_verified && (await this.addressHeld(em, held, row.id));
      await em.update(
        UserEntity,
        { id: row.id },
        { email: held, emailVerified: row.email_verified && !yields, updatedAt: now() },
      );
      respelled++;
      if (yields) {
        this.logger.warn(
          `Account ${row.id} shares its mailbox with an account that holds it under another spelling of its domain, so it no longer holds it: an invite to it goes to the other`,
        );
      }
    }
    return respelled;
  }

  /** The user, their settings row, their personal org and, for single sign-on, their identity — in the caller's admission. */
  async createAccount(em: EntityManager, account: NewAccount): Promise<UserEntity> {
    const user = em.create(UserEntity, {
      id: newId(),
      email: account.email,
      name: account.name,
      clerkUserId: null,
      hashedPassword: account.hashedPassword,
      passwordCheckedAt: account.hashedPassword ? now() : null,
      emailVerified: account.emailVerified,
      createdAt: now(),
      updatedAt: now(),
    });
    await em.save(UserEntity, user);
    await em.insert(UserSettingsEntity, { id: newId(), userId: user.id });
    const org = await this.orgs.ensurePersonalOrg(em, user);
    if (account.identity) {
      await em.insert(UserIdentityEntity, {
        id: newId(),
        userId: user.id,
        issuer: account.identity.issuer,
        subject: account.identity.subject,
        emailAtLink: account.identity.emailAtLink,
        createdAt: now(),
        lastLoginAt: now(),
      });
    }
    await this.events.emit(em, {
      orgId: org.id,
      actorUserId: user.id,
      type: 'user.provisioned',
      subjectType: 'user',
      subjectId: user.id,
      payload: {
        method: account.identity?.provider ?? 'password',
        ...(account.admission.root ? { admission_root: account.admission.root } : {}),
      },
    });
    return user;
  }
}

// Under each org's KEY SHARE in id order, then its invites FOR UPDATE, as every write under an org takes them (constitution row 20).
async function respellInvites(em: EntityManager): Promise<number> {
  await rawQuery(
    em,
    `SELECT id FROM organizations WHERE id IN (SELECT org_id FROM org_invites WHERE ${RESPELLABLE}) ORDER BY id FOR KEY SHARE`,
  );
  const rows = await rawQuery<{ id: string; email: string }>(
    em,
    `SELECT id, email FROM org_invites WHERE ${RESPELLABLE} ORDER BY org_id, id FOR UPDATE`,
  );
  let respelled = 0;
  for (const row of rows) {
    const held = heldAddress(row.email);
    if (held === row.email) continue;
    await rawMutate(em, 'UPDATE org_invites SET email = $2 WHERE id = $1', [row.id, held]);
    respelled++;
  }
  return respelled;
}
