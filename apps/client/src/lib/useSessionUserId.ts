"use client";

import { useState } from "react";
import { localSessionUserId } from "@/lib/localSession";

/** The user id for per-user client storage (drafts): whoever was signed in when the page opened, since its edits are theirs even after the session ends under it. */
export function useSessionUserId(): string | null {
  const [userId] = useState(localSessionUserId);
  return userId;
}
