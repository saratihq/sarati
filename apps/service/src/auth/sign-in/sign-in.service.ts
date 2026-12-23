import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';

import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import { IsNull, type DataSource, type EntityManager } from 'typeorm';

import { ACCOUNT_DELETED, liveAccountSql } from '../../accounts/deleted-user';
import { recordLeaving } from '../../accounts/held-addresses';
import { noticeTo, ownAddressSql } from '../../accounts/own-address';
import { DomainError } from '../../common/domain-error';
import { randomToken } from '../../common/pkce';
import { cutText } from '../../common/whole-json';
import type { EnvConfig } from '../../config/env.config';
import type { SignInProviderId } from '../../config/sign-in-providers';
import { newId, now } from '../../database/ids';
import { OidcLoginStateEntity, type OidcFlowPurpose } from '../../database/entities/oidc-login-state.entity';
import { UserIdentityEntity } from '../../database/entities/user-identity.entity';
import { UserEntity } from '../../database/entities/user.entity';
import { rawMutate, rawMutateReturning, rawQuery } from '../../database/raw-query';
import { sqlOver } from '../../database/sql-port';
import { EventsService } from '../../events/events.service';
import { MailDispatcher } from '../../mail/mail-dispatcher';
import { acceptedAddress, heldAddress, mailDomainOf } from '../../mail/recipient';
import type { MailContent } from '../../mail/templates/letter';
import { methodConnectedMail, methodDisconnectedMail } from '../../mail/templates/sign-in-method';
import { OrgManagementService } from '../../orgs/org-management.service';
import { OrgsService } from '../../orgs/orgs.service';
import { BotCheck } from '../bot-check';
import { AdmissionService } from '../local/admission.service';
import { cleanName } from '../local/account-name';
import { answerSignIn, type SignInAnswer } from '../local/local-auth.service';
import { assertRecentlyVerified } from '../reverification';
import type { IssuedSession } from '../sessions/issued-session';
import type { SessionMeta } from '../sessions/refresh-cookie';
import { sessionEnded, type SessionPrincipal } from '../sessions/session-principal';
import { endOtherSessions } from '../sessions/session-rows';
import { SessionStore, type StepCarry } from '../sessions/session-store';
import { isEnrolled } from '../two-step/second-factors';
import { reverifyWithSecondFactor } from '../two-step/two-step-errors';
import { waysInAt } from '../ways-in';
import { FlowBotChecks } from './flow-bot-checks';
import {
  EmailScopeMissingError,
  EmailUnconfirmedError,
  type IdentityConnector,
  type IdpClaims,
  OidcRejectedError,
  OidcStaleSignInError,
  OidcUnavailableError,
} from './identity-connector';
import { SignInConnectors } from './sign-in-connectors';

const STATE_TTL_MS = 10 * 60_000;
const MAX_NAME_LENGTH = 80;

/** What the browser needs to send the person to their provider. */
export interface FlowStart {
  authorize_url: string;
  state: string;
}

/** The callback's answer, exactly as the provider sent it to the tab that started the flow. */
export interface FlowAnswer {
  code: string;
  state: string;
  binding: string;
  iss?: string;
}

interface ConsumedState {
  state_hash: string;
  nonce: string;
  code_verifier: string;
  binding_hash: string;
  purpose: OidcFlowPurpose;
  provider: SignInProviderId;
  user_id: string | null;
  session_id: string | null;
  invite_token: string | null;
  created_at: Date;
}

/** Which flow an answer must belong to: its purpose, and the account and session a flow for a signed-in caller was started by. */
interface FlowOwner {
  purpose: OidcFlowPurpose;
  userId: string | null;
  sessionId: string | null;
}

/** The account a sign-in enters: one it made, with the org its invite joined, or one it already had, whose invite is accepted with its session. */
type Entered =
  { user: UserEntity; made: true; joined: { org_id: string } | null } | { user: UserEntity; made: false };

/** An account held under its row for a link or unlink, and whether its address is its own, so it is emailed there. */
interface LockedAccount {
  user: UserEntity;
  ownsAddress: boolean;
}

// The session a flow confirms ended, or was given a new id, since the guard accepted it.
const namesNoSession = (err: unknown): boolean =>
  (err as { constraint?: unknown } | null)?.constraint === 'oidc_login_states_session_id_fkey';

const SIGNING_IN: FlowOwner = { purpose: 'sign_in', userId: null, sessionId: null };

/** Each provider as a sentence starts with it, and as one names it. */
const NAMED: Record<SignInProviderId, { title: string; within: string; account: string }> = {
  oidc: { title: 'Single sign-on', within: 'single sign-on', account: 'That identity' },
  google: { title: 'Google', within: 'Google', account: 'That Google account' },
  github: { title: 'GitHub', within: 'GitHub', account: 'That GitHub account' },
};

const UNCONFIRMED: Record<SignInProviderId, string> = {
  oidc: 'Your identity provider did not confirm your email address (the email_verified claim), so this instance cannot check its domain.',
  google: 'Google has not confirmed the email address on this Google account.',
  github:
    'GitHub has no verified primary email address for this account — verify one at github.com/settings/emails, then try again.',
};

const UNUSABLE: Record<SignInProviderId, string> = {
  oidc: 'Your identity provider did not send a usable email address (the email claim) — ask your operator to release it.',
  google:
    "Mail can't be delivered to the address on this Google account, so Sarati can't use it — choose another Google account.",
  github:
    "Mail can't be delivered to your primary GitHub email address, so Sarati can't use it — make another verified address primary at github.com/settings/emails, then try again.",
};

const SIGN_OUT_AT_PROVIDER =
  'Your identity provider did not ask you to sign in again — sign out at the provider, then try again.';

/** What a flow that asked the provider to sign the person in again was doing, and what they are told when it did not. */
const NOT_SIGNED_IN_AGAIN: Record<OidcFlowPurpose, { doing: string; detail: string }> = {
  sign_in: { doing: 'signing in', detail: SIGN_OUT_AT_PROVIDER },
  link: { doing: 'connecting an account', detail: SIGN_OUT_AT_PROVIDER },
  reverify: {
    doing: "confirming it's you",
    detail:
      "Your identity provider did not ask you to sign in again, so Sarati can't confirm it's you this way — sign out of Sarati, sign in again, and try within 10 minutes.",
  },
};

function refusal(status: number, code: string, detail: string): DomainError {
  return new DomainError(detail, status, { code });
}

const stateInvalid = (): DomainError =>
  refusal(
    400,
    'oidc_state_invalid',
    'This sign-in expired, was already used, or started in another tab — start again.',
  );

const notLinked = (provider: SignInProviderId): DomainError =>
  refusal(404, 'oidc_not_linked', `${NAMED[provider].title} is not connected to this account.`);

const disconnectedMeanwhile = (provider: SignInProviderId): DomainError =>
  refusal(
    401,
    'oidc_not_linked',
    `${NAMED[provider].title} was disconnected from its Sarati account while you were signing in — sign in another way.`,
  );

const alreadyLinked = (provider: SignInProviderId): DomainError =>
  refusal(409, 'oidc_already_linked', `${NAMED[provider].title} is already connected to this account.`);

const unconfirmed = (provider: SignInProviderId): DomainError =>
  refusal(403, 'oidc_email_unverified', UNCONFIRMED[provider]);

const emailMissing = (provider: SignInProviderId): DomainError =>
  refusal(403, 'oidc_email_missing', UNUSABLE[provider]);

function hashOf(value: string, encoding: 'hex' | 'base64url'): string {
  return createHash('sha256').update(value).digest(encoding);
}

function bindingMatches(binding: string, bindingHash: string): boolean {
  const presented = Buffer.from(hashOf(binding, 'base64url'));
  const held = Buffer.from(bindingHash);
  return presented.length === held.length && timingSafeEqual(presented, held);
}

function usableEmail(raw: string | null): string | null {
  return raw === null ? null : acceptedAddress(raw);
}

/** Every usable address the provider confirms, each as an account holds it. */
function confirmedAddresses(claims: IdpClaims): string[] {
  const usable = claims.verifiedEmails.map(usableEmail).filter((email): email is string => email !== null);
  return [...new Set(usable)];
}

/** The provider's confirmed primary address as an account holds it, or null when it confirms none or mail cannot be delivered to it. */
function primaryAddress(claims: IdpClaims): string | null {
  return usableEmail(claims.verifiedEmails[0] ?? null);
}

function displayName(claims: IdpClaims, email: string): string {
  const local = email.split('@')[0] ?? email;
  const chosen = cleanName(claims.name ?? '') || cleanName(claims.preferredUsername ?? '') || local;
  return cutText(chosen, MAX_NAME_LENGTH).trim();
}

// An account with a password keeps the address it signs in by; one without follows its provider's confirmed email.
function addressToTake(user: UserEntity, verifiedEmail: string | null): string | null {
  if (verifiedEmail === null) return null;
  if (heldAddress(user.email) === verifiedEmail) return user.emailVerified ? null : user.email;
  return user.hashedPassword ? null : verifiedEmail;
}

/** Sign-in through an outside provider: an identity is keyed by (issuer, subject), an address never links or adopts an account, and org membership comes only from an invite (constitution row 32). */
@Injectable()
export class SignInService {
  private readonly logger = new Logger(SignInService.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
    private readonly connectors: SignInConnectors,
    private readonly admission: AdmissionService,
    private readonly orgManagement: OrgManagementService,
    private readonly orgs: OrgsService,
    private readonly events: EventsService,
    private readonly sessions: SessionStore,
    private readonly dispatcher: MailDispatcher,
    private readonly botCheck: BotCheck,
    private readonly flowChecks: FlowBotChecks,
  ) {}

  private get env(): EnvConfig {
    return this.config.get('env', { infer: true });
  }

  /** Begin a sign-in, asking Cloudflare about a Google or GitHub sign-in's bot check while its token lives, without waiting for the answer: only a sign-in that would make an account reads it, so an account that exists never waits on Cloudflare. */
  async start(
    provider: SignInProviderId,
    input: { bindingHash: string; inviteToken?: string; chooseAccount?: boolean; botToken?: string },
    remoteIp: string | null = null,
  ): Promise<FlowStart> {
    const connector = this.connector(provider);
    return this.begin(connector, {
      owner: SIGNING_IN,
      inviteToken: input.inviteToken?.trim() || null,
      bindingHash: input.bindingHash,
      chooseAccount: input.chooseAccount === true,
      botCheck:
        provider !== 'oidc' && input.botToken && this.botCheck.siteKey
          ? { token: input.botToken, key: randomUUID(), remoteIp }
          : null,
    });
  }

  async complete(provider: SignInProviderId, answer: FlowAnswer, meta: SessionMeta): Promise<SignInAnswer> {
    const connector = this.connector(provider);
    const flow = await this.consume(provider, answer, SIGNING_IN);
    const claims = await this.redeem(connector, answer, flow);
    const email = provider === 'oidc' ? this.admitted(claims) : null;
    const entered =
      provider === 'oidc'
        ? await this.enterDirectory(connector, claims, email, flow.invite_token)
        : await this.enterPublic(connector, claims, flow, meta.ip);
    const issuer = connector.provider.issuerKey;
    const verified = claims.emailVerified ? email : null;
    const follows = !entered.made && addressToTake(entered.user, verified) !== null;
    const carry: StepCarry = {
      invite: entered.made ? null : flow.invite_token,
      address: follows ? verified : null,
    };
    const open = (within?: EntityManager) =>
      this.sessions.openWith(
        entered.user.id,
        { method: 'oidc', idp: issuer, subject: claims.subject },
        meta,
        async (em, opened) => {
          await this.recordOpened(em, answer.state, opened.sessionId);
          if (opened.pending) return { user: entered.user, joined: null };
          if (entered.made) return { user: entered.user, joined: entered.joined };
          return this.signedIn(em, { userId: entered.user.id, issuer, ...carry });
        },
        within,
        carry,
      );
    // Under the admission lock a disconnect and every confirmation take first, so an address moves, and an invite is judged, with the session or not at all.
    const opened = follows || carry.invite !== null ? await this.admission.admitting(open) : await open();
    if (opened === 'account_deleted') throw refusal(401, 'account_deleted', ACCOUNT_DELETED);
    if (opened === 'judged_lapsed') throw disconnectedMeanwhile(provider);
    return answerSignIn(opened.session, opened.alongside.user, opened.alongside.joined);
  }

  /** What a provider sign-in of an account it did not make does once its session begins, in that session's transaction: take the address it follows, record the sign-in on its identity, and accept the invite it carried. */
  async signedIn(
    em: EntityManager,
    input: { userId: string; issuer: string } & StepCarry,
  ): Promise<{ user: UserEntity; joined: { org_id: string } | null }> {
    const user = input.address
      ? await this.followAddress(em, input.issuer, input.userId, input.address)
      : await this.liveAccount(em, input.userId);
    await rawMutate(
      em,
      `UPDATE user_identities SET last_login_at = now() WHERE user_id = $1 AND issuer = $2`,
      [user.id, input.issuer],
    );
    const joined = input.invite ? await this.orgManagement.acceptInviteWith(em, user.id, input.invite) : null;
    return { user, joined };
  }

  /** End the session a sign-in this tab began opened for a browser that never got its answer, unless it is `keep`, the one this browser holds; a sign-in still under way then opens none. */
  async abandon(
    provider: SignInProviderId,
    input: { state: string; binding: string; keep: string | null },
  ): Promise<void> {
    const stateHash = hashOf(input.state, 'hex');
    await this.dataSource.transaction(async (em) => {
      const [flow] = await rawQuery<{
        binding_hash: string;
        provider: string;
        purpose: string;
        opened_session_id: string | null;
      }>(
        em,
        `SELECT binding_hash, provider, purpose, opened_session_id FROM oidc_login_states
          WHERE state_hash = $1 FOR UPDATE`,
        [stateHash],
      );
      const ours =
        flow?.provider === provider &&
        flow.purpose === 'sign_in' &&
        bindingMatches(input.binding, flow.binding_hash);
      if (!ours) return;
      await rawMutate(em, 'DELETE FROM oidc_login_states WHERE state_hash = $1', [stateHash]);
      const opened = flow.opened_session_id;
      if (opened && opened !== input.keep) await this.sessions.endOpened(opened, 'signed_out', em);
    });
  }

  // Waits for an abandon holding the flow's row; once it deleted the row the sign-in opens nothing.
  private async recordOpened(em: EntityManager, state: string, sessionId: string): Promise<void> {
    const recorded = await rawMutateReturning(
      em,
      'UPDATE oidc_login_states SET opened_session_id = $2 WHERE state_hash = $1 RETURNING state_hash',
      [hashOf(state, 'hex'), sessionId],
    );
    if (recorded.length === 0) throw stateInvalid();
  }

  /** Confirm the caller is still the holder of its session by signing in again at a provider it is connected to. */
  async reverifyStart(
    provider: SignInProviderId,
    principal: SessionPrincipal,
    bindingHash: string,
  ): Promise<FlowStart> {
    const connector = this.connector(provider);
    if (!(await this.identityOf(this.dataSource.manager, principal.user.id, connector))) {
      throw notLinked(provider);
    }
    if (await isEnrolled(sqlOver(this.dataSource.manager), principal.user.id))
      throw reverifyWithSecondFactor();
    return this.begin(connector, {
      owner: { purpose: 'reverify', userId: principal.user.id, sessionId: principal.sessionId },
      inviteToken: null,
      bindingHash,
      chooseAccount: false,
    }).catch((err: unknown) => {
      throw namesNoSession(err) ? sessionEnded() : err;
    });
  }

  /** Finish {@link reverifyStart}: the identity the provider answers with must be this account's, and the session is then stamped as just verified. */
  async reverifyComplete(
    provider: SignInProviderId,
    principal: SessionPrincipal,
    answer: FlowAnswer,
  ): Promise<IssuedSession> {
    const connector = this.connector(provider);
    const flow = await this.consume(provider, answer, {
      purpose: 'reverify',
      userId: principal.user.id,
      sessionId: principal.sessionId,
    });
    const claims = await this.redeem(connector, answer, flow);
    const identity = await this.dataSource.manager.findOne(UserIdentityEntity, {
      where: { issuer: connector.provider.issuerKey, subject: claims.subject },
    });
    if (identity?.userId !== principal.user.id) {
      throw refusal(
        403,
        'oidc_identity_mismatch',
        'That sign-in is not the one connected to this account — sign in at your provider as this account, then try again.',
      );
    }
    const enrolled = () => isEnrolled(sqlOver(this.dataSource.manager), principal.user.id);
    if (await enrolled()) throw reverifyWithSecondFactor();
    const stamped = await this.sessions.stamp(principal.user.id, principal.sessionId, 'provider');
    if (stamped) return stamped;
    throw (await enrolled()) ? reverifyWithSecondFactor() : sessionEnded();
  }

  /** Connect a provider to the caller's account, once its session confirmed it's them within ten minutes. */
  async linkStart(
    provider: SignInProviderId,
    principal: SessionPrincipal,
    input: { bindingHash: string },
  ): Promise<FlowStart> {
    const connector = this.connector(provider);
    assertRecentlyVerified(principal);
    const user = principal.user;
    if (await this.identityOf(this.dataSource.manager, user.id, connector)) throw alreadyLinked(provider);
    return this.begin(connector, {
      owner: { purpose: 'link', userId: user.id, sessionId: null },
      inviteToken: null,
      bindingHash: input.bindingHash,
      chooseAccount: false,
    });
  }

  /** Finish {@link linkStart} under the admission lock and the account's row, then email the account that the provider now signs in to it. */
  async linkComplete(
    provider: SignInProviderId,
    user: UserEntity,
    answer: FlowAnswer,
  ): Promise<{ connected: true; email: string | null }> {
    const connector = this.connector(provider);
    const flow = await this.consume(provider, answer, { purpose: 'link', userId: user.id, sessionId: null });
    const claims = await this.redeem(connector, answer, flow);
    const email = provider === 'oidc' ? this.admitted(claims) : primaryAddress(claims);
    const issuer = connector.provider.issuerKey;
    const linked = await this.admission.admitting(async (em) => {
      const account = await this.lockedAccount(em, user.id);
      const holder = await em.findOne(UserIdentityEntity, { where: { issuer, subject: claims.subject } });
      if (holder?.userId === user.id) throw alreadyLinked(provider);
      if (holder) {
        throw refusal(
          409,
          'oidc_identity_in_use',
          `${NAMED[provider].account} already signs in to another account.`,
        );
      }
      if (await this.identityOf(em, user.id, connector)) throw alreadyLinked(provider);
      const identityId = newId();
      await em.insert(UserIdentityEntity, {
        id: identityId,
        userId: user.id,
        issuer,
        subject: claims.subject,
        emailAtLink: email,
        createdAt: now(),
        lastLoginAt: null,
      });
      await this.emitFor(em, user.id, 'user.identity_linked', { issuer });
      return { account, identityId };
    });
    this.notify(linked.account, 'method_connected', linked.identityId, (frontendUrl) =>
      methodConnectedMail({ provider, as: email, frontendUrl }),
    );
    return { connected: true, email };
  }

  /** Disconnect a provider, once the caller confirmed it's them, ending every other session it opened and answering the caller's under a new id; refused while it is the account's last usable way in, asked under the admission lock and the account's row so two disconnects take turns; the account is emailed once it commits. */
  async unlink(provider: SignInProviderId, principal: SessionPrincipal): Promise<IssuedSession> {
    const connector = this.connector(provider);
    assertRecentlyVerified(principal);
    const userId = principal.user.id;
    const issuer = connector.provider.issuerKey;
    const unlinked = await this.admission.admitting(async (em) => {
      const account = await this.lockedAccount(em, userId);
      const { user } = account;
      const identities = await em.find(UserIdentityEntity, { where: { userId } });
      const held = identities.find((identity) => identity.issuer === issuer);
      if (!held) throw notLinked(provider);
      const configured = this.connectors.issuerKeys;
      const remains =
        (user.hashedPassword !== null && this.env.localAuthEnabled) ||
        identities.some((identity) => identity !== held && configured.has(identity.issuer));
      if (!remains) {
        throw refusal(
          409,
          'oidc_last_sign_in_method',
          `${NAMED[provider].title} is the only way into this account, so it cannot be disconnected.`,
        );
      }
      await em.delete(UserIdentityEntity, { id: held.id });
      const others = await endOtherSessions(sqlOver(em), {
        userId,
        keep: principal.sessionId,
        reason: 'provider_disconnected',
        openedBy: issuer,
        secretKey: this.env.secretKey,
      });
      if (!others) throw sessionEnded();
      await this.emitFor(em, userId, 'user.identity_unlinked', { issuer });
      return { account, identityId: held.id, kept: others.kept };
    });
    this.notify(unlinked.account, 'method_disconnected', unlinked.identityId, (frontendUrl) =>
      methodDisconnectedMail({ provider, frontendUrl }),
    );
    return unlinked.kept;
  }

  // Sent after the change commits, never under the admission lock, and only to an address {@link noticeTo} takes.
  private notify(
    account: LockedAccount,
    purpose: 'method_connected' | 'method_disconnected',
    identityId: string,
    compose: (frontendUrl: string) => MailContent,
  ): void {
    const to = noticeTo(account.user.email, account.ownsAddress);
    if (!to) return;
    const { frontendUrl } = this.env;
    this.dispatcher.dispatch(
      { purpose, ref: identityId, to, idempotencyKey: `${purpose}:${identityId}` },
      () => Promise.resolve(compose(frontendUrl)),
    );
  }

  private connector(provider: SignInProviderId): IdentityConnector {
    const connector = this.connectors.of(provider);
    if (!connector) {
      throw refusal(
        404,
        'oidc_disabled',
        provider === 'oidc'
          ? 'Single sign-on is not configured on this instance.'
          : `Sign-in with ${NAMED[provider].title} is not configured on this instance.`,
      );
    }
    return connector;
  }

  private async begin(
    connector: IdentityConnector,
    flow: {
      owner: FlowOwner;
      inviteToken: string | null;
      bindingHash: string;
      chooseAccount: boolean;
      botCheck?: { token: string; key: string; remoteIp: string | null } | null;
    },
  ): Promise<FlowStart> {
    const state = randomToken(32);
    const nonce = randomToken(32);
    const codeVerifier = randomToken(32);
    const startedAt = now();
    const authorizeUrl = await this.viaProvider(connector.provider.id, 'sign_in', () =>
      connector.authorizeUrl({
        state,
        nonce,
        codeVerifier,
        reauthenticate: flow.owner.purpose !== 'sign_in',
        chooseAccount: flow.chooseAccount,
        startedAt,
      }),
    );
    const em = this.dataSource.manager;
    await rawMutate(
      em,
      `DELETE FROM oidc_login_states
        WHERE expires_at < now() AND (spent_at IS NULL OR spent_at < now() - make_interval(secs => $1))`,
      [STATE_TTL_MS / 1000],
    );
    const stateHash = hashOf(state, 'hex');
    await em.insert(OidcLoginStateEntity, {
      stateHash,
      nonce,
      codeVerifier,
      bindingHash: flow.bindingHash,
      purpose: flow.owner.purpose,
      provider: connector.provider.id,
      userId: flow.owner.userId,
      sessionId: flow.owner.sessionId,
      inviteToken: flow.inviteToken,
      botToken: flow.botCheck?.token ?? null,
      botCheckKey: flow.botCheck?.key ?? null,
      createdAt: startedAt,
      expiresAt: new Date(startedAt.getTime() + STATE_TTL_MS),
    });
    if (flow.botCheck) {
      const { token, key, remoteIp } = flow.botCheck;
      this.flowChecks.begin(stateHash, token, key, remoteIp);
    }
    return { authorize_url: authorizeUrl, state };
  }

  /** Spend the flow's state — single use, before any other check, expiring then for an earlier release but kept a further 10 minutes so the tab can still {@link abandon} it — and refuse it, indistinguishably, unless it is this flow's and was begun by the provider whose callback answers. */
  private async consume(
    provider: SignInProviderId,
    answer: FlowAnswer,
    owner: FlowOwner,
  ): Promise<ConsumedState> {
    const [row] = await rawMutateReturning<ConsumedState>(
      this.dataSource.manager,
      `UPDATE oidc_login_states SET spent_at = now(), expires_at = now()
        WHERE state_hash = $1 AND spent_at IS NULL AND expires_at > now()
       RETURNING state_hash, nonce, code_verifier, binding_hash, purpose, provider, user_id, session_id, invite_token,
                 created_at`,
      [hashOf(answer.state, 'hex')],
    );
    const valid =
      row !== undefined &&
      row.provider === provider &&
      row.purpose === owner.purpose &&
      row.user_id === owner.userId &&
      row.session_id === owner.sessionId &&
      bindingMatches(answer.binding, row.binding_hash);
    if (!valid) throw stateInvalid();
    return row;
  }

  private redeem(connector: IdentityConnector, answer: FlowAnswer, flow: ConsumedState): Promise<IdpClaims> {
    return this.viaProvider(connector.provider.id, flow.purpose, () =>
      connector.redeem(
        { code: answer.code, ...(answer.iss === undefined ? {} : { iss: answer.iss }) },
        {
          state: answer.state,
          nonce: flow.nonce,
          codeVerifier: flow.code_verifier,
          reauthenticate: flow.purpose !== 'sign_in',
          chooseAccount: false,
          startedAt: new Date(flow.created_at),
        },
      ),
    );
  }

  /** The connector's failures as the codes the client acts on; the exact reason goes to the operator log only. */
  private async viaProvider<T>(
    provider: SignInProviderId,
    purpose: OidcFlowPurpose,
    work: () => Promise<T>,
  ): Promise<T> {
    try {
      return await work();
    } catch (err) {
      throw this.providerRefusal(provider, purpose, err) ?? err;
    }
  }

  private providerRefusal(
    provider: SignInProviderId,
    purpose: OidcFlowPurpose,
    err: unknown,
  ): DomainError | null {
    const title = NAMED[provider].title;
    if (err instanceof OidcUnavailableError) {
      this.logger.warn(`${title} unavailable: ${err.message}`);
      return refusal(
        502,
        'oidc_unavailable',
        provider === 'oidc'
          ? 'The identity provider could not be reached — try again.'
          : `${title} could not be reached — try again.`,
      );
    }
    if (!(err instanceof OidcRejectedError)) return null;
    if (err instanceof OidcStaleSignInError) {
      const stale = NOT_SIGNED_IN_AGAIN[purpose];
      this.logger.warn(`${title} refused ${stale.doing}: ${err.message}`);
      return refusal(401, 'oidc_reauthentication_required', stale.detail);
    }
    this.logger.warn(`${title} refused: ${err.message}`);
    if (err instanceof EmailUnconfirmedError) return unconfirmed(provider);
    if (err instanceof EmailScopeMissingError) {
      return refusal(
        403,
        'github_email_scope_missing',
        'GitHub did not share your email addresses with Sarati — try again, and allow access to them.',
      );
    }
    return refusal(
      401,
      'oidc_token_rejected',
      `${provider === 'oidc' ? "The identity provider's" : `${title}'s`} answer could not be verified — try again.`,
    );
  }

  /** The `oidc` door's verified email when OIDC_ALLOWED_DOMAINS admits it, or whatever usable email there is when it is unset. */
  private admitted(claims: IdpClaims): string | null {
    const email = usableEmail(claims.email);
    const domains = this.env.oidcAllowedDomainList;
    if (domains.length === 0) return email;
    if (!claims.emailVerified) throw unconfirmed('oidc');
    if (!email) throw emailMissing('oidc');
    if (!domains.includes(mailDomainOf(email)!)) {
      throw refusal(
        403,
        'oidc_domain_not_allowed',
        "Your email address's domain is not one this instance admits.",
      );
    }
    return email;
  }

  /** The `oidc` door: a known identity's account, or a new account its provider vouches for. */
  private async enterDirectory(
    connector: IdentityConnector,
    claims: IdpClaims,
    email: string | null,
    inviteToken: string | null,
  ): Promise<Entered> {
    const issuer = connector.provider.issuerKey;
    const known = await this.userOf(this.dataSource.manager, issuer, claims.subject);
    if (known) return { user: known, made: false };
    return this.admission.admitting(async (em): Promise<Entered> => {
      const raced = await this.userOf(em, issuer, claims.subject);
      if (raced) return { user: raced, made: false };
      if (!email) throw emailMissing('oidc');
      if (claims.emailVerified && (await this.admission.addressHeld(em, email))) {
        throw await this.accountExists(em, 'oidc', email);
      }
      const first = await this.admission.isFirstAccount(em);
      const user = await this.admission.createAccount(em, {
        email,
        name: displayName(claims, email),
        hashedPassword: null,
        emailVerified: claims.emailVerified,
        emailVouched: false,
        identity: { provider: 'oidc', issuer, subject: claims.subject, emailAtLink: email },
        admission: await this.admission.decide(em, { door: 'oidc' }),
      });
      const joined = inviteToken ? await this.orgManagement.acceptInviteWith(em, user.id, inviteToken) : null;
      this.logger.log(
        `single sign-on account ${user.id} created${first ? ' — the first on this instance' : ''}`,
      );
      return { user, made: true, joined };
    });
  }

  /** Google or GitHub: a known identity's account, or a new one at a confirmed address — the invite's when the provider confirms it, else the primary — whose mailbox no account holds, that the one admission rule admits, and, where there is a bot check, whose sign-in Cloudflare vouched for as it began, read only once every other answer would make the account, and never under the admission lock. */
  private async enterPublic(
    connector: IdentityConnector,
    claims: IdpClaims,
    flow: ConsumedState,
    ip: string | null,
  ): Promise<Entered> {
    const { issuerKey: issuer } = connector.provider;
    const known = await this.userOf(this.dataSource.manager, issuer, claims.subject);
    if (known) return { user: known, made: false };
    if (claims.verifiedEmails.length === 0) throw unconfirmed(connector.provider.id);
    if (!this.botCheck.siteKey) return (await this.enterNew(connector, claims, flow, true))!;
    const raced = await this.enterNew(connector, claims, flow, false);
    if (raced) return raced;
    await this.flowChecks.assertVouched(flow.state_hash, ip);
    return (await this.enterNew(connector, claims, flow, true))!;
  }

  // Unvouched, it makes nothing: it answers the account a racing sign-in made, refuses, or returns null once the account may be made.
  private enterNew(
    connector: IdentityConnector,
    claims: IdpClaims,
    flow: ConsumedState,
    vouched: boolean,
  ): Promise<Entered | null> {
    const inviteToken = flow.invite_token;
    const { id: provider, issuerKey: issuer } = connector.provider;
    const confirmed = confirmedAddresses(claims);
    return this.admission.admitting(async (em): Promise<Entered | null> => {
      const raced = await this.userOf(em, issuer, claims.subject);
      if (raced) return { user: raced, made: false };
      const invited = inviteToken ? await this.admission.invitedAddress(em, inviteToken) : null;
      const email = invited && confirmed.includes(invited) ? invited : primaryAddress(claims);
      if (!email) throw emailMissing(provider);
      if (await this.admission.holds(em, email)) throw await this.accountExists(em, provider, email);
      const admission = await this.admission.decide(em, { door: provider, email, inviteToken });
      if (!vouched) return null;
      const user = await this.admission.createAccount(em, {
        email,
        name: displayName(claims, email),
        hashedPassword: null,
        emailVerified: true,
        emailVouched: false,
        identity: { provider, issuer, subject: claims.subject, emailAtLink: email },
        admission,
      });
      const joined = admission.invite
        ? await this.orgManagement.redeemInvite(em, user.id, admission.invite)
        : null;
      this.logger.log(`${NAMED[provider].title} account ${user.id} created`);
      return { user, made: true, joined };
    });
  }

  /** 409 for a new identity at an address another account holds: it never links or adopts, and names that account's ways in, which the asker may know since its provider proved the address. */
  private async accountExists(
    em: EntityManager,
    provider: SignInProviderId,
    email: string,
  ): Promise<DomainError> {
    return new DomainError(
      `An account with this email already exists. Sign in to it and connect ${NAMED[provider].within} in Settings.`,
      409,
      { code: 'oidc_account_exists', provider, ways_in: await waysInAt(em, this.env, email) },
    );
  }

  /** The account this subject signs in as at `issuer`. */
  private async userOf(em: EntityManager, issuer: string, subject: string): Promise<UserEntity | null> {
    const identity = await em.findOne(UserIdentityEntity, { where: { issuer, subject } });
    if (!identity) return null;
    return em.findOneOrFail(UserEntity, { where: { id: identity.userId } });
  }

  /** In the transaction that opens the sign-in's session, under the admission lock it took first, give the account the address {@link addressToTake} names for the one its provider verified, unless another account holds it, keeping the one it moves away from as one it left (`recordLeaving`) if it held it confirmed. */
  private async followAddress(
    em: EntityManager,
    issuer: string,
    userId: string,
    verifiedEmail: string,
  ): Promise<UserEntity> {
    const user = await this.liveAccount(em, userId);
    const address = addressToTake(user, verifiedEmail);
    if (!address || (await this.admission.addressHeld(em, address, user.id))) return user;
    const moved = address !== user.email;
    if (moved)
      await recordLeaving(sqlOver(em), user.id, { email: user.email, confirmed: user.emailVerified });
    await em.update(
      UserEntity,
      { id: user.id },
      { email: address, emailVerified: true, emailVouched: false, updatedAt: now() },
    );
    if (moved) await this.emitFor(em, user.id, 'user.email_changed', { issuer });
    return Object.assign(user, { email: address, emailVerified: true, emailVouched: false });
  }

  /** The account `userId`, refused once a deletion has marked it — asked under the admission lock the mark takes first, so the two take turns. */
  private async liveAccount(em: EntityManager, userId: string): Promise<UserEntity> {
    const user = await em.findOne(UserEntity, { where: { id: userId, deletedAt: IsNull() } });
    if (!user) throw refusal(401, 'account_deleted', ACCOUNT_DELETED);
    return user;
  }

  /** {@link liveAccount}, its row held until the caller's transaction ends, and whether its address is its own. */
  private async lockedAccount(em: EntityManager, userId: string): Promise<LockedAccount> {
    const [row] = await rawQuery<{ owns_address: boolean }>(
      em,
      `SELECT ${ownAddressSql('u', '$2')} AS owns_address FROM users u
        WHERE u.id = $1 AND ${liveAccountSql('u')} FOR NO KEY UPDATE OF u`,
      [userId, this.env.openSignup],
    );
    return { user: await this.liveAccount(em, userId), ownsAddress: row?.owns_address === true };
  }

  private identityOf(
    em: EntityManager,
    userId: string,
    connector: IdentityConnector,
  ): Promise<UserIdentityEntity | null> {
    return em.findOne(UserIdentityEntity, { where: { userId, issuer: connector.provider.issuerKey } });
  }

  private async emitFor(
    em: EntityManager,
    userId: string,
    type: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const personal = await this.orgs.personalOrgOf(em, userId);
    await this.events.emit(em, {
      orgId: personal?.id ?? null,
      actorUserId: userId,
      type,
      subjectType: 'user',
      subjectId: userId,
      payload,
    });
  }
}
