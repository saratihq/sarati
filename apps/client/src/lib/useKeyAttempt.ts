"use client";

import { useEffect, useEffectEvent, useRef, useState } from "react";
import { abandonAttempt, beginAttempt, sendAttempt, type KeyAttempt, type KeyOutcome } from "@/lib/issueApiKey";
import { toast } from "@/lib/toast";

/** Why the last send made no key the screen can show. */
export type KeyProblem =
  | { kind: "dropped" }
  | { kind: "in_progress" }
  | { kind: "lost"; name: string }
  | { kind: "refused"; message: string; code?: string };

function problemOf(outcome: KeyOutcome): KeyProblem | null {
  switch (outcome.kind) {
    case "unanswered":
      return { kind: "dropped" };
    case "in_progress":
      return { kind: "in_progress" };
    case "lost":
      return { kind: "lost", name: outcome.name };
    case "refused":
      return { kind: "refused", message: outcome.message, code: outcome.code };
    default:
      return null;
  }
}

/** Making an API key from a screen: Try again resends the attempt a dropped answer left pending, and however the screen is left, that attempt is given up once, so a key it made is revoked or named to revoke. */
export function useKeyAttempt() {
  const [pending, setPending] = useState<KeyAttempt | null>(null);
  const [problem, setProblem] = useState<KeyProblem | null>(null);
  const [sending, setSending] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const givenUp = useRef<{ attempt: KeyAttempt; done: Promise<void> } | null>(null);

  const giveUp = (attempt: KeyAttempt): Promise<void> => {
    if (givenUp.current?.attempt !== attempt) {
      const done = abandonAttempt(attempt).then((settled) => {
        if (settled === "unsettled") toast.error("A key may have been made", `If “${attempt.name}” is in Settings › Keys, revoke it there.`);
      });
      givenUp.current = { attempt, done };
    }
    return givenUp.current.done;
  };

  const leaveBehind = useEffectEvent(() => {
    if (pending) void giveUp(pending);
  });
  useEffect(() => () => leaveBehind(), []);

  /** Sends the pending attempt, else a new one named by `nameFor`; null when a new one could not begin. */
  const send = async (nameFor: (taken: ReadonlySet<string>) => string, scopes: readonly string[]): Promise<KeyOutcome | null> => {
    setSending(true);
    setProblem(null);
    try {
      const outcome = await sendAttempt(pending ?? (await beginAttempt(nameFor, scopes)), nameFor);
      setPending(outcome.kind === "unanswered" || outcome.kind === "in_progress" ? outcome.attempt : null);
      setProblem(problemOf(outcome));
      return outcome;
    } catch (e) {
      setProblem({ kind: "refused", message: e instanceof Error ? e.message : "Couldn't reach Sarati. Try again." });
      return null;
    } finally {
      setSending(false);
    }
  };

  /** Runs `then` once the pending attempt, if there is one, is given up, forgetting the last problem. */
  const leave = async (then: () => void) => {
    if (pending) {
      setLeaving(true);
      await giveUp(pending);
      setPending(null);
      setLeaving(false);
    }
    setProblem(null);
    then();
  };

  return {
    /** A send went unanswered, so the next one resends it. */
    pending: pending !== null,
    problem,
    sending,
    busy: sending || leaving,
    /** This account can make no key at all, so sending again is no use. */
    final: problem?.kind === "refused" && problem.code === "no_personal_workspace",
    send,
    leave,
  };
}
