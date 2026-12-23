"use client";

import { useEffect, useState, type ReactNode } from "react";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { dropEveryDraft, unsavedWorkflows } from "@/lib/drafts";
import { localSessionUserId } from "@/lib/localSession";
import { signOut } from "@/lib/signOut";
import { toast } from "@/lib/toast";
import { useAuth } from "@/store/useAuth";

const NAMED = 3;

/** The workflows as a sentence reads them: the first three by name, the rest counted. */
function listed(names: string[]): string {
  const unnamed = names.filter((name) => !name).length;
  const items = names.filter(Boolean).map((name) => `“${name}”`);
  if (unnamed > 0) items.push(unnamed === 1 ? "a new workflow" : `${unnamed} new workflows`);
  if (items.length > NAMED) {
    const more = names.length - NAMED;
    items.splice(NAMED, Infinity, `${more} more ${more === 1 ? "workflow" : "workflows"}`);
  }
  return new Intl.ListFormat("en").format(items);
}

interface SigningOut {
  /** Sign out of this browser: at once, or after the question when that would delete unsaved edits. */
  signOutHere: () => Promise<void>;
  signingOut: boolean;
  /** The question once it is asked, and what is said aloud while it signs out: to render, always, wherever the caller is. */
  question: ReactNode;
}

/** Signing out on purpose, which deletes this person's drafts from the browser; so it asks first when there are any. It ends at sign-in, or on `landOn`. */
export function useSignOut(returnFocusTo?: () => HTMLElement | null, landOn?: string): SigningOut {
  // Whose edits, read as it is asked: by the answer another tab may have ended this session.
  const [asked, setAsked] = useState<{ of: string | null; names: string[] } | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  const of = asked?.of;

  // Another tab may keep an edit while the question is up, and what it deletes is what it says.
  useEffect(() => {
    if (!of) return;
    const reread = () => {
      const names = unsavedWorkflows(of);
      if (names.length > 0) setAsked({ of, names });
    };
    window.addEventListener("storage", reread);
    return () => window.removeEventListener("storage", reread);
  }, [of]);

  const leave = async (userId: string | null) => {
    setSigningOut(true);
    const signedIn = localSessionUserId();
    // Somebody else signed in from another tab: their session stays, and only this person's edits go.
    if (userId && signedIn && signedIn !== userId) {
      dropEveryDraft(userId);
      window.location.reload();
      return;
    }
    try {
      await signOut(userId, landOn);
      useAuth.getState().clearProfile();
    } catch (e) {
      toast.error("Couldn't sign out", e instanceof Error ? e.message : undefined);
      setAsked(null);
      setSigningOut(false);
    }
  };

  const signOutHere = async () => {
    if (signingOut) return returnFocusTo?.()?.focus();
    // Who the page is of: their session may have ended, or somebody else may have signed in from another tab.
    const userId = useAuth.getState().user?.id ?? localSessionUserId();
    const names = unsavedWorkflows(userId);
    if (names.length > 0) return setAsked({ of: userId, names });
    returnFocusTo?.()?.focus();
    await leave(userId);
  };

  const question = (
    <>
      <p className="sr-only" aria-live="polite">
        {signingOut && "Signing out…"}
      </p>
      {asked && (
        <ConfirmDialog
          open
          title="Sign out?"
          message={`Your unsaved edits to ${listed(asked.names)} will be deleted from this browser.`}
          destructive
          busy={signingOut}
          confirmLabel={signingOut ? "Signing out…" : "Sign out and delete"}
          returnFocusTo={returnFocusTo}
          onConfirm={() => void leave(asked.of)}
          onCancel={() => setAsked(null)}
        />
      )}
    </>
  );

  return { signOutHere, signingOut, question };
}
