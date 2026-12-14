"use client";

import { localSessionUserId } from "@/lib/localSession";

/** The signed-in user id for per-user client storage (drafts), read off this browser's session. */
export function useSessionUserId(): string | null {
  return localSessionUserId();
}
