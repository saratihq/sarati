"use client";

import { useEffect, useMemo, useReducer, useSyncExternalStore } from "react";
import { deleteChatsLeft, deleteDraftChat, draftChats } from "@/lib/draftChats";
import { chatOfDraft, deleteNewDraft, draftIdOf, newWorkflowDrafts, type NewWorkflowDraft } from "@/lib/drafts";
import { useSessionUserId } from "@/lib/useSessionUserId";

function subscribe(changed: () => void) {
  window.addEventListener("storage", changed);
  return () => window.removeEventListener("storage", changed);
}

/** This person's workflows never saved, as this browser keeps them, newest first; `remove` deletes one for good, its chat with the composer too. */
export function useNewWorkflowDrafts(): { drafts: NewWorkflowDraft[]; remove: (draft: NewWorkflowDraft) => void } {
  const userId = useSessionUserId();
  const [, reread] = useReducer((n: number) => n + 1, 0);
  // The canvas being left keeps its draft only after this has rendered, which the store's own second look catches.
  const seen = useSyncExternalStore(
    subscribe,
    () => newWorkflowDrafts(userId).map((d) => `${d.key} ${d.savedAt} ${d.copy ?? ""}`).join("\n"),
    () => "",
  );
  const drafts = useMemo(() => (seen ? newWorkflowDrafts(userId) : []), [userId, seen]);
  useEffect(() => void deleteChatsLeft(userId), [userId]);

  const remove = (draft: NewWorkflowDraft) => {
    deleteNewDraft(userId, draft);
    reread();
    // Drafts from an earlier release share one chat, so it goes with the last of them.
    const chat = chatOfDraft(draftIdOf(draft));
    if (!draftChats(userId).has(chat)) void deleteDraftChat(userId, chat);
  };

  return { drafts, remove };
}
