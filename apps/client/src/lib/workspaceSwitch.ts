"use client";

import type { OrgSummary } from "@/api/client";
import { toast } from "@/lib/toast";
import { activeOrgOf, orgLabel, useOrgs } from "@/store/useOrgs";

const SWITCH_NOTE_KEY = "sarati:workspace-switch";

/** What a switch leaves for the reload it causes: the page it was for, and the workspace it switched to. */
export interface SwitchNote {
  subject: string;
  orgId: string;
}

/** Takes the note a switch left for this page load, once. */
export function takeSwitchNote(): Partial<SwitchNote> | null {
  try {
    const raw = window.sessionStorage.getItem(SWITCH_NOTE_KEY);
    window.sessionStorage.removeItem(SWITCH_NOTE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function leaveSwitchNote(note: SwitchNote): boolean {
  try {
    window.sessionStorage.setItem(SWITCH_NOTE_KEY, JSON.stringify(note));
    return true;
  } catch {
    return false;
  }
}

/** How opening a page that belongs to `org` went: in place, by a reload into it under way, or stuck in another workspace. */
export type SwitchOutcome = "open" | "switching" | "stuck";

/** Opens a page of `org` (ADR 100): in place when it is active, saying once that a switch for `subject` took; else by switching and reloading this address once, stuck if that reload comes back elsewhere. */
export function openIn(org: OrgSummary, subject: string, note: Partial<SwitchNote> | null): SwitchOutcome {
  const noted = note?.subject === subject && note.orgId === org.id;
  if (activeOrgOf(useOrgs.getState())?.id === org.id) {
    if (noted) toast.info(`Switched to ${orgLabel(org)}`);
    return "open";
  }
  if (noted || !leaveSwitchNote({ subject, orgId: org.id })) return "stuck";
  try {
    useOrgs.getState().switchOrg(org.id, { stay: true });
    return "switching";
  } catch {
    takeSwitchNote();
    return "stuck";
  }
}
