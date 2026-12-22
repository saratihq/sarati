"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { draftKeyOf, draftRefused, dropDraft, loadDrafts, saveDraft, type DraftBase, type StoredDraft, type WorkflowDraft } from "@/lib/drafts";
import { irContentKey } from "@/lib/irCompare";
import { toast } from "@/lib/toast";

interface AutosaveParams {
  /** Namespaces the draft per user (the session's user id). Nullish ⇒ nothing is written. */
  userId: string | null | undefined;
  /** null ⇒ the draft of a new workflow (build-from-scratch). */
  workflowId: string | null;
  /** The working document to persist (store's `workflowJson`). */
  ir: Record<string, unknown> | null;
  /** Name to persist alongside the IR (typed name on scratch; workflow name on edit). */
  name: string;
  /** Only auto-save when there's real work: `dirty` (edit) or `hasSteps` (scratch). */
  enabled: boolean;
  /** The template a new workflow started from, kept with its draft. */
  template?: string | null;
  /** What the edits were made on; memoize it, or every render writes the draft again. */
  base?: DraftBase | null;
}

/** What an editor does with its own draft, the one no other tab touches. */
export interface OwnDraft {
  /** Write it now, for in-app navigation, where the debounce timer may not have fired yet; whether it is kept. */
  flush: () => boolean;
  /** Go on from a stored draft: it becomes this editor's own. */
  adopt: (draft: StoredDraft) => void;
  /** Forget it; given the document a save took, only while it still holds just that. */
  drop: (saved?: unknown) => void;
}

function write({ userId, workflowId, ir, name, enabled, template, base }: AutosaveParams, editor: string): boolean {
  if (!enabled || !userId || !ir) return false;
  const draft: WorkflowDraft = {
    ir,
    name,
    savedAt: new Date().toISOString(),
    ...(template ? { template } : {}),
    ...(base ? { base } : {}),
  };
  const warned = draftRefused();
  const kept = saveDraft(userId, draftKeyOf(userId, workflowId, editor), draft);
  if (!kept && !warned) {
    toast.error("This browser can't keep a draft", "Its storage is full or blocked. Save your edits before you leave, or they are lost.");
  }
  return kept;
}

/** Debounced auto-save of the editor's working state to a resumable draft, flushed on tab hide and however else the editor is left. */
export function useDraftAutosave(params: AutosaveParams): OwnDraft {
  const { userId, workflowId, ir, name, enabled, template, base } = params;
  const [editor] = useState(() => Math.random().toString(36).slice(2, 10));
  // Kept current in an effect, so the flush paths never assign a ref in render or read stale data.
  const latest = useRef(params);

  // Before the ref moves on: the editor is closing, or its page went on to another workflow.
  useEffect(() => () => void write(latest.current, editor), [userId, workflowId, editor]);

  useEffect(() => {
    latest.current = params;
  });

  // Each change resets the timer; persist after 800ms idle.
  useEffect(() => {
    if (!enabled || !userId || !ir) return;
    const t = setTimeout(() => write({ userId, workflowId, ir, name, enabled, template, base }, editor), 800);
    return () => clearTimeout(t);
  }, [enabled, userId, workflowId, ir, name, template, base, editor]);

  useEffect(() => {
    const onHide = () => void write(latest.current, editor);
    window.addEventListener("pagehide", onHide);
    return () => window.removeEventListener("pagehide", onHide);
  }, [editor]);

  return useMemo(() => {
    const own = userId ? draftKeyOf(userId, workflowId, editor) : null;
    return {
      flush: () => write(latest.current, editor),
      adopt: ({ key, ...draft }) => {
        if (own && saveDraft(userId, own, draft)) dropDraft(userId, key);
      },
      drop: (saved) => {
        if (!own) return;
        const kept = saved === undefined ? undefined : loadDrafts(userId, workflowId).find((d) => d.key === own);
        if (saved === undefined || (kept && irContentKey(kept.ir) === irContentKey(saved))) dropDraft(userId, own);
      },
    };
  }, [userId, workflowId, editor]);
}
