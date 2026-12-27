"use client";

import { useEffect, useMemo, useReducer, useSyncExternalStore } from "react";
import { deleteChatsLeft, deleteDraftChat, draftChats } from "@/lib/draftChats";
import { chatOfDraft, draftIdOf, dropDraft, endDraft, isSameDraft, loadDrafts, newWorkflowDrafts, type NewWorkflowDraft } from "@/lib/drafts";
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
    const id = draftIdOf(draft);
    // Only what the line stands for: another tab can have left the same draft in another state.
    for (const d of loadDrafts(userId, null)) if (isSameDraft(d, draft)) dropDraft(userId, d.key);
    if (!loadDrafts(userId, null).some((d) => draftIdOf(d) === id)) endDraft(userId, id, new Date().toISOString());
    reread();
    // Drafts from an earlier release share one chat, so it goes with the last of them.
    const chat = chatOfDraft(id);
    if (!draftChats(userId).has(chat)) void deleteDraftChat(userId, chat);
  };

  return { drafts, remove };
}
