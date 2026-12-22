// Resumable editor drafts: per-user AUTO-SAVED working state, explicitly NOT a version. Each open editor
// keeps its own, so no tab writes over or drops another's; keyed per user so two accounts never cross-read.
// localStorage-backed, so deliberately single-device.

/** What unsaved edits were made on: the version a save of them is checked against, and the document they changed. */
export interface DraftBase {
  versionId: string;
  ir: Record<string, unknown>;
}

/** A resumable editor draft; `savedAt` is an ISO timestamp so it feeds `timeAgo` directly. */
export interface WorkflowDraft {
  ir: Record<string, unknown>;
  name: string;
  savedAt: string;
  /** The template a new workflow's draft started from, so resuming it still saves a draft. */
  template?: string;
  /** Resuming on it makes a version saved since a merge, instead of something the draft undoes. */
  base?: DraftBase;
}

/** A draft as found in the browser, with the key it is dropped by. */
export interface StoredDraft extends WorkflowDraft {
  key: string;
}

const isDocument = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

const accountPrefix = (userId: string) => `orchestr:draft:${userId}:`;

/** Where one editor keeps its draft of a workflow; null workflowId ⇒ of a new one ("scratch"). */
export function draftKeyOf(userId: string, workflowId: string | null, editor: string): string {
  return `${accountPrefix(userId)}~${editor}:${workflowId ?? "scratch"}`;
}

// A draft an earlier release kept has no editor in its key: that release had one slot per workflow.
const isDraftOf = (rest: string, workflowId: string) => rest.replace(/^~[^:]*:/, "") === workflowId;

/** SSR-safe: nothing to read/write without a real user + a `window`. */
function storage(userId: string | null | undefined): Storage | null {
  if (!userId || typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    // Storage disabled (private mode / blocked cookies) — drafts just no-op.
    return null;
  }
}

let refused = false;

/** The browser would not take the last draft it was given, so nobody may be told that one is kept. */
export const draftRefused = (): boolean => refused;

/** Stores the draft under `key`; false when the browser would not take it: storage full, or blocked. */
export function saveDraft(userId: string | null | undefined, key: string, draft: WorkflowDraft): boolean {
  try {
    const store = storage(userId);
    store?.setItem(key, JSON.stringify(draft));
    refused = store === null;
  } catch {
    refused = true;
  }
  return !refused;
}

// localStorage can hold hand-edited or stale-schema data — a malformed draft reads as "no draft".
function parseDraft(key: string, raw: string | null): StoredDraft | null {
  try {
    const d = JSON.parse(raw ?? "null") as Partial<WorkflowDraft> | null;
    if (!isDocument(d) || !isDocument(d.ir) || typeof d.savedAt !== "string") return null;
    return {
      key,
      ir: d.ir,
      name: typeof d.name === "string" ? d.name : "",
      savedAt: d.savedAt,
      ...(typeof d.template === "string" && d.template ? { template: d.template } : {}),
      ...(isDocument(d.base) && typeof d.base.versionId === "string" && isDocument(d.base.ir) ? { base: d.base } : {}),
    };
  } catch {
    return null;
  }
}

/** Every draft this account keeps of the workflow in this browser, newest first. */
export function loadDrafts(userId: string | null | undefined, workflowId: string | null): StoredDraft[] {
  const store = storage(userId);
  if (!store) return [];
  const prefix = accountPrefix(userId!);
  return Array.from({ length: store.length }, (_, i) => store.key(i) ?? "")
    .filter((key) => key.startsWith(prefix) && isDraftOf(key.slice(prefix.length), workflowId ?? "scratch"))
    .map((key) => parseDraft(key, store.getItem(key)))
    .filter((draft) => draft !== null)
    .sort((a, b) => b.savedAt.localeCompare(a.savedAt));
}

export function dropDraft(userId: string | null | undefined, key: string): void {
  try {
    storage(userId)?.removeItem(key);
  } catch {
    /* ignore */
  }
}
