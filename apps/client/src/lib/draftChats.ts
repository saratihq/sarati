import * as agent from "@/api/agent";
import { chatOfDraft, draftIdOf, isPast, keysUnder, loadDrafts, storage } from "@/lib/drafts";

// Every draft from a release before drafts had an id shares the chat that goes by none.
const OF_EARLIER_RELEASES = "earlier";

const prefixOf = (userId: string) => `orchestr:chat-to-delete:${userId}:`;

/** The chats about this person's workflows never saved in this browser, each once. */
export const draftChats = (userId: string | null | undefined): Set<string | undefined> =>
  new Set(loadDrafts(userId, null).map((draft) => chatOfDraft(draftIdOf(draft))));

/** Deletes the conversation about an unsaved workflow, as its draft was; `deleteChatsLeft` tries again where that didn't come through. */
export async function deleteDraftChat(userId: string | null | undefined, chat: string | undefined): Promise<void> {
  const store = storage(userId);
  const note = prefixOf(userId ?? "") + (chat ?? OF_EARLIER_RELEASES);
  // Noted first: the page can go before the answer comes.
  try {
    if (store && !store.getItem(note)) store.setItem(note, new Date().toISOString());
  } catch {
    /* ignore */
  }
  try {
    await agent.composerClear({ scratch: true, draftId: chat });
    store?.removeItem(note);
  } catch {
    // Left noted.
  }
}

/** Deletes the chats an earlier try couldn't. */
export async function deleteChatsLeft(userId: string | null | undefined): Promise<void> {
  const store = storage(userId);
  if (!store) return;
  const prefix = prefixOf(userId!);
  const inUse = draftChats(userId);
  const left = keysUnder(store, prefix).flatMap((note) => {
    const chat = chatOfDraft(note.slice(prefix.length));
    // Its draft is back, or the server has deleted it by now.
    if (!inUse.has(chat) && !isPast(store.getItem(note) ?? "")) return [chat];
    store.removeItem(note);
    return [];
  });
  await Promise.all(left.map((chat) => deleteDraftChat(userId, chat)));
}
