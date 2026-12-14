"use client";

import { toast } from "@/lib/toast";

/** The address an invite's token joins at. */
export function joinLinkFor(token: string): string {
  return `${window.location.origin}/join/${token}`;
}

/** Copies an invite link, saying when the clipboard refused so the link shown inline is copied by hand. */
export async function copyLink(link: string) {
  try {
    await navigator.clipboard.writeText(link);
    toast.success("Invite link copied");
  } catch {
    toast.error("Couldn't copy automatically", "Select the link text and copy it manually.");
  }
}

/** The invite button's words: emailed where this instance sends mail, else a link to create. */
export function inviteButtonLabel(emailDelivery: boolean, inviting: boolean): string {
  if (emailDelivery) return inviting ? "Sending..." : "Send invite";
  return inviting ? "Creating..." : "Create invite";
}

/** What the card under the invite form says: emailed, not emailed though mail is on, or a link to share. */
export interface InviteOutcome {
  failed: boolean;
  lead: string;
  tail: string;
}

export function inviteOutcome(emailed: boolean, emailDelivery: boolean): InviteOutcome {
  if (emailed) return { failed: false, lead: "Emailed to", tail: " — you can share this link too" };
  if (emailDelivery) return { failed: true, lead: "Couldn't email", tail: " — share this link instead" };
  return { failed: false, lead: "Invite for", tail: "" };
}
