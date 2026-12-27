// Resumable editor drafts: per-user AUTO-SAVED working state, explicitly NOT a version. Each open editor
// keeps its own, so no tab writes over or drops another's; keyed per user so two accounts never cross-read.
// localStorage-backed, so deliberately single-device.

import type { WorkflowVersionSummary } from "@/api/client";
import { irContentKey } from "@/lib/irCompare";
import { UNTITLED_WORKFLOW } from "@/lib/workflowNames";

/** What unsaved edits were made on: the version a save of them is checked against, and the document they changed. */
export interface DraftBase {
  versionId: string;
  ir: Record<string, unknown>;
}

/** When each editor last changed a draft, by the editor. */
export type DraftChanges = Record<string, string>;

/** A resumable editor draft; `savedAt` is an ISO timestamp so it feeds `timeAgo` directly. */
export interface WorkflowDraft {
  ir: Record<string, unknown>;
  name: string;
  savedAt: string;
  /** What names a new workflow's draft in its address, and its chat with the composer. */
  id?: string;
  /** The changes that went into a new workflow's draft: they tell another tab's own work from what this one grew from. */
  made?: DraftChanges;
  /** The template a new workflow's draft started from, so resuming it still saves a draft. */
  template?: string;
  /** Resuming on it makes a version saved since a merge, instead of something the draft undoes. */
  base?: DraftBase;
}

/** A draft as found in the browser, with the key it is dropped by. */
export interface StoredDraft extends WorkflowDraft {
  key: string;
}

/** What a draft is called wherever it is named. */
export const nameOfDraft = ({ name, ir }: WorkflowDraft): string =>
  name.trim() || (typeof ir.name === "string" && ir.name.trim()) || UNTITLED_WORKFLOW;

const editorOf = (draft: StoredDraft): string => /:~([^:]+):/.exec(draft.key)?.[1] || "scratch";

/** The changes that went into `draft`; one from an earlier release tells only when it was kept. */
export const changesIn = (draft: StoredDraft): DraftChanges => draft.made ?? { [editorOf(draft)]: draft.savedAt };

/** Whether what holds `whole` grew from what holds `part`, or is the same. */
const wentInto = (part: DraftChanges, whole: DraftChanges): boolean => Object.entries(part).every(([editor, at]) => at <= (whole[editor] ?? ""));

/** The name a new workflow's draft goes by; one from an earlier release has only its key's. */
export const draftIdOf = (draft: StoredDraft): string => draft.id ?? editorOf(draft);

/** The chat of the new workflow that draft names; undefined for a draft from an earlier release, which had one chat for all. */
export const chatOfDraft = (draftId: string): string | undefined => (/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(draftId) ? draftId : undefined);

const isDocument = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

const isChanges = (value: unknown): value is DraftChanges => isDocument(value) && Object.values(value).every((at) => typeof at === "string");

const accountPrefix = (userId: string) => `orchestr:draft:${userId}:`;

/** Where one editor keeps its draft of a workflow; null workflowId ⇒ of a new one ("scratch"). */
export function draftKeyOf(userId: string, workflowId: string | null, editor: string): string {
  return `${accountPrefix(userId)}~${editor}:${workflowId ?? "scratch"}`;
}

// A draft an earlier release kept has no editor in its key: that release had one slot per workflow.
const slotIn = (rest: string) => rest.replace(/^~[^:]*:/, "");

/** Where this account's things are kept; SSR-safe: nothing to read/write without a real user + a `window`. */
export function storage(userId: string | null | undefined): Storage | null {
  if (!userId || typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    // Storage disabled (private mode / blocked cookies) — drafts just no-op.
    return null;
  }
}

/** What this browser stores once this account signed out here on purpose: its session has ended and its drafts are deleted. */
export const signedOutKey = (userId: string) => `orchestr:drafts-deleted:${userId}`;

/** Answers, whenever it is called, whether this account has signed out here on purpose since: by the mark alone, as the cookie can read signed in for some milliseconds more. */
export function watchSignOut(userId: string | null | undefined): () => boolean {
  const mark = () => {
    try {
      return storage(userId)?.getItem(signedOutKey(userId!)) ?? null;
    } catch {
      return null;
    }
  };
  const before = mark();
  return () => {
    const now = mark();
    return now !== null && now !== before;
  };
}

/** Stores the draft under `key`; false when the browser would not take it: storage full, or blocked. */
export function saveDraft(userId: string | null | undefined, key: string, draft: WorkflowDraft): boolean {
  try {
    const store = storage(userId);
    store?.setItem(key, JSON.stringify(draft));
    return store !== null;
  } catch {
    return false;
  }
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
      ...(typeof d.id === "string" && d.id ? { id: d.id } : {}),
      ...(isChanges(d.made) && Object.keys(d.made).length > 0 ? { made: d.made } : {}),
      ...(typeof d.template === "string" && d.template ? { template: d.template } : {}),
      ...(isDocument(d.base) && typeof d.base.versionId === "string" && isDocument(d.base.ir) ? { base: d.base } : {}),
    };
  } catch {
    return null;
  }
}

/** Every key `store` holds that begins with `prefix`. */
export const keysUnder = (store: Storage, prefix: string): string[] =>
  Array.from({ length: store.length }, (_, i) => store.key(i) ?? "").filter((key) => key.startsWith(prefix));

function draftKeys(store: Storage, userId: string, isWanted: (slot: string) => boolean): string[] {
  const prefix = accountPrefix(userId);
  return keysUnder(store, prefix).filter((key) => isWanted(slotIn(key.slice(prefix.length))));
}

/** Every draft this account keeps of the workflow in this browser, newest first. */
export function loadDrafts(userId: string | null | undefined, workflowId: string | null): StoredDraft[] {
  const store = storage(userId);
  if (!store) return [];
  return draftKeys(store, userId!, (slot) => slot === (workflowId ?? "scratch"))
    .map((key) => parseDraft(key, store.getItem(key)))
    .filter((draft) => draft !== null)
    .sort((a, b) => b.savedAt.localeCompare(a.savedAt));
}

/** A workflow never saved. */
export interface NewWorkflowDraft extends StoredDraft {
  /** Set where another tab left a newer one of the same draft that says something else: what opens just this one, as a draft of its own. */
  copy?: string;
}

/** Whether two tabs kept the same draft in the same state. */
export const isSameDraft = (a: StoredDraft, b: StoredDraft): boolean =>
  a.key === b.key || (draftIdOf(a) === draftIdOf(b) && a.name === b.name && irContentKey(a.ir) === irContentKey(b.ir));

/** This account's workflows never saved, newest first; one that two tabs left in different states is there twice. */
export function newWorkflowDrafts(userId: string | null | undefined): NewWorkflowDraft[] {
  const drafts = loadDrafts(userId, null);
  return drafts
    .filter((draft, i) => drafts.findIndex((d) => isSameDraft(d, draft)) === i)
    .map((draft) => (drafts.find((d) => draftIdOf(d) === draftIdOf(draft)) === draft ? draft : { ...draft, copy: editorOf(draft) }));
}

/** The draft an address names: the newest of that id, or the one `copy` of it. */
export function draftToOpen(userId: string | null | undefined, draftId: string, copy: string | null): StoredDraft | null {
  return loadDrafts(userId, null).find((d) => (copy ? editorOf(d) === copy : draftIdOf(d) === draftId)) ?? null;
}

/** What of a new workflow's draft has ended, last at `at`, and as which workflow if it was saved. */
interface EndedDraft {
  at: string;
  workflowId?: string;
  /** Whatever grew no further than these changes. */
  upTo: DraftChanges;
  /** States deleted one by one, while another of the draft stayed. */
  deleted: DraftChanges[];
}

const A_MONTH_MS = 30 * 24 * 60 * 60_000;
/** Whether what was noted at `at` has served its time: the server keeps a chat about a workflow never saved no longer either. */
export const isPast = (at: string): boolean => !(Date.parse(at) > Date.now() - A_MONTH_MS);

const endedPrefix = (userId: string) => `orchestr:draft-ended:${userId}:`;

function endedIn(store: Storage, key: string): EndedDraft | null {
  try {
    const ended = JSON.parse(store.getItem(key) ?? "null") as Partial<EndedDraft> | null;
    if (typeof ended?.at !== "string") return null;
    return {
      at: ended.at,
      ...(typeof ended.workflowId === "string" ? { workflowId: ended.workflowId } : {}),
      upTo: isChanges(ended.upTo) ? ended.upTo : {},
      deleted: Array.isArray(ended.deleted) ? ended.deleted.filter(isChanges) : [],
    };
  } catch {
    return null;
  }
}

const copiesOf = (userId: string | null | undefined, draftId: string) => loadDrafts(userId, null).filter((d) => draftIdOf(d) === draftId);

/** Drops `copies` of a new workflow's draft, and notes it for the open tabs that hold the same. */
function end(userId: string | null | undefined, draftId: string, copies: StoredDraft[], how: Partial<Pick<EndedDraft, "workflowId" | "deleted">> & { upTo?: DraftChanges[] }): void {
  const store = storage(userId);
  if (!store) return;
  for (const { key } of copies) dropDraft(userId, key);
  const prefix = endedPrefix(userId!);
  for (const key of keysUnder(store, prefix)) if (isPast(endedIn(store, key)?.at ?? "")) dropDraft(userId, key);
  const before = endedIn(store, prefix + draftId);
  const upTo = { ...before?.upTo };
  for (const [editor, at] of (how.upTo ?? []).flatMap((made) => Object.entries(made))) if (at > (upTo[editor] ?? "")) upTo[editor] = at;
  const ended: EndedDraft = {
    at: new Date().toISOString(),
    workflowId: how.workflowId ?? before?.workflowId,
    upTo,
    deleted: [...(before?.deleted ?? []), ...(how.deleted ?? [])],
  };
  try {
    store.setItem(prefix + draftId, JSON.stringify(ended));
  } catch {
    /* ignore */
  }
  // A browser tells only its other tabs, and this one can be showing the draft in a list by now.
  window.dispatchEvent(new StorageEvent("storage", { key: prefix + draftId }));
}

/** Ends a new workflow's draft saved as `workflowId`: each copy that went into what was `saved` or says the same goes, in open tabs too. Another tab's own work stays. */
export function endSavedDraft(userId: string | null | undefined, draftId: string, saved: { made: DraftChanges; ir: unknown }, workflowId: string): void {
  const doc = irContentKey(saved.ir);
  const isSaved = (d: StoredDraft) => wentInto(changesIn(d), saved.made) || irContentKey({ ...d.ir, name: nameOfDraft(d) }) === doc;
  const copies = copiesOf(userId, draftId).filter(isSaved);
  end(userId, draftId, copies, { workflowId, upTo: [saved.made, ...copies.map(changesIn)] });
}

/** Deletes a new workflow's draft in the state `draft` has, in open tabs too; with the last one, also what it grew from. */
export function deleteNewDraft(userId: string | null | undefined, draft: StoredDraft): void {
  const all = copiesOf(userId, draftIdOf(draft));
  const copies = all.filter((d) => isSameDraft(d, draft));
  const states = copies.map(changesIn);
  end(userId, draftIdOf(draft), copies, copies.length === all.length ? { upTo: states } : { deleted: states });
}

/** Whether a new workflow's draft with the changes `made` was saved or deleted, in any tab. */
export function hasEnded(userId: string | null | undefined, draftId: string, made: DraftChanges): boolean {
  const store = storage(userId);
  const ended = store && endedIn(store, endedPrefix(userId!) + draftId);
  return !!ended && (wentInto(made, ended.upTo) || ended.deleted.some((state) => wentInto(made, state) && wentInto(state, made)));
}

/** The draft that workflow was saved from in this browser, whose chat may still go by it. */
export function draftSavedAs(userId: string | null | undefined, workflowId: string): string | undefined {
  const store = storage(userId);
  if (!store) return undefined;
  const prefix = endedPrefix(userId!);
  const key = keysUnder(store, prefix).find((k) => endedIn(store, k)?.workflowId === workflowId);
  return key && chatOfDraft(key.slice(prefix.length));
}

/** A draft made on a branch the workflow no longer has. */
export interface OrphanDraft extends StoredDraft {
  goneBranch: string;
}

/** Every draft this account keeps of the workflow on branches that aren't among `branches`, their older versions' too; one without its base is left out, as main can't tell what it would undo. */
export function draftsOfGoneBranches(userId: string | null | undefined, workflowId: string, branches: string[]): OrphanDraft[] {
  const store = storage(userId);
  if (!store) return [];
  const prefix = `${workflowId}@`;
  return draftKeys(store, userId!, (slot) => slot.startsWith(prefix)).flatMap((key) => {
    const named = slotIn(key.slice(accountPrefix(userId!).length)).slice(prefix.length);
    const goneBranch = named.replace(/#v\d+$/, "");
    const draft = [named, goneBranch].some((name) => branches.includes(name)) ? null : parseDraft(key, store.getItem(key));
    return draft?.base ? [{ ...draft, goneBranch }] : [];
  });
}

/** Forgets every draft this account keeps of a workflow it can't open again: its branches' and older versions' too. */
export function dropDraftsOf(userId: string | null | undefined, workflowId: string): void {
  const store = storage(userId);
  if (!store) return;
  const isOfIt = (slot: string) => slot === workflowId || slot.startsWith(`${workflowId}@`) || slot.startsWith(`${workflowId}#`);
  for (const key of draftKeys(store, userId!, isOfIt)) dropDraft(userId, key);
}

/** The saved workflows this account has unsaved edits to in this browser, by name, newest first, each once. */
export function editedWorkflows(userId: string | null | undefined): string[] {
  const store = storage(userId);
  if (!store) return [];
  const names = new Map<string, string>();
  const drafts = draftKeys(store, userId!, (slot) => slot !== "scratch")
    .map((key) => parseDraft(key, store.getItem(key)))
    .filter((draft) => draft !== null)
    .filter((draft) => !draft.base || irContentKey(draft.ir) !== irContentKey(draft.base.ir))
    .sort((a, b) => b.savedAt.localeCompare(a.savedAt));
  for (const draft of drafts) {
    // Two of one workflow, on its branches or versions, are one.
    const workflow = slotIn(draft.key.slice(accountPrefix(userId!).length)).replace(/[@#].*$/, "");
    if (!names.has(workflow)) names.set(workflow, nameOfDraft(draft));
  }
  return [...names.values()];
}

/** Forgets every draft this account keeps in this browser, for good: no other open tab writes its own back. */
export function dropEveryDraft(userId: string | null | undefined): void {
  const store = storage(userId);
  if (!store) return;
  for (const key of draftKeys(store, userId!, () => true)) dropDraft(userId, key);
  try {
    store.setItem(signedOutKey(userId!), String(Date.now()));
  } catch {
    /* ignore */
  }
}

/** The draft with what it was edited from. One without it is from an earlier release, which opened the highest version number: so, the highest there was when it was kept. */
export function withBase(draft: StoredDraft, versions: WorkflowVersionSummary[], openedFrom?: Record<string, unknown>): StoredDraft {
  const madeAt = (v: WorkflowVersionSummary) => Date.parse(v.created_at ?? "");
  const dated = versions.filter((v) => !Number.isNaN(madeAt(v)));
  if (draft.base || dated.length === 0) return draft;
  const by = dated.filter((v) => madeAt(v) <= Date.parse(draft.savedAt));
  const base =
    by.length > 0
      ? by.reduce((a, b) => (b.version_number > a.version_number ? b : a))
      : dated.reduce((a, b) => (madeAt(b) < madeAt(a) ? b : a));
  return { ...draft, base: { versionId: base.id, ir: openedFrom ?? base.workflow_json } };
}

export function dropDraft(userId: string | null | undefined, key: string): void {
  try {
    storage(userId)?.removeItem(key);
  } catch {
    /* ignore */
  }
}
