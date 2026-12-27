"use client";

import { useEffect, useMemo, useRef } from "react";
import { changesIn, draftKeyOf, dropDraft, endSavedDraft, hasEnded, loadDrafts, saveDraft, watchSignOut, type DraftBase, type StoredDraft, type WorkflowDraft } from "@/lib/drafts";
import { irContentKey } from "@/lib/irCompare";
import { toast } from "@/lib/toast";

interface AutosaveParams {
  /** Namespaces the draft per user (the session's user id). Nullish ⇒ nothing is written. */
  userId: string | null | undefined;
  /** null ⇒ the draft of a new workflow (build-from-scratch), until it is created. */
  workflowId: string | null;
  /** The working document to persist (store's `workflowJson`). */
  ir: Record<string, unknown> | null;
  /** Name to persist alongside the IR (typed name on scratch; workflow name on edit). */
  name: string;
  /** Whether there is unsaved work to keep; the editor's own draft goes as soon as there is none. */
  enabled: boolean;
  /** What a new workflow's draft goes by, kept with it. */
  id?: string;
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
  /** A new workflow was saved as `workflowId`, by a save sent at `sentAt` that took `saved`: its draft ends in every tab but one that changed it on its own. */
  savedAs: (workflowId: string, saved: unknown, sentAt: string) => void;
  /** Go on from the version a save sent at `sentAt` made; a draft kept before it may lack what it saved, so that one stays. */
  rebase: (onto: DraftBase, sentAt: string) => void;
  /** What became of the edits: in the browser now, refused by it, or neither, as when the person has dropped the draft since. */
  fate: () => DraftFate;
}

export type DraftFate = "kept" | "refused" | "none";

let onScreen: OwnDraft | null = null;

/** The draft of the editor on screen. A save asks for it as it starts, as it can be answered after that editor was left. */
export const draftOnScreen = (): OwnDraft | null => onScreen;

let warned = false;

function warnOnce(refused: boolean): void {
  if (refused && !warned) {
    toast.error("This browser can't keep a draft", "Its storage is full or blocked. Save your edits before you leave, or they are lost.");
  }
  warned = refused;
}

function ownDraft(userId: string | null | undefined, workflowId: string | null) {
  // Each opening of an editor is its own, so none touches a draft it hasn't asked about.
  const editor = Math.random().toString(36).slice(2, 10);
  const key = userId ? draftKeyOf(userId, workflowId, editor) : null;
  const stored = () => loadDrafts(userId, workflowId).find((d) => d.key === key);
  let latest: AutosaveParams | null = null;
  let refused = false;
  // What a new workflow's draft last held here, and since when: another tab can have taken over what is stored.
  let held: Pick<WorkflowDraft, "ir" | "name" | "savedAt" | "made"> | null = null;
  const signedOut = watchSignOut(userId);
  // A saved workflow's draft tells by its time what a save took, so only a new one's is the time of its last change.
  const changed = (ir: Record<string, unknown>, name: string): Pick<WorkflowDraft, "savedAt" | "made"> => {
    const savedAt = new Date().toISOString();
    if (workflowId !== null) return { savedAt };
    if (held?.name !== name || irContentKey(held.ir) !== irContentKey(ir)) held = { ir, name, savedAt, made: { ...held?.made, [editor]: savedAt } };
    return { savedAt: held.savedAt, made: held.made };
  };
  const own: OwnDraft & { update: (params: AutosaveParams) => void } = {
    update: (params) => {
      latest = params;
    },
    flush: () => {
      if (!key || !latest?.enabled || !latest.ir) return false;
      if (signedOut()) return false;
      const { ir, name, id, template, base } = latest;
      const { savedAt, made } = changed(ir, name);
      if (id && made && hasEnded(userId, id, made)) return false;
      refused = !saveDraft(userId, key, {
        ir,
        name,
        savedAt,
        ...(made ? { made } : {}),
        ...(id ? { id } : {}),
        ...(template ? { template } : {}),
        ...(base ? { base } : {}),
      });
      warnOnce(refused);
      return !refused;
    },
    adopt: (from) => {
      const { key: old, ...draft } = from;
      if (workflowId === null) draft.made = changesIn(from);
      held = draft;
      if (key && saveDraft(userId, key, draft) && old !== key) dropDraft(userId, old);
    },
    drop: (saved) => {
      if (!key) return;
      const kept = saved === undefined ? undefined : stored();
      if (saved === undefined || (kept && irContentKey(kept.ir) === irContentKey(saved))) dropDraft(userId, key);
    },
    savedAs: (created, saved, sentAt) => {
      own.drop(saved);
      if (latest?.id) endSavedDraft(userId, latest.id, { made: { ...held?.made, [editor]: sentAt }, ir: saved }, created);
    },
    rebase: (onto, sentAt) => {
      const kept = stored();
      if (key && kept && kept.savedAt >= sentAt) saveDraft(userId, key, { ...kept, base: onto });
    },
    fate: () => {
      if (onScreen === own) own.flush();
      if (refused) return "refused";
      return stored() ? "kept" : "none";
    },
  };
  return own;
}

/** Debounced auto-save of the editor's unsaved work to a resumable draft, flushed on tab hide and however else the editor is left. */
export function useDraftAutosave(params: AutosaveParams): OwnDraft {
  const { userId, workflowId, ir, name, enabled, template, base } = params;
  const own = useMemo(() => ownDraft(userId, workflowId), [userId, workflowId]);
  const ofNewWorkflow = useRef<OwnDraft | null>(null);

  // Its cleanup: the editor is closing, or its page went on to another workflow.
  useEffect(() => {
    onScreen = own;
    // The new workflow exists now, so a draft of a new one would make a second.
    if (workflowId !== null) ofNewWorkflow.current?.drop();
    ofNewWorkflow.current = workflowId === null ? own : null;
    return () => {
      own.flush();
      if (onScreen === own) onScreen = null;
    };
  }, [own, workflowId]);

  useEffect(() => own.update(params));

  // Each change resets the timer; persist after 800ms idle.
  useEffect(() => {
    if (!enabled) {
      own.drop();
      return;
    }
    const t = setTimeout(own.flush, 800);
    return () => clearTimeout(t);
  }, [own, enabled, ir, name, template, base]);

  useEffect(() => {
    const onHide = () => void own.flush();
    window.addEventListener("pagehide", onHide);
    return () => window.removeEventListener("pagehide", onHide);
  }, [own]);

  return own;
}
