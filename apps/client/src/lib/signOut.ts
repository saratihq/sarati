import * as api from "@/api/client";
import { chatOfDraft, draftIdOf, dropEveryDraft, loadDrafts } from "@/lib/drafts";
import { settleBeforeSignOut } from "@/lib/issueApiKey";
import { localSessionUserId } from "@/lib/localSession";
import { deleteDraftChat } from "@/store/useComposer";

const CHATS_WAIT_MS = 2000;

/** Deletes the chats about workflows this person never saved, as those go with their drafts; nobody's sign-out waits on it for long. */
async function deleteDraftChats(userId: string | null): Promise<void> {
  const chats = new Set(loadDrafts(userId, null).map((draft) => chatOfDraft(draftIdOf(draft))));
  if (chats.size === 0) return;
  const late = new Promise((resolve) => setTimeout(resolve, CHATS_WAIT_MS));
  await Promise.race([Promise.all([...chats].map(deleteDraftChat)), late]);
}

/** Ends this browser's session once every key attempt this tab can settle is settled, so none waits on a sign-in that may never come; then their drafts go too, so ask first, as `useSignOut` does. It lands on `landOn`, sign-in unless told. */
export async function signOut(userId = localSessionUserId(), landOn?: string): Promise<void> {
  await settleBeforeSignOut();
  // Only their own session can.
  await deleteDraftChats(userId);
  await api.signOut(landOn);
  dropEveryDraft(userId);
}
