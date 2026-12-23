import { setActiveOrgId, type LocalSessionGrant } from "@/api/client";
import { signedOutKey } from "@/lib/drafts";
import { localSessionUserId } from "@/lib/localSession";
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

/** Keep this page to the account it was loaded for: it loads again once another signs in from another tab, once its own signs out on purpose in one, never when a session just ends, and when the Back button brings it back after its own has left; answers how to stop. */
export function keepToOneAccount(): () => void {
  const loadedFor = localSessionUserId();
  const signedInElsewhere = () => {
    const now = localSessionUserId();
    if (loadedFor && now && now !== loadedFor) window.location.reload();
  };
  const signedOutElsewhere = () => {
    if (!localSessionUserId()) window.location.reload();
  };
  const shownAgain = (e: PageTransitionEvent) => {
    if (e.persisted && localSessionUserId() !== loadedFor) window.location.reload();
  };
  const stops = [onSessionsChanged(signedInElsewhere)];
  if (loadedFor) stops.push(onChange(signedOutKey(loadedFor), signedOutElsewhere));
  window.addEventListener("pageshow", shownAgain);
  return () => {
    stops.forEach((stop) => stop());
    window.removeEventListener("pageshow", shownAgain);
  };
}
