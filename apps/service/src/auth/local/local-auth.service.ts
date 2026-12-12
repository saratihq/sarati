import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource, EntityManager } from 'typeorm';

import { DomainError } from '../../common/domain-error';
import type { EnvConfig } from '../../config/env.config';
import { UserEntity } from '../../database/entities/user.entity';
import { OrgManagementService, type RedeemableInvite } from '../../orgs/org-management.service';
import type { SessionMeta } from '../sessions/refresh-cookie';
import { type IssuedSession, SessionStore } from '../sessions/session-store';
import { AdmissionService } from './admission.service';
import { MIN_PASSWORD_LENGTH, hashPassword, verifyPassword } from './password';

/** A password never verified against a real hash still costs time, so login cannot be an account oracle. */
const DUMMY_HASH =
  'scrypt$32768$8$1$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

/** A sign-in's answer: a new session's access token, and its refresh cookie the response sets. */
export type SessionGrant = IssuedSession & {
  user: { id: string; email: string; name: string };
  /** The org an invite carried through sign-in just joined, so the client can open it. */
  joined_org_id?: string;
};

/** The refusal for a sign-up the instance does not admit — one answer, whatever the reason. */
export function signupClosed(): DomainError {
  return new DomainError('This instance is not open for signup — ask an owner for an invite link.', 403, {
    code: 'signup_closed',
  });
}

/** The pages the sign-in screen links to; a key is present only when its setting is. */
export interface SignInLinks {
  /** TERMS_URL. */
  terms_url?: string;
  /** PRIVACY_POLICY_URL. */
  privacy_policy_url?: string;
}

/** Email + password for self-host: bootstrap-or-invite registration, then signed sessions. */
@Injectable()
export class LocalAuthService {
  private readonly logger = new Logger(LocalAuthService.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
    private readonly orgManagement: OrgManagementService,
    private readonly admission: AdmissionService,
    private readonly sessions: SessionStore,
  ) {}

  /** Whether this instance offers local login at all — the client asks before drawing a form. */
  get enabled(): boolean {
    return this.config.get('env', { infer: true }).localAuthEnabled;
  }

  /** Whether browser single sign-on is configured. */
  get ssoEnabled(): boolean {
    return this.config.get('env', { infer: true }).oidcSignInEnabled;
  }

  /** Whether this instance sends mail: a transport is configured. */
  get emailDelivery(): boolean {
    return this.config.get('env', { infer: true }).mailTransport.kind !== 'none';
  }

  get signInLinks(): SignInLinks {
    const { termsUrl, privacyPolicyUrl } = this.config.get('env', { infer: true });
    return {
      ...(termsUrl ? { terms_url: termsUrl } : {}),
      ...(privacyPolicyUrl ? { privacy_policy_url: privacyPolicyUrl } : {}),
    };
  }

  /** True while the instance has no users and a first-party sign-in can make its first account. */
  async awaitingBootstrap(): Promise<boolean> {
    const env = this.config.get('env', { infer: true });
    if (!env.localAuthEnabled && !env.oidcSignInEnabled) return false;
    return (await this.dataSource.manager.count(UserEntity)) === 0;
  }

  async register(input: {
    email: string;
    password: string;
    name?: string;
    inviteToken?: string;
    meta: SessionMeta;
  }): Promise<SessionGrant> {
    this.assertEnabled();
    const email = normalizeEmail(input.email);
    this.assertPasswordUsable(input.password);
    const hashedPassword = await hashPassword(input.password);

    return this.admission.admitting(async (em) => {
      const invite = await this.admit(em, email, input.inviteToken?.trim());
      if (await this.admission.addressHeld(em, email)) {
        throw new DomainError('An account with that email already exists — sign in instead.', 409, {
          code: 'email_taken',
        });
      }

      const user = await this.admission.createAccount(em, {
        email,
        name: cleanName(input.name ?? '') || email.split('@')[0] || 'Owner',
        hashedPassword,
        emailVerified: true,
        identity: null,
        admissionRoot: invite ? await this.orgManagement.inviteChainRoot(em, invite) : null,
      });
      const joined = invite ? await this.orgManagement.redeemInvite(em, user.id, invite) : null;
      this.logger.log(`local account ${user.id} created`);
      return grantSession(
        await this.sessions.create(em, user.id, { method: 'password' }, input.meta),
        user,
        joined,
      );
    });
  }

  async login(email: string, password: string, meta: SessionMeta): Promise<SessionGrant> {
    this.assertEnabled();
    const user = await this.dataSource.manager
      .createQueryBuilder(UserEntity, 'u')
      .where('lower(u.email) = :email AND u.email_verified', { email: normalizeEmail(email) })
      .getOne();
    // Hash even when the account is unknown, so the response time reveals nothing.
    const ok = await verifyPassword(password, user?.hashedPassword ?? DUMMY_HASH);
    const opened =
      user && ok
        ? await this.sessions.open(user.id, { method: 'password' }, meta, user.hashedPassword)
        : null;
    if (!user || !opened) {
      throw new DomainError('That email and password do not match an account.', 401, {
        code: 'invalid_credentials',
      });
    }
    return grantSession(opened, user, null);
  }

  /** Registration is never open: the FIRST account on an empty instance, or one an invite to its email admits, judged on the invite held under its locks. */
  private async admit(
    em: EntityManager,
    email: string,
    token: string | undefined,
  ): Promise<RedeemableInvite | null> {
    if (!token) {
      if (!(await this.admission.isFirstAccount(em))) throw signupClosed();
      return null;
    }
    const claimed = await this.orgManagement.claimInvite(em, token, signupClosed());
    if (!claimed.redeemable || normalizeEmail(claimed.invite.email ?? '') !== email) throw signupClosed();
    return claimed;
  }

  private assertEnabled(): void {
    if (!this.enabled) {
      throw new DomainError('This instance signs in through its identity provider.', 404, {
        code: 'local_auth_disabled',
      });
    }
  }

  private assertPasswordUsable(password: string): void {
    if (password.length < MIN_PASSWORD_LENGTH) {
      throw new DomainError(
        `Use at least ${MIN_PASSWORD_LENGTH} characters — length matters more than symbols.`,
        400,
        { code: 'password_too_short' },
      );
    }
  }
}

/** A sign-in's answer for `user` from the session it opened, and the org an invite it carried joined. */
export function grantSession(
  issued: IssuedSession,
  user: UserEntity,
  joined: { org_id: string } | null,
): SessionGrant {
  return {
    ...issued,
    user: { id: user.id, email: user.email ?? '', name: user.name ?? '' },
    ...(joined ? { joined_org_id: joined.org_id } : {}),
  };
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** A display name without control or format characters, which would garble or reverse it wherever it is shown. */
export function cleanName(raw: string): string {
  return raw.replace(/[\p{Cc}\p{Cf}]/gu, '').trim();
}
