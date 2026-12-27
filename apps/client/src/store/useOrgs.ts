"use client";

import { useSyncExternalStore } from "react";
import { create } from "zustand";
import * as api from "@/api/client";
import type { OrgSummary } from "@/api/client";
import { askAgain } from "@/lib/askAgain";

// Organization scope for the whole client; the active selection lives in the api-client module and is
// mirrored here so React can subscribe. Switching orgs is a FULL PAGE RELOAD on purpose — it's the only
// mechanism that atomically drops every org-scoped cache in the app.
interface OrgState {
  orgs: OrgSummary[];
  loaded: boolean;
  /** Follows the api client's selection, which is where requests go. null = personal (no X-Org-Id sent). */
  activeOrgId: string | null;

  /** Never rejects: resolves when the load ends, waiting for one already in flight; until one has worked, a failed one is asked again by itself. `loaded` turns true on the first load that works and stays true. A stale selection is cleared and the page reloaded out of it, unless `held`: nothing on the page has loaded before this. */
  fetchOrgs: (opts?: { force?: boolean; held?: boolean }) => Promise<void>;
  /** `stay` reloads the current address instead of going to the dashboard. */
  switchOrg: (id: string, opts?: { stay?: boolean }) => void;
  createAndSwitch: (name: string) => Promise<void>;
}

/** The org the app is scoped to: the selected one, else personal; null while the list doesn't hold it. */
export function activeOrgOf(s: Pick<OrgState, "orgs" | "activeOrgId">): OrgSummary | null {
  return s.orgs.find((o) => (s.activeOrgId ? o.id === s.activeOrgId : o.is_personal)) ?? null;
}

/** The workspace requests go to, as far as this page knows: `unknown` only in the server's render; a team's name is null until the list says it. */
export type Workspace = { kind: "unknown" } | { kind: "personal" } | { kind: "team"; name: string | null };

const never = () => () => undefined;

/** The one answer to which workspace this is: say nothing of it while it is unknown, and don't call a team without a name personal. */
export function useWorkspace(): Workspace {
  const inBrowser = useSyncExternalStore(never, () => true, () => false);
  const selected = useOrgs((s) => s.activeOrgId !== null);
  const org = useOrgs(activeOrgOf);
  if (!inBrowser) return { kind: "unknown" };
  if (!selected || org?.is_personal) return { kind: "personal" };
  return { kind: "team", name: org?.name ?? null };
}

/** The name a workspace goes by in the app. */
export function orgLabel(o: Pick<OrgSummary, "is_personal" | "name">): string {
  return o.is_personal ? "Personal" : o.name;
}

/** Whether you act as an owner or admin of the active workspace, as everyone does of their own; null until the list says your role. */
export function actsAsOwner(s: Pick<OrgState, "orgs" | "activeOrgId">): boolean | null {
  if (s.activeOrgId === null) return true;
  const org = activeOrgOf(s);
  return org ? org.is_personal || org.role === "owner" || org.role === "admin" : null;
}

/**
 * Env-pointer moves (publish/promote/restore), and a branch test under an environment, are owner/admin-only in a
 * non-personal org. True while your role isn't known, as when the org list failed to load: the service refuses who may not, so nobody is falsely locked out.
 */
export function canMoveEnvPointers(s: Pick<OrgState, "orgs" | "activeOrgId">): boolean {
  return actsAsOwner(s) ?? true;
}

/** Whether you may edit workflows in the active workspace: anyone but a viewer. True while your role isn't known, as above. */
export function mayEditWorkflows(s: Pick<OrgState, "orgs" | "activeOrgId">): boolean {
  const role: string | undefined = activeOrgOf(s)?.role;
  return role !== "viewer";
}

/** Copy for a control the gate above disables: a pointer move, the on/off switch, or a branch test under an environment. */
export const ENV_POINTER_GATE = {
  publish: "Only owners and admins can publish to production",
  promote: "Only owners and admins can change what an environment runs",
  switch: "Only owners and admins can switch a workflow on or off",
  test: "Only owners and admins can test a branch under an environment, the same as promoting to it — test it on Default (your connections).",
} as const;

let pending: Promise<void> | null = null;

const again = askAgain(() => void useOrgs.getState().fetchOrgs());

async function loadOrgs(set: (partial: Partial<OrgState>) => void, held: boolean): Promise<void> {
  // Self-heal a stale selection, or every request 403s forever; what the page loaded under it was refused, so it reloads.
  const leaveStale = () => {
    api.setActiveOrgId(null);
    if (!held) window.location.reload();
  };
  try {
    const { orgs } = await api.listOrgs();
    const active = api.getActiveOrgId();
    const stale = active !== null && !orgs.some((o) => o.id === active);
    if (stale) leaveStale();
    set({ orgs, loaded: true });
  } catch (e) {
    // A stale X-Org-Id 403s even this call — clear it and retry once.
    if (e instanceof api.ApiError && e.status === 403 && api.getActiveOrgId()) {
      leaveStale();
      return loadOrgs(set, true);
    }
    again.later(e);
  }
}

export const useOrgs = create<OrgState>((set, get) => ({
  orgs: [],
  loaded: false,
  activeOrgId: api.getActiveOrgId(),

  fetchOrgs: (opts) => {
    if (pending) return opts?.force ? pending.then(() => get().fetchOrgs(opts)) : pending;
    if (get().loaded && !opts?.force) return Promise.resolve();
    pending = loadOrgs(set, opts?.held ?? false).finally(() => {
      pending = null;
    });
    return pending;
  },

  switchOrg: (id, opts) => {
    const target = get().orgs.find((o) => o.id === id);
    // Personal is the server-side fallback — store null so the header is only sent for real orgs.
    api.setActiveOrgId(target?.is_personal ? null : id);
    // A hard reload either way: see the note on the interface.
    if (opts?.stay) window.location.reload();
    else window.location.assign("/");
  },

  createAndSwitch: async (name: string) => {
    const org = await api.createOrg(name);
    api.setActiveOrgId(org.id);
    window.location.assign("/"); // hard reload: see the note on the interface
  },
}));

api.onActiveOrgChange((activeOrgId) => useOrgs.setState({ activeOrgId }));
