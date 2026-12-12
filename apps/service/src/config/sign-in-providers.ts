/** A way in through an outside provider: the operator's own OpenID provider (`OIDC_*`), Google, or GitHub. */
export type SignInProviderId = 'oidc' | 'google' | 'github';

/** Every provider this build knows, in the order the sign-in screen shows them. */
export const SIGN_IN_PROVIDER_IDS: readonly SignInProviderId[] = ['google', 'github', 'oidc'];

/** The issuer every Google identity and session is stored under, wherever the service reaches Google. */
export const GOOGLE_ISSUER = 'https://accounts.google.com';

/** The issuer every GitHub identity and session is stored under. */
export const GITHUB_ISSUER = 'https://github.com';

/** GitHub's REST API. */
export const GITHUB_API_URL = 'https://api.github.com';

/** One provider the operator configured. */
export interface SignInProviderConfig {
  id: SignInProviderId;
  /** The issuer its identities and sessions are stored under; never follows a test seam. */
  issuerKey: string;
  clientId: string;
  clientSecret: string;
  /** Where it is reached: the OpenID issuer it is discovered at (`oidc`, `google`), or GitHub's web origin. */
  endpoint: string;
  /** GitHub's REST API; empty for the others. */
  apiUrl: string;
}

/** Where a provider sends the browser back; every operator registers it with the provider, so renaming one breaks sign-in. */
export function callbackPathOf(id: SignInProviderId): string {
  return `/auth/${id}/callback`;
}

/** Whether `issuer` is Google's, in either form its ID tokens name it. */
export function isGoogleIssuer(issuer: string): boolean {
  return issuer.replace(/\/+$/, '') === GOOGLE_ISSUER || issuer === new URL(GOOGLE_ISSUER).host;
}
