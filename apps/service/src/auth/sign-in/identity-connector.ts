import { BoundedRequestError, boundedRequest, type BoundedAnswer } from '../../common/bounded-request';
import type { SignInProviderConfig } from '../../config/sign-in-providers';

/** The provider could not be reached or answered with something unusable — the operator log names which. */
export class OidcUnavailableError extends Error {}

/** The provider refused the grant, or its answer failed verification — the operator log names which check. */
export class OidcRejectedError extends Error {}

/** The provider did not show that it signed the person in after the flow began, though asked to. */
export class OidcStaleSignInError extends OidcRejectedError {}

/** The provider confirms no address the person holds. */
export class EmailUnconfirmedError extends OidcRejectedError {}

/** GitHub was not granted `user:email`, so it does not say which addresses the person confirmed. */
export class EmailScopeMissingError extends OidcRejectedError {}

/** Who the provider vouched for. */
export interface IdpClaims {
  subject: string;
  email: string | null;
  emailVerified: boolean;
  /** Every address the provider confirms the person holds, its primary first. */
  verifiedEmails: string[];
  name: string | null;
  preferredUsername: string | null;
}

/** One sign-in flow as a provider sees it. */
export interface ConnectorFlow {
  state: string;
  nonce: string;
  codeVerifier: string;
  /** The provider must show a sign-in made for this flow: a link or a re-verification. */
  reauthenticate: boolean;
  /** The person asked to pick another account at the provider. */
  chooseAccount: boolean;
  /** When the flow began. */
  startedAt: Date;
}

/** One provider's half of a sign-in: where to send the browser, and the identity its answer proves. */
export interface IdentityConnector {
  readonly provider: SignInProviderConfig;
  /** The authorization request for `flow`. */
  authorizeUrl(flow: ConnectorFlow): Promise<string>;
  /** Redeem the provider's answer to `flow` for a verified identity. */
  redeem(answer: { code: string; iss?: string }, flow: ConnectorFlow): Promise<IdpClaims>;
  /** Drop anything cached about the provider, so the next flow reads it afresh; absent where nothing is cached. */
  forget?(): void;
}

/** One back-channel call to a provider, every failure to get an answer an {@link OidcUnavailableError}. */
export async function providerCall(
  url: string,
  init: { method: 'GET' | 'POST' | 'DELETE'; headers: Record<string, string>; body?: string },
): Promise<BoundedAnswer> {
  try {
    return await boundedRequest(url, init);
  } catch (err) {
    if (err instanceof BoundedRequestError) throw new OidcUnavailableError(err.message);
    throw err;
  }
}
