import * as api from "@/api/client";
import { dropEveryDraft } from "@/lib/drafts";
import { settleBeforeSignOut } from "@/lib/issueApiKey";
import { localSessionUserId } from "@/lib/localSession";

/** Ends this browser's session once every key attempt this tab can settle is settled, so none waits on a sign-in that may never come; then their drafts go too, so ask first, as `useSignOut` does. It lands on `landOn`, sign-in unless told. */
export async function signOut(userId = localSessionUserId(), landOn?: string): Promise<void> {
  await settleBeforeSignOut();
  await api.signOut(landOn);
  dropEveryDraft(userId);
}
