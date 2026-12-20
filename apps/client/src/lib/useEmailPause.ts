"use client";

import { useEffect, useState } from "react";
import * as api from "@/api/client";

/** How often a code step asks whether this Sarati's email is paused, while it is watching. */
export const EMAIL_PAUSE_LOOK_MS = 5_000;

/** How long after a code is sent its step watches for a pause: past the service's last try of that send, which comes within about 75 seconds. */
export const EMAIL_PAUSE_WATCH_MS = 120_000;

/** A pause of this Sarati's email as a code step keeps it: why, when it was seen and when it ends, in epoch milliseconds. */
export interface SeenEmailPause {
  code: api.EmailPause["code"];
  seenAt: number;
  until: number;
}

/** Whether this Sarati's email is paused, asked at once and every {@link EMAIL_PAUSE_LOOK_MS} while `watching`, the last answer kept once it stops; null while it sends. */
export function useEmailPause(watching: boolean): SeenEmailPause | null {
  const [seen, setSeen] = useState<SeenEmailPause | null>(null);
  useEffect(() => {
    if (!watching) return;
    let alive = true;
    const look = () =>
      api.getEmailPause().then(
        (paused) => {
          const seenAt = Date.now();
          if (alive) setSeen(paused ? { code: paused.code, seenAt, until: seenAt + paused.retry_after_s * 1000 } : null);
        },
        // Fail-open: an unanswered look keeps what the last one saw, and the next one asks again.
        () => undefined,
      );
    void look();
    const timer = setInterval(() => void look(), EMAIL_PAUSE_LOOK_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [watching]);
  return seen;
}
