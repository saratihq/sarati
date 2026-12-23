import { onActiveOrgChange, setActiveOrgId, type LocalSessionGrant } from "@/api/client";
import { signedOutKey } from "@/lib/drafts";
import { localSessionUserId, readLocalSession } from "@/lib/localSession";
import { itsPersonLeft, loadPageAgain, pageAccount, yieldsTo } from "@/lib/pageAccount";
import { safeReturnTo } from "@/lib/returnTo";
import { onChange, onSessionsChanged } from "@/lib/sessionsChanged";

/** Open a workspace's dashboard, null for the personal one, as a page of its own: the full load alone drops every cache scoped to the one before (see useOrgs). */
export function openWorkspace(orgId: string | null): void {
  setActiveOrgId(orgId);
  window.location.replace("/");
}

/** Land a sign-in on a page of its own, so nothing this one still holds of whoever was here before goes with it: in the workspace its invite just joined, else at `returnTo` ({@link safeReturnTo}). */
export function landSignedIn(grant: LocalSessionGrant | null, returnTo?: string): void {
  if (grant?.joined_org_id) return openWorkspace(grant.joined_org_id);
  window.location.replace(safeReturnTo(returnTo));
}

/** How long after another tab's word this one reads the cookie once more: the cookie comes by a way of its own, at times the slower one. */
export const COOKIE_LATE_MS = 500;

/** Keep this page to the account it was loaded for: it loads again, once, when another has signed in from another tab, as soon as this one is told, looked at or used; when its own signs out on purpose in one, never when a session just ends; and when the Back button brings it back after its own has left, or switched to another workspace. Answers how to stop. */
export function keepToOneAccount(): () => void {
  const loadedFor = pageAccount();
  let late: ReturnType<typeof setTimeout> | undefined;
  const look = () => void yieldsTo(readLocalSession());
  const signedInElsewhere = () => {
    look();
    clearTimeout(late);
    late = setTimeout(look, COOKIE_LATE_MS);
  };
  // Told once the service has ended that session, so it never waits for the cookie to agree.
  const signedOutElsewhere = () => loadPageAgain(null);
  let switched = false;
  const shownAgain = (e: PageTransitionEvent) => {
    if (!e.persisted) return;
    loadPageAgain(localSessionUserId());
    if (switched && !itsPersonLeft()) window.location.reload();
  };
  const stops = [onSessionsChanged(signedInElsewhere), onActiveOrgChange(() => (switched = true))];
  if (loadedFor) stops.push(onChange(signedOutKey(loadedFor), signedOutElsewhere));
  window.addEventListener("focus", look);
  document.addEventListener("visibilitychange", look);
  window.addEventListener("pageshow", shownAgain);
  return () => {
    stops.forEach((stop) => stop());
    clearTimeout(late);
    window.removeEventListener("focus", look);
    document.removeEventListener("visibilitychange", look);
    window.removeEventListener("pageshow", shownAgain);
  };
}
