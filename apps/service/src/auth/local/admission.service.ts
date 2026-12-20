import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource, EntityManager } from 'typeorm';

import { recordLeaving } from '../../accounts/held-addresses';
import { confirmedAtSql } from '../../accounts/own-address';
import { DomainError } from '../../common/domain-error';
import type { EnvConfig, OpenDoor } from '../../config/env.config';
import type { SignInProviderId } from '../../config/sign-in-providers';
import { ADMISSION_LOCK_SPACE } from '../../database/advisory-lock-spaces';
import { newId, now } from '../../database/ids';
import { UserEntity } from '../../database/entities/user.entity';
import { UserIdentityEntity } from '../../database/entities/user-identity.entity';
import { UserSettingsEntity } from '../../database/entities/user-settings.entity';
import { rawMutate, rawQuery } from '../../database/raw-query';
import { sqlOver } from '../../database/sql-port';
import { EventsService } from '../../events/events.service';
import { heldAddress, mailDomainOf } from '../../mail/recipient';
import { OrgManagementService, type RedeemableInvite } from '../../orgs/org-management.service';
import { OrgsService } from '../../orgs/orgs.service';
import { DisposableDomains } from './disposable-domains';

declare const admitted: unique symbol;

interface Respellable {
  id: string;
  email: string;
  email_verified: boolean;
  made: Date | null;
}

/** Why an account may be created, as {@link AdmissionService.decide} found it: only `decide` makes one, and `createAccount` takes nothing else. */
export type Admission = {
  /** The rule that admits it: the instance's first account, an invite, OPEN_SIGNUP, or the `OIDC_*` door's provider. */
  readonly via: 'first_account' | 'invite' | 'open_signup' | 'directory';
  /** The invite that admits it, held under its locks, or null for the first account and for single sign-on. */
  readonly invite: RedeemableInvite | null;
  /** The admission root whose daily invite emails it shares: the invite chain's, or null when it was admitted on its own. */
  readonly root: string | null;
  readonly [admitted]: true;
};

/** Who asks to be admitted: a password, Google or GitHub sign-up for the address it will hold and the invite it carries, or the `OIDC_*` door, whose provider vouches for it. */
export type AdmissionRequest =
  { door: OpenDoor; email: string; inviteToken: string | null } | { door: 'oidc' };

/** The refusal for a sign-up the instance does not admit — one answer, whatever the reason, worded for whether OPEN_SIGNUP is on and promising an account of one's own only where `ownAccount`. */
function signupClosed(open: boolean, ownAccount: boolean): DomainError {
  const closed = open
    ? "This sign-up isn't open: an invite works once, for the address it was sent to, and an email and password sign-up needs this instance to send mail."
    : 'This instance is not open for signup — ask an owner for an invite link.';
  return new DomainError(
    ownAccount ? `${closed} You can still make an account of your own another way.` : closed,
    403,
    { code: 'signup_closed', own_account: ownAccount },
  );
}

function emailDomainNotAllowed(): DomainError {
  return new DomainError(
    "Sign-up here is open to some email domains only, and this address's isn't one of them. Use your work address, or ask an owner for an invite.",
    403,
    { code: 'email_domain_not_allowed' },
  );
}

function emailNotAllowed(): DomainError {
  return new DomainError("Throwaway email addresses can't sign up here. Use an address you'll keep.", 422, {
    code: 'email_not_allowed',
  });
}

const admit = (via: Admission['via'], invite: RedeemableInvite | null = null, root: string | null = null) =>
  ({ via, invite, root }) as Admission;

// Only an address the asker proved may hear that an invite went elsewhere; a typed one learns nothing.
function inviteEmailMismatch(email: string, ownAccount: boolean): DomainError {
  return new DomainError(
    `This invite was sent to a different email address than ${email}. Ask whoever invited you to invite that address, or sign in with the account the invite was sent to.`,
    403,
    { code: 'invite_email_mismatch', own_account: ownAccount },
  );
}

/** An account about to be created; `email` is already normalized. */
export interface NewAccount {
  email: string;
  name: string;
  /** The hash of a password already checked against the breached list, or null for none. */
  hashedPassword: string | null;
  /** Whether the account holds `email`, so an invite may be matched to it: false for an address single sign-on's provider did not confirm, or one an invite only vouches for. */
  emailVerified: boolean;
  /** Whether an invite vouches for `email` while the instance sends no mail, nothing having proved it (constitution row 20). */
  emailVouched: boolean;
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

// When an account took the address it has, as far as is recorded: its making or, if later, its last address change.
const TOOK = `greatest(created_at, (SELECT max(e.created_at) FROM domain_events e
  WHERE e.type = 'user.email_changed' AND e.subject_id = users.id::text))`;

/** The one place a first-party account is born; admissions and address claims take turns on one advisory lock, so two first-run sign-ups cannot both see an empty instance, nor two accounts both take one address. */
@Injectable()
export class AdmissionService implements OnApplicationBootstrap {
  private readonly logger = new Logger(AdmissionService.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
    private readonly orgs: OrgsService,
    private readonly orgManagement: OrgManagementService,
    private readonly events: EventsService,
    private readonly disposable: DisposableDomains,
  ) {}

  private get env(): EnvConfig {
    return this.config.get('env', { infer: true });
  }

  /** The one admission rule, asked inside {@link admitting}: a password, Google or GitHub sign-up is the instance's first account, carries a redeemable invite to the address it will hold, held under the invite's locks, or comes through a door OPEN_SIGNUP opens at a domain SIGNUP_ALLOWED_DOMAINS admits; the `OIDC_*` door is admitted as its provider vouches. Where OPEN_SIGNUP is on, a password sign-up through an invite is admitted only where the password door is open to strangers, as anyone there can make an invite and read its token, so only an emailed code proves the address; and every admission but the first account refuses a throwaway domain with `email_not_allowed`. Anything else is `signup_closed`, but a provider-proven address the invite was not sent to is `invite_email_mismatch`. Each refusal depends on the address alone, never on whether an account holds it. */
  async decide(em: EntityManager, request: AdmissionRequest): Promise<Admission> {
    if (request.door === 'oidc') return admit('directory');
    const ownAccount = this.ownAccountAt(request.email);
    const closed = signupClosed(this.env.openSignup, ownAccount);
    if (!request.inviteToken) {
      if (await this.isFirstAccount(em)) return admit('first_account');
      this.assertOpenTo(request.door, request.email, closed);
      return admit('open_signup');
    }
    if (
      request.door === 'password' &&
      this.env.openSignup &&
      !this.env.openSignupDoors.includes('password')
    ) {
      throw closed;
    }
    const claimed = await this.orgManagement.claimInvite(em, request.inviteToken, closed);
    if (!claimed.redeemable) throw closed;
    if (heldAddress(claimed.invite.email ?? '') !== request.email) {
      throw request.door === 'password' ? closed : inviteEmailMismatch(request.email, ownAccount);
    }
    this.assertNotThrowaway(request.email);
    return admit('invite', claimed, await this.orgManagement.inviteChainRoot(em, claimed));
  }

  private assertOpenTo(door: OpenDoor, email: string, closed: DomainError): void {
    if (!this.env.openSignupDoors.includes(door)) throw closed;
    this.assertOpenAddress(email);
  }

  /** The address rules OPEN_SIGNUP holds a stranger's sign-up to, with its answers: a domain SIGNUP_ALLOWED_DOMAINS admits (`email_domain_not_allowed`) and no throwaway one (`email_not_allowed`); nothing while OPEN_SIGNUP is off. */
  assertOpenAddress(email: string): void {
    if (!this.domainAllowed(email)) throw emailDomainNotAllowed();
    this.assertNotThrowaway(email);
  }

  private assertNotThrowaway(email: string): void {
    if (this.throwaway(email)) throw emailNotAllowed();
  }

  // Whether OPEN_SIGNUP would admit a stranger at `email` through some door, so a refused invite may say it is not the end.
  private ownAccountAt(email: string): boolean {
    return this.env.openSignup && this.domainAllowed(email) && !this.throwaway(email);
  }

  private domainAllowed(email: string): boolean {
    const allowed = this.env.signupAllowedDomainList;
    const domain = mailDomainOf(email);
    return allowed.length === 0 || (domain !== null && allowed.includes(domain));
  }

  private throwaway(email: string): boolean {
    if (!this.env.openSignup) return false;
    const domain = mailDomainOf(email);
    return domain !== null && this.disposable.includes(domain);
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
    return (await this.confirmedHolder(em, email, except)) !== null;
  }

  private async confirmedHolder(em: EntityManager, email: string, except?: string): Promise<string | null> {
    const [holder] = await rawQuery<{ id: string }>(
      em,
      `SELECT id FROM users WHERE ${confirmedAtSql('users', '$1', 'false')} AND id IS DISTINCT FROM $2`,
      [email, except ?? null],
    );
    return holder?.id ?? null;
  }

  /** Whether an account other than `except` holds `email`'s mailbox: {@link addressHeld}, or, where OPEN_SIGNUP is on, a live, confirmed account at the mailbox `canonical_email` reads it as, so a stranger gets one account per mailbox (constitution row 20); ask it under the admission lock. */
  async holds(em: EntityManager, email: string, except?: string): Promise<boolean> {
    const rows = await rawQuery(
      em,
      `SELECT 1 FROM users WHERE ${confirmedAtSql('users', '$1', '$3')} AND id IS DISTINCT FROM $2`,
      [email, except ?? null, this.env.openSignup],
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
    const rows = await rawQuery<Respellable>(
      em,
      `SELECT id, email, email_verified, created_at AS made FROM users WHERE deleted_at IS NULL AND (${RESPELLABLE})
        ORDER BY created_at NULLS LAST, id FOR UPDATE`,
    );
    let respelled = 0;
    for (const row of rows) {
      const held = heldAddress(row.email);
      if (held === row.email) continue;
      const keeper = row.email_verified ? await this.confirmedHolder(em, held, row.id) : null;
      await em.update(
        UserEntity,
        { id: row.id },
        { email: held, emailVerified: row.email_verified && keeper === null, updatedAt: now() },
      );
      respelled++;
      if (keeper !== null) await this.yieldMailbox(em, row, keeper);
    }
    return respelled;
  }

  // Constitution row 29: the keeper's windows start when it took its address; who held the mailbox before then was never recorded, so the yielder's end holds nothing.
  private async yieldMailbox(em: EntityManager, account: Respellable, keeperId: string): Promise<void> {
    const [keeper] = await rawQuery<{ took: Date | null }>(
      em,
      `SELECT ${TOOK} AS took FROM users WHERE id = $1`,
      [keeperId],
    );
    const kept = keeper?.took?.getTime();
    if (kept !== undefined && (account.made?.getTime() ?? -Infinity) < kept) {
      const end = new Date(kept - 1);
      await recordLeaving(
        sqlOver(em),
        account.id,
        { email: account.email, confirmed: true },
        { from: end, until: end },
      );
    }
    this.logger.warn(
      `Account ${account.id} shares its mailbox with an account that holds it under another spelling of its domain, so it no longer holds it: an invite to it goes to the other`,
    );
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
      emailVouched: account.emailVouched,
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

/** Whether a live account other than `except` holds `email` vouched for by an invite, nothing having confirmed it (`ix_users_vouched_email`, constitution row 20); ask it under the admission lock. */
export async function vouchedAt(em: EntityManager, email: string, except?: string): Promise<boolean> {
  const rows = await rawQuery(
    em,
    `SELECT 1 FROM users WHERE lower(email) = lower($1) AND email_vouched AND NOT email_verified
        AND deleted_at IS NULL AND id IS DISTINCT FROM $2`,
    [email, except ?? null],
  );
  return rows.length > 0;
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
