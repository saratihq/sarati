"use client";

import { useEffect, useRef, useState } from "react";
import {
  beginAttempt,
  giveUpAttempt,
  sendAttempt,
  settleUnshown,
  SIGN_IN_CHANGED,
  trackSend,
  type KeyAttempt,
  type KeyOutcome,
} from "@/lib/issueApiKey";
import { dropAttempt, isHeld } from "@/lib/keptAttempts";
import { localSessionUserId } from "@/lib/localSession";
import { itsPersonLeft } from "@/lib/pageAccount";

/** Why the last send made no key the screen can show. */
export type KeyProblem =
  /** No answer said whether a key was made; `message` is the refusal Sarati gave before the send ran. */
  | { kind: "dropped"; message?: string }
  | { kind: "in_progress" }
  | { kind: "refused"; message: string; code?: string };

function problemOf(outcome: KeyOutcome): KeyProblem | null {
  switch (outcome.kind) {
    case "unanswered":
      return { kind: "dropped", message: outcome.message };
    case "in_progress":
      return { kind: "in_progress" };
    case "refused":
      return { kind: "refused", message: outcome.message, code: outcome.code };
    default:
      return null;
  }
}

// This account, or this page's sign-in, can make no key at all, so sending again is no use.
const FINAL = new Set(["no_personal_workspace", SIGN_IN_CHANGED]);

/** Making an API key from a screen: Try again resends the attempt a dropped answer left pending; one the screen is left with, mid-send or pending, is given up once, so a key it made is revoked or named to revoke, and while one is open and unsettled the tab asks before it closes or reloads. */
export function useKeyAttempt() {
  const [pending, setPending] = useState<KeyAttempt | null>(null);
  const [problem, setProblem] = useState<KeyProblem | null>(null);
  const [sending, setSending] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const open = useRef<KeyAttempt | null>(null);
  const inFlight = useRef<Promise<KeyOutcome | null> | null>(null);
  const sentBy = useRef<string | null>(null);
  const gone = useRef(false);

  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
      if (inFlight.current) void settleUnshown(inFlight.current);
      else if (open.current) void giveUpAttempt(open.current);
    };
  }, []);

  useEffect(() => {
    if (!sending && !pending) return;
    // A sign-out settles what this page holds before it leaves, so the page goes without asking.
    const holdTheTab = (e: BeforeUnloadEvent) => {
      // Its person has left this browser: what it holds is settled at their next sign-in.
      if (itsPersonLeft() || localSessionUserId() !== sentBy.current) return;
      if (inFlight.current || (open.current && isHeld(open.current))) e.preventDefault();
    };
    window.addEventListener("beforeunload", holdTheTab);
    return () => window.removeEventListener("beforeunload", holdTheTab);
  }, [sending, pending]);

  const hold = (attempt: KeyAttempt | null) => {
    open.current = attempt;
    setPending(attempt);
  };

  const begin = async (nameFor: (taken: ReadonlySet<string>) => string, scopes: readonly string[]): Promise<KeyOutcome | null> => {
    const attempt = open.current ?? (await beginAttempt(nameFor, scopes));
    if (gone.current) {
      // Left while it began, so it was never sent.
      dropAttempt(attempt);
      return null;
    }
    return sendAttempt(attempt, nameFor);
  };

  /** Sends the pending attempt, else a new one named by `nameFor`; null when none could begin, or the screen was left. */
  const send = async (nameFor: (taken: ReadonlySet<string>) => string, scopes: readonly string[]): Promise<KeyOutcome | null> => {
    sentBy.current = localSessionUserId();
    setSending(true);
    setProblem(null);
    const run = trackSend(begin(nameFor, scopes));
    inFlight.current = run;
    try {
      const outcome = await run;
      // Left mid-send, the send is settled by the unmount.
      if (gone.current || !outcome) return null;
      hold(outcome.kind === "unanswered" || outcome.kind === "in_progress" ? outcome.attempt : null);
      if (outcome.kind === "issued") dropAttempt(outcome.attempt);
      setProblem(problemOf(outcome));
      return outcome;
    } catch (e) {
      setProblem({ kind: "refused", message: e instanceof Error ? e.message : "Couldn't reach Sarati. Try again." });
      return null;
    } finally {
      inFlight.current = null;
      setSending(false);
    }
  };

  /** Runs `then` once the pending attempt, if there is one, is given up, forgetting the last problem. */
  const leave = async (then: () => void) => {
    if (open.current) {
      setLeaving(true);
      await giveUpAttempt(open.current);
      hold(null);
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
    /** No key can be made from here at all, so sending again is no use. */
    final: problem?.kind === "refused" && FINAL.has(problem.code ?? ""),
    send,
    leave,
  };
}
