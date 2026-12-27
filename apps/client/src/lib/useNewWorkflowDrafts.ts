"use client";

import { useMemo, useReducer, useSyncExternalStore } from "react";
import { chatOfDraft, draftIdOf, dropDraft, loadDrafts, type StoredDraft } from "@/lib/drafts";
import { useSessionUserId } from "@/lib/useSessionUserId";
import { deleteDraftChat } from "@/store/useComposer";

// Two tabs on one draft keep it twice: the newer stands for both.
function newestOfEach(userId: string | null): StoredDraft[] {
  const drafts = loadDrafts(userId, null);
  return drafts.filter((draft, i) => drafts.findIndex((d) => draftIdOf(d) === draftIdOf(draft)) === i);
}

function subscribe(changed: () => void) {
  window.addEventListener("storage", changed);
  return () => window.removeEventListener("storage", changed);
}

/** This person's workflows never saved, as this browser keeps them, newest first; `remove` deletes one for good, its chat with the composer too. */
export function useNewWorkflowDrafts(): { drafts: StoredDraft[]; remove: (draft: StoredDraft) => void } {
  const userId = useSessionUserId();
  const [, reread] = useReducer((n: number) => n + 1, 0);
  // The canvas being left keeps its draft only after this has rendered, which the store's own second look catches.
  const seen = useSyncExternalStore(
    subscribe,
    () => newestOfEach(userId).map((d) => `${d.key} ${d.savedAt}`).join("\n"),
    () => "",
  );
  const drafts = useMemo(() => (seen ? newestOfEach(userId) : []), [userId, seen]);

  const remove = (draft: StoredDraft) => {
    const id = draftIdOf(draft);
    const all = loadDrafts(userId, null);
    for (const d of all) if (draftIdOf(d) === id) dropDraft(userId, d.key);
    reread();
    const chat = chatOfDraft(id);
    // Drafts from an earlier release share one chat, so it goes with the last of them.
    if (!all.some((d) => draftIdOf(d) !== id && chatOfDraft(draftIdOf(d)) === chat)) void deleteDraftChat(chat);
  };

  return { drafts, remove };
}
