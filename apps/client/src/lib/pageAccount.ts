import { accountOf, localSessionUserId } from "@/lib/localSession";

let account: string | null;
let loadingFor: string | null;
let left: boolean;

/** This page is loaded, for whoever this browser is signed in to now. */
export function pageLoads(): void {
  account = loadingFor = localSessionUserId();
  left = false;
}

// As the page's first script finds this browser, before anything on it asks the service.
pageLoads();

/** Whom this page was loaded for; null for nobody, as on a sign-in screen. */
export const pageAccount = (): string | null => account;

/** Whether this page loads again because the person it was loaded for has left this browser. */
export const itsPersonLeft = (): boolean => left;

/** Load this page again for `now`, once however often it is asked. */
export function loadPageAgain(now: string | null): void {
  if (now === loadingFor) return;
  loadingFor = now;
  left = true;
  window.location.reload();
}

/** Whether `token` is another account's than this page was loaded for, which then loads again as theirs; never on a page loaded for nobody. */
export function yieldsTo(token: string | null): boolean {
  const theirs = token && accountOf(token);
  if (!account || !theirs || theirs === account) return false;
  loadPageAgain(theirs);
  return true;
}

/** Whoever signs in on this page has it until it lands them on one of their own. */
export function givePageTo(token: string): void {
  account = accountOf(token);
}
