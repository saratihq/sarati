import * as api from "@/api/client";
import { settleBeforeSignOut } from "@/lib/issueApiKey";

/** Ends this browser's session once every key attempt this tab can settle is settled, so none waits on a sign-in that may never come. */
export async function signOut(): Promise<void> {
  await settleBeforeSignOut();
  await api.signOut();
}
