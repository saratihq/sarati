import type { SignInProvider } from "@/api/client";

/** Every provider, in the order a screen lists them. */
export const SIGN_IN_PROVIDERS: readonly SignInProvider[] = ["google", "github", "oidc"];

/** A provider's name as a heading or a settings row shows it. */
export const PROVIDER_TITLE: Record<SignInProvider, string> = {
  google: "Google",
  github: "GitHub",
  oidc: "Single sign-on",
};

/** A provider's name inside a sentence. */
export const PROVIDER_NAME: Record<SignInProvider, string> = {
  google: "Google",
  github: "GitHub",
  oidc: "single sign-on",
};

/** Where a provider sends the person to sign in, as copy names it. */
export const PROVIDER_PLACE: Record<SignInProvider, string> = {
  google: "Google",
  github: "GitHub",
  oidc: "your identity provider",
};

export const continueWith = (provider: SignInProvider): string => `Continue with ${PROVIDER_NAME[provider]}`;

export function isSignInProvider(value: unknown): value is SignInProvider {
  return typeof value === "string" && (SIGN_IN_PROVIDERS as readonly string[]).includes(value);
}

/** Words joined as a sentence offers them: "a", "a or b", "a, b or c". */
export const orList = (words: readonly string[]): string =>
  words.length < 2 ? (words[0] ?? "") : `${words.slice(0, -1).join(", ")} or ${words.at(-1)}`;

/** Providers named as a sentence offers them: "Google, GitHub or single sign-on". */
export const providerList = (providers: readonly SignInProvider[]): string =>
  orList(providers.map((p) => PROVIDER_NAME[p]));

/** Where those providers sign a person in: "Google or your identity provider". */
export const placeList = (providers: readonly SignInProvider[]): string =>
  orList(providers.map((p) => PROVIDER_PLACE[p]));

// Persisted: the issuer keys the service stores Google and GitHub sessions under.
const ISSUER: Record<string, SignInProvider> = {
  "https://accounts.google.com": "google",
  "https://github.com": "github",
};

/** The provider a session's issuer is: Google, GitHub, or single sign-on for the instance's own. */
const providerOf = (idp: string | null): SignInProvider => (idp && ISSUER[idp]) || "oidc";

/** How a provider session's issuer reads in a list. */
export const issuerTitle = (idp: string | null): string => PROVIDER_TITLE[providerOf(idp)];

/** The same, inside a sentence. */
export const issuerName = (idp: string): string => PROVIDER_NAME[providerOf(idp)];

const CONNECT_OFFER_KEY = "sarati:connect-offer";

/** Remember, for the next sign-in in this tab, to offer connecting `provider`. */
export function offerConnect(provider: SignInProvider): void {
  try {
    window.sessionStorage.setItem(CONNECT_OFFER_KEY, provider);
  } catch {
    // Without storage the offer is skipped; Settings still lists Connect.
  }
}

/** The provider to offer connecting, if a sign-in in this tab left one. */
export function readConnectOffer(): SignInProvider | null {
  if (typeof window === "undefined") return null;
  try {
    const offered = window.sessionStorage.getItem(CONNECT_OFFER_KEY);
    return isSignInProvider(offered) ? offered : null;
  } catch {
    return null;
  }
}

/** Forget the offer, or only an offer of `provider` when one is named. */
export function dropConnectOffer(provider?: SignInProvider): void {
  try {
    if (provider && window.sessionStorage.getItem(CONNECT_OFFER_KEY) !== provider) return;
    window.sessionStorage.removeItem(CONNECT_OFFER_KEY);
  } catch {
    // Nothing was stored without storage.
  }
}

// Persisted: a reload of a provider's callback reads it back, since the provider's answer in its address was single use.
export const PROVIDER_CALLBACK_KEY = "sarati:provider-callback";

/** Forget the flow this tab's provider callback took up, and the failure it showed for it. */
export function forgetProviderCallback(): void {
  try {
    window.sessionStorage.removeItem(PROVIDER_CALLBACK_KEY);
  } catch {
    // Nothing was kept without storage.
  }
}
