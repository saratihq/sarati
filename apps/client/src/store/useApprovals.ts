"use client";

import { create } from "zustand";
import * as api from "@/api/client";
import type { WaitingRun } from "@/api/client";

// Shared by the header badge and /approvals, so an optimistic removal shows in both; concurrent polls are deduped.
interface ApprovalsState {
  /** null = never loaded (skeleton); [] = loaded and empty. */
  waiting: WaitingRun[] | null;
  /** Set only while there is nothing to show — a poll failure over a good list degrades quietly. */
  error: string | null;
  /** Whether the last refresh failed, so the list shown may be out of date. */
  outOfDate: boolean;

  /** Settles once the list is answered: one asked while another is on its way joins it. */
  fetchWaiting: () => Promise<void>;
  /** Optimistic removal on a sent decision; also shields the wait from poll re-adds until it settles. */
  remove: (wait: WaitingRun) => void;
  /** Rollback (undo, or a failed decision) — the wait is still parked server-side. */
  restore: (wait: WaitingRun) => void;
  /** The decision reached the server — drop the poll shield. */
  settle: (wait: WaitingRun) => void;
}

/** One entry's identity: a run parked on several steps is several entries, waits sharing a receive one. */
export function waitKeyOf(wait: WaitingRun): string {
  return `${wait.id}\u0000${wait.step_key ?? ""}\u0000${wait.topic}`;
}

function byWaitingSince(a: WaitingRun, b: WaitingRun): number {
  return (a.waiting_since ?? "").localeCompare(b.waiting_since ?? "");
}

// Removed optimistically but not yet settled — filtered from every fetch so a poll can't resurrect them.
const suppressed = new Set<string>();

let fetching: Promise<void> | null = null;

export const useApprovals = create<ApprovalsState>((set) => ({
  waiting: null,
  error: null,
  outOfDate: false,

  fetchWaiting: () => {
    fetching ??= api
      .listWaitingRuns()
      .then(({ runs }) => {
        set({ waiting: runs.filter((r) => !suppressed.has(waitKeyOf(r))).sort(byWaitingSince), error: null, outOfDate: false });
      })
      .catch((e: unknown) => {
        const message = e instanceof Error ? e.message : "Couldn't load approvals";
        set((s) => (s.waiting === null ? { error: message } : { outOfDate: true }));
      })
      .finally(() => {
        fetching = null;
      });
    return fetching;
  },

  // Keyed per wait: the UNIQUE run id (never run_id, which collides across users) plus the step.
  remove: (wait) => {
    const key = waitKeyOf(wait);
    suppressed.add(key);
    set((s) => ({ waiting: (s.waiting ?? []).filter((r) => waitKeyOf(r) !== key) }));
  },

  restore: (wait) => {
    const key = waitKeyOf(wait);
    suppressed.delete(key);
    set((s) => {
      const rest = (s.waiting ?? []).filter((r) => waitKeyOf(r) !== key);
      return { waiting: [...rest, wait].sort(byWaitingSince) };
    });
  },

  settle: (wait) => {
    suppressed.delete(waitKeyOf(wait));
  },
}));
