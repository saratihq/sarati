"use client";

import { create } from "zustand";
import * as api from "@/api/client";
import { dropDraftsOf, type DraftBase } from "@/lib/drafts";
import { draftOnScreen, type OwnDraft } from "@/lib/useDraftAutosave";
import { localSessionUserId, readLocalSession } from "@/lib/localSession";
import { warnOf, warnSaved } from "@/lib/save-warnings";
import { nameForNewStep } from "@/lib/stepName";
import { atNoStep } from "@/lib/stepWarnings";
import { toast } from "@/lib/toast";
import { replyStepFor } from "@/lib/answering";
import * as irGraph from "@/lib/irGraph";
import { irCanvasKey, irContentKey } from "@/lib/irCompare";
import { newestVersion } from "@/lib/branchChanges";
import { namesLeftBehind, referToCopies } from "@/lib/copiedReferences";
import { freeStepId } from "@/lib/stepIds";
import { defaultParamsFromSchema } from "@/lib/constants";
import { actsAsOwner, useOrgs } from "@/store/useOrgs";
import { useStepSamples } from "@/store/useStepSamples";
import { UNTITLED_WORKFLOW } from "@/lib/workflowNames";
import { shownAtSteps, tellWarnings } from "@/store/useStepWarnings";
import type {
  ExtractionResult,
  DiscoveredNode,
  WorkflowSummary,
  ConfigurationResponse,
} from "@/api/client";

/** The unnamed workflow's name — the ONE place it is spelled, so "was it renamed?" has one answer. */
/** The workflows a real Run of which completed in this tab, by what their samples are kept under. */
const ranHere = new Set<string>();

/** The document a new workflow starts from: a trigger, and nothing after it. */
export const blankWorkflow = (name = UNTITLED_WORKFLOW): Record<string, unknown> => ({
  version: "1",
  name,
  description: "",
  nodes: [
    {
      id: "trigger",
      name: "Trigger",
      node_type: "orchestr:trigger",
      type_version: 1,
      parameters: {},
      position: { x: 60, y: 300 },
      metadata: {},
    },
  ],
  edges: [],
  settings: { timezone: null, error_workflow: null, execution_timeout: null },
  metadata: { engine: "orchestr" },
});

export type View = "dashboard" | "pipeline";

export type Step =
  "chat" | "extract" | "discover" | "generate" | "preview" | "execute";

export interface Message {
  role: "user" | "ai";
  text: string;
}

/** Canvas coordinates by IR node id. */
export type NodePositions = Record<string, { x: number; y: number }>;

/** Canvas history, edits and moves alike: prior documents (past) and undone ones (future). */
export interface CanvasHistory {
  past: Array<Record<string, unknown>>;
  future: Array<Record<string, unknown>>;
}

/** How a save of the canvas ended — so a caller reports only what actually happened. */
export type SaveOutcome =
  | { kind: "committed"; versionNumber: number; branch: string }
  | {
      kind: "unchanged";
      /** The version the canvas equals, when the service named it. */
      matches: number | null;
      branch: string;
    }
  | { kind: "moved" }
  | { kind: "failed"; message: string }
  /** It answered after its editor was left: a toast has said how it went, and what is on screen now is not about it. */
  | { kind: "left" };

/** How opening a workflow in the editor went; `gone` when it doesn't exist for this account, not when it just couldn't be loaded. */
export type EditOpening =
  | { kind: "open"; versions: api.WorkflowVersionSummary[] }
  /** `retry` when asking again may open it. */
  | { kind: "failed"; gone: boolean; reason: string; retry: boolean };

/** The head-moved-under-us facts a 409 `branch_moved` carries. */
export interface BranchMovedState {
  /** The version now at the branch head — what rebase/discard reload onto. */
  currentHeadVersionId: string;
  /** Its number, for the dialog copy ("someone committed v7 while you edited"). */
  currentHeadVersionNumber: number;
  /** The stale base we tried to commit against (echoed by the service). */
  baseVersionId: string | null;
  /** The older version that was being saved as it is: it has no edits to rebase, only a head to know about first. */
  bringingBack?: { version: number; headBy: string | null; headMessage: string | null };
}

interface WorkflowState {
  // View routing
  view: View;

  // Pipeline state
  step: Step;
  messages: Message[];
  requirements: ExtractionResult | null;
  discoveredNodes: DiscoveredNode[];
  discoveryQuery: string;
  workflowJson: Record<string, unknown> | null;
  // workflowJson IS the IR document; mirrored here because the canvas renders from workflowIr.
  workflowIr: Record<string, unknown> | null;
  nodeCount: number;
  connectionsCount: number;
  workflowId: string | null;
  /** What a workflow goes by until it is saved and has an id: its draft's, or one of its own each time one is opened. */
  newWorkflowKey: string;
  workflowUrl: string | null;
  workflowName: string | null;
  /** Whether the workflow just created went live; false when a member saved it for an owner or admin to publish. */
  createdLive: boolean | null;
  isLoading: boolean;
  error: string | null;
  warning: string | null;
  stripReady: boolean;
  originalMessage: string;

  // ── Creation-canvas editor ──
  /** "draft" = pre-deploy (edits live only in the store); "deployed" = Save commits a new version. */
  editorMode: "draft" | "deployed";
  /** Uncommitted edits exist vs lastGeneratedJson (draft) or the saved head (deployed). */
  dirty: boolean;
  /** Snapshot backing "Revert edits" — the baseline the working doc is dirty against. */
  lastGeneratedJson: Record<string, unknown> | null;
  /** The template the new workflow started from; its Save makes a draft, whoever saves it. */
  templateSlug: string | null;
  /** Whether a real Run of the workflow on the canvas is known to have completed. */
  ranForReal: boolean;
  /** One completed, of the workflow whose samples are kept under `scope`, which may have been left since. */
  noteRealRun: (scope: string) => void;

  // Dashboard state
  workflows: WorkflowSummary[];
  /** The workspace `workflows` is of, null for personal; undefined until a load is made. */
  dashboardOrgId: string | null | undefined;
  /** A load of the list has worked, so an empty `workflows` means there are none. */
  dashboardLoaded: boolean;
  dashboardLoadingMore: boolean;
  /** The last load of the list failed; what was loaded before is kept. */
  dashboardFailed: boolean;
  dashboardMoreFailed: boolean;
  dashboardTotal: number;
  dashboardHasMore: boolean;
  dashboardOffset: number;
  highlightedWorkflowId: string | null;
  selectedWorkflowId: string | null;
  selectedConfig: ConfigurationResponse | null;

  // Pipeline actions
  /** `left` when the answer came after its page was left; the store then holds something else. */
  deploy: () => Promise<{ left: boolean }>;
  goToStep: (step: Step) => void;
  setStripReady: (ready: boolean) => void;
  setError: (error: string | null) => void;
  reset: () => void;

  // ── Canvas undo/redo ──
  /** A step moved is a step to undo, like an edit; it still makes no version and is nothing to save. */
  history: CanvasHistory;
  /** Take the last edit or move back (no-op when the past is empty). */
  undo: () => void;
  /** Do the last undone edit or move again (no-op when the future is empty). */
  redo: () => void;

  // Canvas/graph editing (Review step editor)
  /** Move steps, by IR node id, as one change: one document update and one pending layout save. */
  updateNodePositions: (positions: NodePositions) => void;
  /** Seed a fresh built-in document (trigger only) for from-scratch authoring; `draftId` is what its draft goes by. */
  startScratch: (as?: { name: string; draftId: string }) => void;
  /** Start a new workflow from a template's document, which is the undo floor. */
  startFromTemplate: (ir: Record<string, unknown>, slug: string | null, draftId?: string) => void;
  /** Add a catalog action / control node to the IR document, wired from the current leaf. */
  addIrNodeFromCatalog: (entry: import("@/api/client").NodeTypeEntry) => void;
  /** Adds a Reply step after the step that answers now; its id, or null when the document can't be edited. */
  addReplyStep: () => string | null;
  /** Patch an IR node's display name, parameters, and/or node_type (inspector). */
  updateIrNode: (
    nodeId: string,
    patch: {
      name?: string;
      parameters?: Record<string, unknown>;
      node_type?: string;
      metadata?: Record<string, unknown>;
    },
    opts?: { markDirty?: boolean },
  ) => void;
  /** Rename the working document (deploy uses workflowJson.name). */
  setWorkflowDocName: (name: string) => void;
  /** Append an empty Switch case; the default slides one port up so its wire stays the default. */
  addSwitchCase: (nodeId: string) => void;
  /** Remove a Switch case (keeping at least one); higher ports slide down so wires still follow their case. */
  removeSwitchCase: (nodeId: string, index: number) => void;
  /** Switch a loop between `items` and `while`, seeding `while`'s required fields and keeping the other mode's. */
  setLoopMode: (nodeId: string, mode: "items" | "while") => void;
  deleteWorkflowNode: (name: string) => void;
  /** Paste nodes with fresh collision-free ids; only edges with BOTH endpoints copied survive. Returns the new ids. */
  pasteNodes: (
    nodes: Array<Record<string, unknown>>,
    edges: Array<Record<string, unknown>>,
  ) => string[];
  addWorkflowConnection: (
    source: string,
    target: string,
    port?: number,
    portType?: "main" | "error" | "tool",
  ) => void;
  removeWorkflowConnection: (
    source: string,
    target: string,
    port?: number,
    portType?: "main" | "error" | "tool",
  ) => void;
  beginDeployedEdit: () => void;
  saveDeployedEdits: (message?: string) => Promise<SaveOutcome>;
  /** Load a branch's HEAD graph into the editor in "deployed" mode. */
  loadForEdit: (
    workflowId: string,
    branch?: string,
    fromVersion?: number,
  ) => Promise<EditOpening>;
  /** Which branch the editor is working on — set by loadForEdit, read by saveDeployedEdits. */
  editBranch: string;
  /** That branch refuses saves, so nothing may write to its canvas for the person. */
  editBranchProtected: boolean;
  /** Opened FROM an old version (continue-from-vN): Save still appends a NEW head — vN stays immutable. */
  editFromVersion: number | null;
  /** The version production runs for the workflow open in the editor; null until it is published. */
  editLiveVersion: number | null;
  /** The workflow open in the editor is switched off, so nothing but a person starts it. */
  editSwitchedOff: boolean;
  /** The workflow being edited is the example, not a copy of it. */
  editIsExample: boolean;
  /** The workspace of the workflow being edited; null while it is not known, and for one made before workspaces. */
  editOrgId: string | null;
  /** Optimistic-concurrency base: the head version this doc was last synced from. */
  baseVersionId: string | null;
  /** Set on a 409 `branch_moved`; drives BranchMovedDialog — we never silently retry or overwrite. */
  branchMoved: BranchMovedState | null;
  /** Three-way-merge our edits onto the moved-on head, then re-commit against the fresh base. */
  rebaseOntoHead: (message?: string) => Promise<SaveOutcome>;
  /** Drop local edits and load the current head as the clean baseline. */
  discardAndLoadHead: () => Promise<void>;
  /** Close the branch-moved dialog without resolving (keeps local edits intact). */
  dismissBranchMoved: () => void;
  /** Load an IR doc as unsaved working state, measured against what it was edited from: `base` when given, else the baseline already loaded. */
  resumeDraftIr: (ir: Record<string, unknown>, base?: DraftBase) => void;

  // View actions
  goToDashboard: () => void;

  // Dashboard actions
  /** The dashboard came on screen: load its list, with nothing said yet about an earlier load that failed. */
  openDashboard: () => Promise<void>;
  /** Load the list again; a failure on screen stays until it answers. */
  fetchWorkflows: () => Promise<void>;
  loadMoreWorkflows: () => Promise<void>;
  /** Drop a deleted workflow from the loaded list, so the dashboard never shows it while it reloads. */
  forgetWorkflow: (id: string) => void;
  selectWorkflow: (id: string | null) => void;
  fetchWorkflowConfig: (id: string) => Promise<ConfigurationResponse | null>;
  clearHighlight: () => void;
}

const saidOfSaves = new Map<string, number[]>();

/** The toasts about saving `branch` that stay until closed: a save of it that goes through takes down those there when it began, never what a later save said. */
function saidOfSaving(workflowId: string, branch: string) {
  const key = `${workflowId}:${branch}`;
  const before = saidOfSaves.get(key) ?? [];
  return {
    keep: (id: number | undefined) => {
      if (id !== undefined) saidOfSaves.set(key, [...(saidOfSaves.get(key) ?? []), id]);
    },
    takeDown: () => {
      for (const id of before) toast.dismiss(id);
      saidOfSaves.set(key, (saidOfSaves.get(key) ?? []).filter((id) => !before.includes(id)));
    },
  };
}

/** W2: the save succeeded — but say which data refs would break the run. */
function warnBrokenRefs(warnings: string[] | undefined): number | undefined {
  if (!warnings || warnings.length === 0) return undefined;
  return warnOf("Saved, but a data reference looks broken", warnings);
}

/** Says what the service flagged about the saved `doc`, but for what the editor shows at its steps, or does from now on: `left` once it was left, `stays` while it goes on showing just that. */
function sayFlagged(
  doc: Record<string, unknown>,
  { warnings, ref_warnings }: Pick<api.DeployResult, "warnings" | "ref_warnings">,
  said: ReturnType<typeof saidOfSaving>,
  { left, stays }: { left: boolean; stays: boolean },
): void {
  const known = !left && shownAtSteps(doc);
  const here = !left && stays;
  // The save answered before the editor's own check, which can still fail.
  if (!known && here) tellWarnings(irContentKey(doc), warnings ?? []);
  // These come without their step.
  if (!known) said.keep(warnBrokenRefs(ref_warnings));
  said.keep(warnSaved("Saved, with a warning", known || here ? atNoStep(doc, warnings) : warnings));
}

/** The workflow was created — but its trigger never came up, so nothing will fire it yet. */
function warnInactiveTrigger(result: api.DeployResult): void {
  if (result.activated !== false) return;
  toast.warning(
    "Created, but the trigger is not live yet",
    result.activation_error ?? undefined,
  );
}

/** Node count on an IR document. */
function workflowNodeCount(workflow: Record<string, unknown>): number {
  return Array.isArray(workflow.nodes)
    ? (workflow.nodes as unknown[]).length
    : 0;
}

/** Edge count on an IR document. */
function workflowConnectionCount(workflow: Record<string, unknown>): number {
  return Array.isArray(workflow.edges)
    ? (workflow.edges as unknown[]).length
    : 0;
}

// Graph surgery requires both mirrors to be IR documents.
function canEditIrGraph(s: WorkflowState): boolean {
  return (
    irGraph.isIrDocument(s.workflowJson) && irGraph.isIrDocument(s.workflowIr)
  );
}

// ─── Draft persistence ───
// The draft slice round-trips through sessionStorage so F5 resumes; closing the tab discards it, by design.

const DRAFT_KEY = "orchestr_pipeline_draft";

type DraftSlice = Pick<
  WorkflowState,
  | "view"
  | "step"
  | "messages"
  | "requirements"
  | "discoveredNodes"
  | "discoveryQuery"
  | "workflowJson"
  | "workflowIr"
  | "nodeCount"
  | "connectionsCount"
  | "workflowId"
  | "workflowUrl"
  | "workflowName"
  | "stripReady"
  | "originalMessage"
  | "editorMode"
  | "dirty"
  | "lastGeneratedJson"
>;

function loadDraft(): Partial<DraftSlice> | null {
  try {
    const raw = sessionStorage.getItem(DRAFT_KEY);
    if (!raw) return null;
    const draft = JSON.parse(raw) as DraftSlice;
    if (draft.view !== "pipeline") return null;
    // Land every resumable draft on the phase that can actually continue it.
    if (draft.step === "extract" || draft.step === "discover") {
      draft.step = "chat";
    }
    if (draft.step === "generate" && !draft.stripReady) {
      draft.step = "chat";
      draft.workflowJson = null;
      draft.workflowIr = null;
      draft.nodeCount = 0;
      draft.connectionsCount = 0;
    }
    if (draft.step === "chat" && draft.discoveredNodes?.length) {
      draft.stripReady = true;
    }
    // The preview always carries its action strip.
    if (draft.step === "preview" && draft.workflowJson) {
      draft.stripReady = true;
    }
    // "deployed" editing needs a workflow id to sync against.
    if (draft.editorMode === "deployed" && !draft.workflowId) {
      draft.editorMode = "draft";
      draft.dirty = false;
    }
    return draft;
  } catch {
    return null;
  }
}

function saveDraft(s: WorkflowState): void {
  try {
    if (
      s.view !== "pipeline" ||
      (s.step === "chat" && s.messages.length === 0)
    ) {
      sessionStorage.removeItem(DRAFT_KEY);
      return;
    }
    const draft: DraftSlice = {
      view: s.view,
      step: s.step,
      messages: s.messages,
      requirements: s.requirements,
      discoveredNodes: s.discoveredNodes,
      discoveryQuery: s.discoveryQuery,
      workflowJson: s.workflowJson,
      workflowIr: s.workflowIr,
      nodeCount: s.nodeCount,
      connectionsCount: s.connectionsCount,
      workflowId: s.workflowId,
      workflowUrl: s.workflowUrl,
      workflowName: s.workflowName,
      stripReady: s.stripReady,
      originalMessage: s.originalMessage,
      editorMode: s.editorMode,
      dirty: s.dirty,
      lastGeneratedJson: s.lastGeneratedJson,
    };
    sessionStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
  } catch {
    // Quota exceeded or serialization failure — the draft just isn't saved.
  }
}

function clearDraft(): void {
  try {
    sessionStorage.removeItem(DRAFT_KEY);
  } catch {
    /* ignore */
  }
}

// Debounced layout writer: moves on a saved head PATCH coordinates in place (no version, no dirty).
const pendingLayout: {
  wfId: string | null;
  branch: string;
  positions: NodePositions;
} = {
  wfId: null,
  branch: "main",
  positions: {},
};
let layoutTimer: ReturnType<typeof setTimeout> | null = null;
function sendPendingLayout(): void {
  const { wfId: id, branch, positions } = pendingLayout;
  pendingLayout.wfId = null;
  pendingLayout.positions = {};
  if (!id) return;
  void api.patchWorkflowLayout(id, branch, positions).catch(() => {
    /* quiet: presentation only — reload shows the last persisted layout */
  });
}
function queueLayoutPatch(
  wfId: string,
  branch: string,
  positions: NodePositions,
): void {
  if (pendingLayout.wfId !== wfId || pendingLayout.branch !== branch) {
    sendPendingLayout();
    pendingLayout.wfId = wfId;
    pendingLayout.branch = branch;
  }
  Object.assign(pendingLayout.positions, positions);
  if (layoutTimer) clearTimeout(layoutTimer);
  layoutTimer = setTimeout(sendPendingLayout, 900);
}

// Only the HEAD view of a saved workflow persists coordinates; a vN view's moves are ephemeral.
function keepPlaces(positions: NodePositions): void {
  const { workflowId, editorMode, editFromVersion, editBranch } = useWorkflow.getState();
  if (editorMode !== "deployed" || !workflowId || editFromVersion !== null || Object.keys(positions).length === 0) return;
  queueLayoutPatch(workflowId, editBranch, positions);
}

// Which opening of an editor the store holds; what an earlier one asked for must not land in this one.
let editSession = 0;

const newKey = (draftId?: string) => `new:${draftId ?? editSession}`;

/** What the samples of the workflow on the canvas are kept under. */
export const sampleScopeOf = (s: Pick<WorkflowState, "workflowId" | "newWorkflowKey">): string => s.workflowId ?? s.newWorkflowKey;

const cantOpen = (reason: string): EditOpening => ({ kind: "failed", gone: false, reason, retry: false });
const SUPERSEDED = cantOpen("Another workflow was opened.");

const reasonOf = (e: unknown, otherwise: string): string => (e instanceof Error ? e.message : otherwise);

const endedSession = (e: unknown): boolean => e instanceof api.ApiError && e.status === 401 && readLocalSession() === null;

const SIGNED_OUT_WITH_DRAFT = {
  kept: ". Your draft is kept on this device — sign in to go on from it.",
  refused: ", and this browser couldn't keep a draft of them.",
  none: ".",
};
const LEFT_WITH_DRAFT = {
  kept: " Your edits are kept as a draft.",
  refused: " This browser couldn't keep a draft of your edits.",
  none: "",
};

// A session that ended has the tab on its way to sign-in, so what it cost is said there too, without naming a workflow.
function sayNotSaved(title: string, reason: string, own: OwnDraft | null, e?: unknown): number {
  if (endedSession(e)) {
    return toast.errorAcrossPages(
      "Your edits weren't saved",
      `You were signed out before the save went through${SIGNED_OUT_WITH_DRAFT[own?.fate() ?? "none"]}`,
    );
  }
  return toast.error(title, reason);
}

function sayLeftUnsaved(
  name: unknown,
  reason: string,
  own: OwnDraft | null,
  e?: unknown,
  said?: ReturnType<typeof saidOfSaving>,
): SaveOutcome {
  const draft = LEFT_WITH_DRAFT[own?.fate() ?? "none"];
  const id = sayNotSaved(`Couldn't save "${String(name)}"`, `${reason.replace(/[.\s]*$/, ".")}${draft}`, own, e);
  said?.keep(id);
  return { kind: "left" };
}

// ─── Canvas undo/redo history ───
const HISTORY_LIMIT = 100;
const HISTORY_COMMIT_MS = 400;

function emptyHistory(): CanvasHistory {
  return { past: [], future: [] };
}

// The last document folded into history and its canvas key — the reference the next change is measured
// against. Module-scoped so it never re-renders and never serialises into the session draft.
let historyBaseline: Record<string, unknown> | null = null;
let historyBaselineKey: string | null = null;
let historyTimer: ReturnType<typeof setTimeout> | undefined;
let settlingIsEdit = false;

// Adopt a document as the history baseline, cancelling any pending debounced commit.
function primeHistoryBaseline(doc: Record<string, unknown> | null): void {
  if (historyTimer) {
    clearTimeout(historyTimer);
    historyTimer = undefined;
  }
  historyBaseline = irGraph.isIrDocument(doc) ? doc : null;
  historyBaselineKey = historyBaseline ? irCanvasKey(historyBaseline) : null;
}

// The baseline's content key, cached by reference: every edit is measured against the same saved document.
let baselineKey: { doc: Record<string, unknown>; key: string } | null = null;

// `dirty` is a CONTENT claim against the saved baseline (constitution #4), never "a setter ran".
function dirtyAgainst(
  doc: Record<string, unknown>,
  baseline: Record<string, unknown> | null,
): boolean {
  if (!baseline) return true;
  if (baselineKey?.doc !== baseline) baselineKey = { doc: baseline, key: irContentKey(baseline) };
  return irContentKey(doc) !== baselineKey.key;
}

// The set() patch that restores a document.
function historyRestorePatch(
  doc: Record<string, unknown>,
  history: CanvasHistory,
  lastGeneratedJson: Record<string, unknown> | null,
): Partial<WorkflowState> {
  return {
    workflowJson: doc,
    workflowIr: irGraph.isIrDocument(doc) ? doc : null,
    history,
    nodeCount: workflowNodeCount(doc),
    connectionsCount: workflowConnectionCount(doc),
    dirty: dirtyAgainst(doc, lastGeneratedJson),
  };
}

// Fold the document into the past IFF the canvas differs from the baseline, without waiting for it to settle.
function commitHistory(doc = useWorkflow.getState().workflowJson): void {
  clearTimeout(historyTimer);
  historyTimer = undefined;
  if (!irGraph.isIrDocument(doc)) return;
  const key = irCanvasKey(doc);
  const previous = historyBaseline;
  if (key === historyBaselineKey) return;
  historyBaseline = doc;
  historyBaselineKey = key;
  // First sight of a document: there's nothing before it to return to.
  if (!previous) return;
  useWorkflow.setState((s) => ({
    // A fresh change invalidates the redo stack.
    history: { past: [...s.history.past, previous].slice(-HISTORY_LIMIT), future: [] },
  }));
}

function restoreFromHistory(doc: Record<string, unknown>, history: CanvasHistory): void {
  const { workflowJson: current, lastGeneratedJson } = useWorkflow.getState();
  // Prime BEFORE setState(), so the commit the resulting change schedules sees no diff and stays a no-op.
  primeHistoryBaseline(doc);
  useWorkflow.setState(historyRestorePatch(doc, history, lastGeneratedJson));
  keepPlaces(irGraph.movedSince(current ?? {}, doc));
}

// Loads of the dashboard's list can overlap: only the newest one's failure counts, and no list goes back over a newer one.
let latestListLoad = 0;
let shownListLoad = 0;
const NO_LIST = {
  workflows: [],
  dashboardLoaded: false,
  dashboardLoadingMore: false,
  dashboardFailed: false,
  dashboardMoreFailed: false,
  dashboardTotal: 0,
  dashboardHasMore: false,
  dashboardOffset: 0,
};

/** Lands `theirs` on the canvas by a three-way merge from `base`; one that changed while the merge was out is merged again, so nothing put there meanwhile is lost. Null, with nothing landed, once `isOver`. */
export async function mergeOntoCanvas(
  base: Record<string, unknown>,
  theirs: Record<string, unknown>,
  isOver: () => boolean,
  madeOn?: DraftBase,
): Promise<Awaited<ReturnType<typeof api.composeMerge>> | null> {
  for (;;) {
    const ours = useWorkflow.getState().workflowJson;
    if (!ours || isOver()) return null;
    const merge = await api.composeMerge(base, ours, theirs);
    if (isOver()) return null;
    const { workflowJson, resumeDraftIr } = useWorkflow.getState();
    if (irCanvasKey(workflowJson) !== irCanvasKey(ours)) continue;
    resumeDraftIr(merge.merged, madeOn);
    return merge;
  }
}

/** What is left to do for a first save that put nothing live; `owner` is null while your role isn't known. */
function whoMakesItLive(owner: boolean | null): string {
  if (owner === null) return "it isn't live yet";
  return owner ? "publish it to make it live" : "an owner or admin makes it live";
}

export const useWorkflow = create<WorkflowState>((set, get) => ({
  view: "dashboard",
  step: "chat",
  messages: [],
  requirements: null,
  discoveredNodes: [],
  discoveryQuery: "",
  workflowJson: null,
  workflowIr: null,
  nodeCount: 0,
  connectionsCount: 0,
  workflowId: null,
  newWorkflowKey: newKey(),
  workflowUrl: null,
  workflowName: null,
  ranForReal: false,
  noteRealRun: (scope) => {
    ranHere.add(scope);
    const { workflowId, newWorkflowKey } = get();
    // It was started before the first save, which came first.
    if (workflowId && scope === newWorkflowKey) ranHere.add(workflowId);
    set({ ranForReal: ranHere.has(sampleScopeOf(get())) });
  },
  createdLive: null,
  isLoading: false,
  error: null,
  warning: null,
  stripReady: false,
  originalMessage: "",
  editorMode: "draft",
  editBranch: "main",
  editBranchProtected: false,
  editFromVersion: null,
  editLiveVersion: null,
  editSwitchedOff: false,
  editIsExample: false,
  editOrgId: null,
  baseVersionId: null,
  branchMoved: null,
  dirty: false,
  lastGeneratedJson: null,
  templateSlug: null,
  history: emptyHistory(),
  // Resume a refresh-interrupted draft — must stay LAST so it overrides the defaults above.
  ...(loadDraft() ?? {}),

  ...NO_LIST,
  dashboardOrgId: undefined,
  highlightedWorkflowId: null,
  selectedWorkflowId: null,
  selectedConfig: null,

  // ─── Pipeline Actions ───

  deploy: async () => {
    const { workflowJson, templateSlug, newWorkflowKey } = get();
    if (!workflowJson) return { left: false };
    const session = editSession;
    const left = () => session !== editSession;
    const own = draftOnScreen();
    const owner = actsAsOwner(useOrgs.getState());
    const sentAt = new Date().toISOString();

    set({ isLoading: true, error: null, warning: null, stripReady: false });
    try {
      const deployResult = await api.deployWorkflow(workflowJson, templateSlug ? { live: false, template: templateSlug } : {});
      useStepSamples.getState().rescope(newWorkflowKey, deployResult.workflow_id);
      set({ highlightedWorkflowId: deployResult.workflow_id });
      if (ranHere.has(newWorkflowKey)) ranHere.add(deployResult.workflow_id);
      // The draft is this workflow now, also where leaving kept it, unless it was edited since.
      own?.savedAs(deployResult.workflow_id, workflowJson, sentAt);
      if (!left()) {
        set({
          // What was edited since it was sent is unsaved work on the new workflow.
          lastGeneratedJson: workflowJson,
          dirty: dirtyAgainst(get().workflowJson ?? workflowJson, workflowJson),
          workflowId: deployResult.workflow_id,
          workflowUrl: deployResult.workflow_url,
          workflowName: deployResult.name,
          createdLive: deployResult.is_live !== false,
          isLoading: false,
          step: "execute",
        });
      }
      sayFlagged(workflowJson, deployResult, saidOfSaving(deployResult.workflow_id, "main"), { left: left(), stays: false });
      if (deployResult.is_live === false) {
        toast.success(
          templateSlug ? "Saved, not live yet" : "Saved on Sarati",
          templateSlug
            ? `Set "${deployResult.name}" up, then publish it`
            : `"${deployResult.name}" v1 is saved on main — ${whoMakesItLive(owner)}`,
        );
        return { left: left() };
      }
      toast.success(
        "Created on Sarati",
        `"${deployResult.name}" v1 is on main and live — later saves wait until you publish them`,
      );
      warnInactiveTrigger(deployResult);
      return { left: left() };
    } catch (e) {
      const error = reasonOf(e, "Failed to create workflow");
      if (left() || endedSession(e)) sayLeftUnsaved(workflowJson.name, error, own, e);
      // Restore the strip so Deploy stays reachable after a failure.
      if (!left()) set({ isLoading: false, stripReady: true, error });
      return { left: left() };
    }
  },

  goToStep: (step: Step) => set({ step, stripReady: false }),

  setStripReady: (ready: boolean) => set({ stripReady: ready }),

  setError: (error: string | null) => set({ error }),

  reset: () => {
    editSession += 1;
    clearDraft();
    primeHistoryBaseline(null);
    set({
      step: "chat",
      messages: [],
      requirements: null,
      discoveredNodes: [],
      discoveryQuery: "",
      workflowJson: null,
      workflowIr: null,
      nodeCount: 0,
      connectionsCount: 0,
      workflowId: null,
      newWorkflowKey: newKey(),
      workflowUrl: null,
      workflowName: null,
      createdLive: null,
      isLoading: false,
      error: null,
      warning: null,
      stripReady: false,
      originalMessage: "",
      editorMode: "draft",
      editBranch: "main",
      editBranchProtected: false,
      editLiveVersion: null,
      editSwitchedOff: false,
      editIsExample: false,
      editOrgId: null,
      baseVersionId: null,
      branchMoved: null,
      dirty: false,
      lastGeneratedJson: null,
      templateSlug: null,
      ranForReal: false,
      history: emptyHistory(),
    });
  },

  undo: () => {
    commitHistory();
    const { workflowJson, history } = get();
    const previous = history.past.at(-1);
    if (!previous) return;
    restoreFromHistory(previous, {
      past: history.past.slice(0, -1),
      future: workflowJson ? [...history.future, workflowJson] : history.future,
    });
  },

  redo: () => {
    commitHistory();
    const { workflowJson, history } = get();
    const next = history.future.at(-1);
    if (!next) return;
    restoreFromHistory(next, {
      past: workflowJson ? [...history.past, workflowJson] : history.past,
      future: history.future.slice(0, -1),
    });
  },

  // ─── Canvas Editor Actions ───
  // All graph edits flow through lib/irGraph so untouched nodes keep object identity —
  // the canvas's incremental parser depends on it.

  startScratch: (as) => {
    get().reset();
    const doc = blankWorkflow(as?.name);
    set({
      ...(as ? { newWorkflowKey: newKey(as.draftId) } : {}),
      workflowJson: doc,
      workflowIr: doc,
      editorMode: "deployed",
      step: "preview",
      nodeCount: 1,
      connectionsCount: 0,
      dirty: false,
      history: emptyHistory(),
    });
    // The seeded doc is the undo floor — the first authored edit reverts to it.
    primeHistoryBaseline(doc);
  },

  startFromTemplate: (ir, slug, draftId) => {
    get().reset();
    const newWorkflowKey = newKey(draftId);
    set({
      newWorkflowKey,
      workflowJson: ir,
      workflowIr: ir,
      editorMode: "deployed",
      step: "preview",
      nodeCount: irGraph.getIrNodes(ir).length,
      connectionsCount: irGraph.getIrEdges(ir).length,
      dirty: false,
      history: emptyHistory(),
      templateSlug: slug,
      ranForReal: ranHere.has(newWorkflowKey),
    });
    primeHistoryBaseline(ir);
  },

  addIrNodeFromCatalog: (entry) => {
    const s = get();
    if (!canEditIrGraph(s)) return;
    const doc = s.workflowJson!;
    const nodes = irGraph.getIrNodes(doc);
    const id = freeStepId(entry.name, nodes.map((n) => n.id), nodes);

    // Wire from the current leaf and place one column right of the widest node.
    const edges = irGraph.getIrEdges(doc);
    const hasOut = new Set(edges.map((e) => e.source_node_id));
    const leaf = [...nodes].reverse().find((n) => !hasOut.has(n.id)) ?? null;
    const maxX = nodes.reduce((m, n) => Math.max(m, n.position?.x ?? 0), 0);
    const defaults: Record<string, unknown> =
      entry.type === "orchestr:if"
        ? { left: "", op: "eq", right: "" }
        : entry.type === "orchestr:switch"
          ? // The engine requires a non-empty `cases` array.
            { cases: [{ left: "", op: "eq", right: "" }] }
          : entry.type === "orchestr:wait_for_event"
            ? { topic: "", timeout_ms: 3_600_000 }
            : entry.type === "orchestr:loop"
              ? { items: "", item_var: "item" }
              : entry.type === "orchestr:code"
                ? // A runnable starter, so the node isn't dropped with a blank required field; no language is the default one.
                  { code: "// steps holds what earlier steps gave, trigger what started the run\nreturn steps;" }
                : // Seed schema-declared defaults, so a new action isn't dropped with an empty required field.
                  defaultParamsFromSchema(entry.parameters);
    const node = {
      id,
      name: nameForNewStep(entry.name),
      node_type: entry.type,
      type_version: 1,
      parameters: defaults,
      position: { x: maxX + 300, y: leaf?.position?.y ?? 300 },
      metadata: {},
    };
    const patch = (d: Record<string, unknown>): Record<string, unknown> => {
      const withNode = irGraph.addIrNode(d, node);
      return leaf ? irGraph.addIrEdge(withNode, leaf.id, id) : withNode;
    };
    const nextJson = patch(doc);
    set({
      workflowJson: nextJson,
      workflowIr: patch(s.workflowIr!),
      dirty: dirtyAgainst(nextJson, s.lastGeneratedJson),
      nodeCount: irGraph.getIrNodes(nextJson).length,
      connectionsCount: irGraph.countIrEdges(nextJson),
    });
  },

  addReplyStep: () => {
    const s = get();
    if (!canEditIrGraph(s)) return null;
    const { node, after } = replyStepFor(s.workflowJson!);
    const patch = (doc: Record<string, unknown>): Record<string, unknown> =>
      after.reduce((d, { id, port }) => irGraph.addIrEdge(d, id, node.id, port), irGraph.addIrNode(doc, node));
    const nextJson = patch(s.workflowJson!);
    set({
      workflowJson: nextJson,
      workflowIr: patch(s.workflowIr!),
      dirty: dirtyAgainst(nextJson, s.lastGeneratedJson),
      nodeCount: irGraph.getIrNodes(nextJson).length,
      connectionsCount: irGraph.countIrEdges(nextJson),
    });
    return node.id;
  },

  updateIrNode: (nodeId, patch, opts) => {
    const s = get();
    if (!canEditIrGraph(s)) return;
    const next = irGraph.updateIrNode(s.workflowJson!, nodeId, patch);
    if (next === s.workflowJson) return;
    set({
      workflowJson: next,
      workflowIr: irGraph.updateIrNode(s.workflowIr!, nodeId, patch),
      // markDirty:false = a programmatic default, which must not arm Save or autosave a draft.
      ...(opts?.markDirty === false ? {} : { dirty: dirtyAgainst(next, s.lastGeneratedJson) }),
    });
  },

  addSwitchCase: (nodeId) => {
    const s = get();
    if (!canEditIrGraph(s)) return;
    const node = irGraph.getIrNodes(s.workflowJson!).find((n) => n.id === nodeId);
    if (!node || node.node_type !== "orchestr:switch") return;
    const cases = Array.isArray(node.parameters?.cases)
      ? (node.parameters!.cases as unknown[])
      : [];
    // The new case takes the old default's port; the default slides up one so its wire still routes "no match".
    const oldDefaultPort = cases.length;
    const nextParams = { ...(node.parameters ?? {}), cases: [...cases, { left: "", op: "eq", right: "" }] };
    const apply = (doc: Record<string, unknown>): Record<string, unknown> => {
      const shifted = irGraph.remapOutgoingMainPorts(doc, nodeId, (p) =>
        p >= oldDefaultPort ? p + 1 : p,
      );
      return irGraph.updateIrNode(shifted, nodeId, { parameters: nextParams });
    };
    const nextJson = apply(s.workflowJson!);
    set({
      workflowJson: nextJson,
      workflowIr: apply(s.workflowIr!),
      dirty: dirtyAgainst(nextJson, s.lastGeneratedJson),
      connectionsCount: irGraph.countIrEdges(nextJson),
    });
  },

  removeSwitchCase: (nodeId, index) => {
    const s = get();
    if (!canEditIrGraph(s)) return;
    const node = irGraph.getIrNodes(s.workflowJson!).find((n) => n.id === nodeId);
    if (!node || node.node_type !== "orchestr:switch") return;
    const cases = Array.isArray(node.parameters?.cases)
      ? (node.parameters!.cases as unknown[])
      : [];
    // The engine requires a non-empty `cases` array — never remove the last one.
    if (index < 0 || index >= cases.length || cases.length <= 1) return;
    const nextParams = { ...(node.parameters ?? {}), cases: cases.filter((_, i) => i !== index) };
    const apply = (doc: Record<string, unknown>): Record<string, unknown> => {
      // Drop the removed case's wire and slide higher ports down one, so surviving wires follow their case.
      const remapped = irGraph.remapOutgoingMainPorts(doc, nodeId, (p) =>
        p === index ? null : p > index ? p - 1 : p,
      );
      return irGraph.updateIrNode(remapped, nodeId, { parameters: nextParams });
    };
    const nextJson = apply(s.workflowJson!);
    set({
      workflowJson: nextJson,
      workflowIr: apply(s.workflowIr!),
      dirty: dirtyAgainst(nextJson, s.lastGeneratedJson),
      connectionsCount: irGraph.countIrEdges(nextJson),
    });
  },

  setLoopMode: (nodeId, mode) => {
    const s = get();
    if (!canEditIrGraph(s)) return;
    const node = irGraph.getIrNodes(s.workflowJson!).find((n) => n.id === nodeId);
    if (!node || node.node_type !== "orchestr:loop") return;
    const params = node.parameters ?? {};
    const current = params.mode === "while" ? "while" : "items";
    if (current === mode) return;
    const next: Record<string, unknown> = { ...params, mode };
    // The service rejects a `while` loop with no condition or a non-positive-integer cap — seed both.
    if (mode === "while") {
      if (next.condition === null || typeof next.condition !== "object") {
        next.condition = { left: "", op: "eq", right: "" };
      }
      if (typeof next.max_iterations !== "number") next.max_iterations = 100;
    }
    const apply = (doc: Record<string, unknown>): Record<string, unknown> =>
      irGraph.updateIrNode(doc, nodeId, { parameters: next });
    const nextJson = apply(s.workflowJson!);
    set({
      workflowJson: nextJson,
      workflowIr: apply(s.workflowIr!),
      dirty: dirtyAgainst(nextJson, s.lastGeneratedJson),
    });
  },

  setWorkflowDocName: (name) => {
    const s = get();
    if (!s.workflowJson) return;
    set({
      workflowJson: { ...s.workflowJson, name },
      ...(irGraph.isIrDocument(s.workflowIr)
        ? { workflowIr: { ...s.workflowIr!, name } }
        : {}),
    });
  },

  updateNodePositions: (positions) => {
    const s = get();
    if (!canEditIrGraph(s)) return;
    // Both mirrors are patched so Save persists the move.
    const patch = (doc: Record<string, unknown>): Record<string, unknown> => ({
      ...doc,
      nodes: (doc.nodes as Array<Record<string, unknown>>).map((n) =>
        Object.hasOwn(positions, n.id as string) ? { ...n, position: positions[n.id as string] } : n,
      ),
    });
    // Layout is presentation, never a version: on a saved workflow a move doesn't dirty the editor.
    const saved = s.editorMode === "deployed" && s.workflowId !== null;
    set({
      workflowIr: patch(s.workflowIr as Record<string, unknown>),
      workflowJson: patch(s.workflowJson as Record<string, unknown>),
      ...(saved ? {} : { dirty: true }),
    });
    keepPlaces(positions);
  },

  deleteWorkflowNode: (name: string) => {
    const s = get();
    if (!canEditIrGraph(s)) return;
    // `name` is the IR node id; both mirrors are patched (canvas renders workflowIr, Save commits workflowJson).
    const next = irGraph.deleteIrNode(s.workflowJson!, name);
    set({
      workflowJson: next,
      workflowIr: irGraph.deleteIrNode(s.workflowIr!, name),
      dirty: dirtyAgainst(next, s.lastGeneratedJson),
      nodeCount: irGraph.getIrNodes(next).length,
      connectionsCount: irGraph.countIrEdges(next),
    });
  },

  pasteNodes: (nodes, edges) => {
    const s = get();
    if (!canEditIrGraph(s) || nodes.length === 0) return [];
    const PASTE_OFFSET = 40;
    const copied = nodes as unknown as irGraph.IrNode[];
    const onCanvas = irGraph.getIrNodes(s.workflowJson!);
    // `taken` accumulates, so a pasted batch never collides with itself either.
    const taken = new Set([...onCanvas.map((n) => n.id), ...namesLeftBehind(copied)]);
    const idMap = new Map<string, string>();
    const cloned = nodes.map((n) => {
      const oldId = String(n.id ?? "");
      const id = freeStepId(String(n.name ?? "step"), taken, [...onCanvas, ...copied]);
      taken.add(id);
      if (oldId) idMap.set(oldId, id);
      const pos = (n.position as { x?: number; y?: number }) ?? {};
      return {
        ...n,
        ...(typeof n.name === "string" ? { name: nameForNewStep(n.name) } : {}),
        id,
        position: { x: (pos.x ?? 0) + PASTE_OFFSET, y: (pos.y ?? 0) + PASTE_OFFSET },
      };
    });
    const { nodes: pasted, unsure, shared } = referToCopies(cloned, idMap, s.workflowJson!);
    // An edge survives only when BOTH endpoints were copied, so a clone starts detached.
    const clonedEdges = edges
      .filter(
        (e) =>
          idMap.has(String(e.source_node_id)) &&
          idMap.has(String(e.target_node_id)),
      )
      .map((e) => {
        const src = idMap.get(String(e.source_node_id))!;
        const tgt = idMap.get(String(e.target_node_id))!;
        return {
          ...e,
          id: irGraph.irEdgeId(src, tgt, Number(e.source_port ?? 0), e.port_type as string | undefined),
          source_node_id: src,
          target_node_id: tgt,
        };
      });
    // New node/edge objects are brand new, so both mirrors can share them.
    const append = (doc: Record<string, unknown>): Record<string, unknown> => ({
      ...doc,
      nodes: [...irGraph.getIrNodes(doc), ...pasted],
      edges: [...irGraph.getIrEdges(doc), ...clonedEdges],
    });
    const nextJson = append(s.workflowJson!);
    set({
      workflowJson: nextJson,
      workflowIr: append(s.workflowIr!),
      dirty: dirtyAgainst(nextJson, s.lastGeneratedJson),
      nodeCount: irGraph.getIrNodes(nextJson).length,
      connectionsCount: irGraph.countIrEdges(nextJson),
    });
    const quoted = (names: string[]) => names.map((name) => `"${name}"`).join(", ");
    if (unsure.length > 0) {
      toast.warning(
        `Check the code of the pasted ${quoted(unsure)}`,
        'It may still read a step you copied, not the copy. Only steps written as steps.step_id or steps["step_id"] are changed for you.',
      );
    }
    if (shared.names.length > 0) {
      toast.warning(
        `Check ${quoted(shared.names)} in the pasted ${quoted(shared.readers)}`,
        "A loop or the trigger uses that name too, so it was left as it is. It may still read the step you copied, not the copy.",
      );
    }
    return cloned.map((n) => n.id as string);
  },

  addWorkflowConnection: (source: string, target: string, port = 0, portType: "main" | "error" | "tool" = "main") => {
    const s = get();
    if (source === target || !canEditIrGraph(s)) return;
    const next = irGraph.addIrEdge(s.workflowJson!, source, target, port, portType);
    if (next === s.workflowJson) return; // already wired
    set({
      workflowJson: next,
      workflowIr: irGraph.addIrEdge(s.workflowIr!, source, target, port, portType),
      dirty: dirtyAgainst(next, s.lastGeneratedJson),
      connectionsCount: irGraph.countIrEdges(next),
    });
  },

  removeWorkflowConnection: (source: string, target: string, port?: number, portType?: "main" | "error" | "tool") => {
    const s = get();
    if (!canEditIrGraph(s)) return;
    const next = irGraph.removeIrEdge(s.workflowJson!, source, target, port, portType);
    if (next === s.workflowJson) return;
    set({
      workflowJson: next,
      workflowIr: irGraph.removeIrEdge(s.workflowIr!, source, target, port, portType),
      dirty: dirtyAgainst(next, s.lastGeneratedJson),
      connectionsCount: irGraph.countIrEdges(next),
    });
  },

  beginDeployedEdit: () => {
    const wf = get().workflowJson;
    if (!wf) return;
    set({
      step: "preview",
      editorMode: "deployed",
      lastGeneratedJson: wf,
      dirty: false,
      stripReady: true,
    });
  },

  saveDeployedEdits: async (message?: string) => {
    const { workflowId, workflowJson, editBranch, lastGeneratedJson, baseVersionId, editFromVersion } = get();
    if (!workflowId || !workflowJson) {
      return { kind: "failed", message: "This workflow isn't saved on Sarati yet." };
    }
    const untouched = !dirtyAgainst(workflowJson, lastGeneratedJson);
    // A no-op save is the caller's to report; it never toasts. An older version saved as it is may differ from the head: the service tells.
    if (untouched && editFromVersion === null) {
      set({ dirty: false });
      return { kind: "unchanged", matches: null, branch: editBranch };
    }
    const onMain = editBranch === "main";
    const said = saidOfSaving(workflowId, editBranch);
    const session = editSession;
    const left = () => session !== editSession;
    const own = draftOnScreen();
    const sentAt = new Date().toISOString();
    // What its own canvas last showed: a step moved while the save runs is not in the document sent.
    let shown = workflowJson;
    const unfollow = useWorkflow.subscribe((s) => {
      if (!left() && s.workflowJson) shown = s.workflowJson;
    });
    set({ isLoading: true, error: null });

    const bringingBack = untouched ? editFromVersion : null;
    // A head that advanced past this 409s rather than forking or clobbering.
    const onto = { branch: editBranch, base_version_id: baseVersionId ?? undefined };
    let version: api.WorkflowVersionSummary;
    try {
      // The user's words win, then continue-from provenance; otherwise no message at all.
      version = bringingBack
        ? await api.rollbackVersion(workflowId, bringingBack, { ...onto, commit_message: message?.trim() || `Back to v${bringingBack}` })
        : await api.commitVersion(workflowId, {
            ...onto,
            workflow_json: workflowJson,
            commit_message: message?.trim() || (editFromVersion ? `Continued from v${editFromVersion}` : undefined),
          });
    } catch (e) {
      const moved = api.asBranchMoved(e);
      const reason = reasonOf(e, "The save didn't go through.");
      if (left()) {
        return sayLeftUnsaved(workflowJson.name, moved ? "Someone saved a newer version while you were editing." : reason, own, e, said);
      }
      set({ isLoading: false });
      // Branch moved: hand off to BranchMovedDialog. `dirty` stays set so the edits survive for the rebase.
      if (moved) {
        set({
          branchMoved: {
            currentHeadVersionId: moved.current_head_version_id,
            currentHeadVersionNumber: moved.current_head_version_number,
            baseVersionId: moved.base_version_id,
            // An edit made while it ran is one to rebase.
            ...(bringingBack && !get().dirty
              ? { bringingBack: { version: bringingBack, headBy: moved.current_head_author ?? null, headMessage: moved.current_head_message ?? null } }
              : {}),
          },
        });
        return { kind: "moved" };
      }
      said.keep(sayNotSaved(bringingBack ? `Couldn't save v${bringingBack} as the newest` : "Couldn't save your edits", reason, own, e));
      return { kind: "failed", message: reason };
    } finally {
      unfollow();
    }

    // One that found nothing new kept the head's own layout, an older version came back with its own; any other stored the one it was sent.
    const moved = irGraph.movedSince(version.no_changes || bringingBack ? version.workflow_json : workflowJson, shown);
    if (Object.keys(moved).length > 0) queueLayoutPatch(workflowId, editBranch, moved);

    if (left()) {
      own?.drop(workflowJson);
      own?.rebase({ versionId: version.id, ir: workflowJson }, sentAt);
    } else {
      // The sent document is the new baseline; an edit made while the save was in flight stays unsaved.
      set({
        baseVersionId: version.id,
        lastGeneratedJson: workflowJson,
        dirty: dirtyAgainst(get().workflowJson ?? workflowJson, workflowJson),
        // The canvas is the branch head from here on, so its moves are stored.
        editFromVersion: null,
        isLoading: false,
      });
    }

    if (version.no_changes) {
      if (left()) return { kind: "left" };
      return { kind: "unchanged", matches: version.version_number, branch: editBranch };
    }

    said.takeDown();
    sayFlagged(workflowJson, version, said, { left: left(), stays: irContentKey(get().workflowJson) === irContentKey(workflowJson) });
    if (!left()) set({ step: "execute", stripReady: false });
    const saved = left() ? `v${version.version_number} of "${String(workflowJson.name)}" saved` : `v${version.version_number} saved`;
    if (!onMain) {
      toast.success(
        `${saved} on "${editBranch}"`,
        "It stays on this branch until you merge it into main",
      );
    } else {
      toast.success(
        `${saved} on Sarati`,
        "It goes live once it is published on the Overview page",
      );
    }
    if (left()) return { kind: "left" };
    return { kind: "committed", versionNumber: version.version_number, branch: editBranch };
  },

  // Who stays on an older version has read what was saved meanwhile, so saving it again goes on top of that.
  dismissBranchMoved: () =>
    set(({ branchMoved, baseVersionId }) => ({
      branchMoved: null,
      baseVersionId: branchMoved?.bringingBack ? branchMoved.currentHeadVersionId : baseVersionId,
    })),

  rebaseOntoHead: async (message?: string) => {
    const { workflowId, editBranch, branchMoved, workflowJson, lastGeneratedJson } =
      get();
    if (!workflowId || !branchMoved || !workflowJson) {
      return { kind: "failed", message: "There is nothing to rebase." };
    }
    const said = saidOfSaving(workflowId, editBranch);
    const session = editSession;
    const left = () => session !== editSession;
    const own = draftOnScreen();
    set({ isLoading: true, error: null });

    let head: api.WorkflowVersionSummary | undefined;
    let landed: Awaited<ReturnType<typeof mergeOntoCanvas>>;
    try {
      // Re-read the TRUE head: another commit may have landed since the 409, and merging onto anything
      // older 409s straight back.
      const resp = await api.listVersions(workflowId, editBranch);
      head = newestVersion(resp.versions ?? []);
      const theirs = head?.workflow_json;
      if (!head || !theirs || !Array.isArray((theirs as { nodes?: unknown[] }).nodes)) {
        throw new Error("The latest version has no editable graph to merge onto.");
      }
      // Three-way merge: base = the version we loaded from, ours = local edits, theirs = the moved-on
      // head. A same-field collision keeps OUR value (user-wins provisional). It lands on the fresh head:
      // that is the new baseline and the base id advances, so the re-commit's guard passes.
      landed = await mergeOntoCanvas(lastGeneratedJson ?? theirs, theirs, left, { versionId: head.id, ir: theirs });
    } catch (e) {
      const reason = reasonOf(e, "The rebase didn't go through.");
      if (left()) return sayLeftUnsaved(workflowJson.name, reason, own, e, said);
      set({ isLoading: false });
      said.keep(sayNotSaved("Couldn't rebase onto the latest version", reason, own, e));
      return { kind: "failed", message: reason }; // leave the dialog open so the user can retry or discard
    }
    if (!landed) return sayLeftUnsaved(workflowJson.name, "You left before your edits were on top of the latest version.", own, undefined, said);
    said.takeDown();
    const { merged, conflicts } = landed;

    // The merge is the undo floor: a document from before it lacks what it brought in, and would save over that.
    set({ branchMoved: null, isLoading: false, history: emptyHistory() });
    primeHistoryBaseline(merged);
    if (conflicts.length > 0) {
      toast.warning(
        "Merged onto the latest version",
        `Kept your value where it clashed (${conflicts.length} field${conflicts.length > 1 ? "s" : ""}). Review before you rely on it.`,
      );
    }
    // Re-commit against the fresh base; a no-op just clears dirty, a real diff mints the next version.
    const outcome = await get().saveDeployedEdits(message);
    // The baseline is now the head, so a canvas equal to it is that version.
    return outcome.kind === "unchanged" && outcome.matches === null
      ? { ...outcome, matches: head.version_number }
      : outcome;
  },

  discardAndLoadHead: async () => {
    const { workflowId, editBranch, branchMoved } = get();
    if (!workflowId || !branchMoved) return;
    // loadForEdit clears branchMoved only on success, so a failed reload leaves the dialog up to retry.
    const opening = await get().loadForEdit(workflowId, editBranch);
    if (opening.kind === "failed" && opening !== SUPERSEDED) toast.error("Couldn't open the latest version", opening.reason);
  },

  loadForEdit: async (
    workflowId: string,
    branch = "main",
    fromVersion?: number,
  ) => {
    editSession += 1;
    const session = editSession;
    set({ isLoading: true, error: null });
    try {
      const [detail, versionsResp] = await Promise.all([
        api.getWorkflow(workflowId),
        api.listVersions(workflowId, branch),
      ]);
      if (session !== editSession) return SUPERSEDED;

      const versions = versionsResp.versions ?? [];
      if (versions.length === 0) {
        set({ isLoading: false });
        return cantOpen(`It has no saved version on "${branch}" yet.`);
      }
      // Base edits on the branch HEAD; an explicit fromVersion bases the CONTENT on that old version
      // instead, but Save still appends a new head so history is never rewritten.
      const newest = newestVersion(versions);
      const head = fromVersion
        ? versions.find((v) => v.version_number === fromVersion && !v.is_fork_point)
        : newest;
      if (!head) {
        set({ isLoading: false });
        return cantOpen(`v${fromVersion} doesn't exist on "${branch}".`);
      }
      const wfJson = head.workflow_json ?? null;
      if (!wfJson || !Array.isArray((wfJson as { nodes?: unknown[] }).nodes)) {
        set({ isLoading: false });
        return cantOpen("This version holds no steps the editor can show.");
      }

      set({
        workflowId,
        workflowName: detail.name,
        workflowJson: wfJson,
        // The canvas renders through workflowIr — mirror the head doc there so its wires draw.
        workflowIr: wfJson,
        lastGeneratedJson: wfJson,
        discoveredNodes: [],
        editorMode: "deployed",
        editBranch: branch,
        editFromVersion: fromVersion ?? null,
        editLiveVersion: detail.live_version ?? null,
        editSwitchedOff: Boolean(detail.off_since),
        editIsExample: detail.source === "example",
        templateSlug: detail.template_slug ?? null,
        ranForReal: ranHere.has(workflowId),
        editOrgId: detail.org_id ?? null,
        // Always the branch head, even on continue-from-vN: the head is what a commit races against.
        baseVersionId: newest?.id ?? null,
        branchMoved: null,
        dirty: false,
        step: "preview",
        stripReady: true,
        nodeCount: workflowNodeCount(wfJson),
        connectionsCount: workflowConnectionCount(wfJson),
        isLoading: false,
        error: null,
        warning: null,
        history: emptyHistory(),
      });
      // The loaded head is the undo floor — undoing all edits returns here.
      primeHistoryBaseline(wfJson);
      return { kind: "open", versions };
    } catch (e) {
      if (session !== editSession) return SUPERSEDED;
      set({ isLoading: false });
      const gone = api.isWorkflowGone(e, workflowId);
      const reason = gone ? "It may have been deleted, or you don't have access." : reasonOf(e, "Something went wrong.");
      return { kind: "failed", gone, reason, retry: !gone };
    }
  },

  resumeDraftIr: (ir: Record<string, unknown>, base?: DraftBase) => {
    if (base) {
      set(({ lastGeneratedJson, editFromVersion }) => ({
        baseVersionId: base.versionId,
        lastGeneratedJson: base.ir,
        // On another document, such as the head after a rebase, it is no longer that older version.
        editFromVersion: dirtyAgainst(base.ir, lastGeneratedJson) ? null : editFromVersion,
      }));
    }
    set({
      workflowJson: ir,
      workflowIr: irGraph.isIrDocument(ir) ? ir : null,
      dirty: dirtyAgainst(ir, get().lastGeneratedJson),
      nodeCount: workflowNodeCount(ir),
      connectionsCount: workflowConnectionCount(ir),
    });
  },

  // ─── View Actions ───

  goToDashboard: () => {
    const state = get();
    state.reset();
    set({ view: "dashboard" });
    state.fetchWorkflows();
  },

  // ─── Dashboard Actions ───

  openDashboard: () => {
    set({ dashboardFailed: false, dashboardMoreFailed: false });
    return get().fetchWorkflows();
  },

  fetchWorkflows: async () => {
    const load = ++latestListLoad;
    const orgId = api.getActiveOrgId();
    // Joining a workspace enters it without a reload, so the list still held can be another one's.
    if (get().dashboardOrgId !== orgId) set({ ...NO_LIST, dashboardOrgId: orgId });
    try {
      const result = await api.listWorkflows({ limit: 50, offset: 0 });
      if (load < shownListLoad || orgId !== api.getActiveOrgId()) return;
      shownListLoad = load;
      set({
        workflows: result.workflows,
        dashboardTotal: result.total,
        dashboardHasMore: result.has_more,
        dashboardOffset: result.offset + result.workflows.length,
        dashboardLoaded: true,
        dashboardFailed: false,
        dashboardMoreFailed: false,
      });
    } catch {
      if (load === latestListLoad && orgId === api.getActiveOrgId()) set({ dashboardFailed: true });
    }
  },

  loadMoreWorkflows: async () => {
    const { dashboardLoadingMore, dashboardHasMore, dashboardOffset, dashboardOrgId } = get();
    if (dashboardLoadingMore || !dashboardHasMore) return;
    set({ dashboardLoadingMore: true });
    try {
      const result = await api.listWorkflows({
        limit: 50,
        offset: dashboardOffset,
      });
      if (get().dashboardOrgId !== dashboardOrgId) return;
      // A refresh since then put the list back to its first page, which this one no longer follows.
      if (get().dashboardOffset !== dashboardOffset) {
        set({ dashboardLoadingMore: false });
        return;
      }
      set((s) => ({
        workflows: [...s.workflows, ...result.workflows],
        dashboardTotal: result.total,
        dashboardHasMore: result.has_more,
        dashboardOffset: result.offset + result.workflows.length,
        dashboardLoadingMore: false,
        dashboardMoreFailed: false,
      }));
    } catch {
      if (get().dashboardOrgId === dashboardOrgId) set({ dashboardLoadingMore: false, dashboardMoreFailed: true });
    }
  },

  forgetWorkflow: (id: string) => {
    dropDraftsOf(localSessionUserId(), id);
    set((s) => {
      const workflows = s.workflows.filter((w) => w.id !== id);
      return { workflows, dashboardTotal: s.dashboardTotal - (s.workflows.length - workflows.length) };
    });
  },

  selectWorkflow: (id: string | null) => {
    set({ selectedWorkflowId: id, selectedConfig: null });
  },

  fetchWorkflowConfig: async (id: string) => {
    try {
      const config = await api.getWorkflowConfig(id);
      set({ selectedConfig: config });
      return config;
    } catch {
      return null;
    }
  },

  clearHighlight: () => set({ highlightedWorkflowId: null }),
}));

// Persist the draft slice on every store change (debounced — workflowJson can be large).
let draftSaveTimer: ReturnType<typeof setTimeout> | undefined;
useWorkflow.subscribe((state) => {
  clearTimeout(draftSaveTimer);
  draftSaveTimer = setTimeout(() => saveDraft(state), 400);
});

// One undo step is one settled change of the canvas: a burst of edits, or a burst of moves, never both.
useWorkflow.subscribe((state, before) => {
  if (state.workflowJson === before.workflowJson || !irGraph.isIrDocument(state.workflowJson)) return;
  const isEdit = irContentKey(state.workflowJson) !== irContentKey(before.workflowJson);
  if (historyTimer && isEdit !== settlingIsEdit) commitHistory(before.workflowJson);
  settlingIsEdit = isEdit;
  clearTimeout(historyTimer);
  historyTimer = setTimeout(commitHistory, HISTORY_COMMIT_MS);
});

// Prime from a refresh-resumed draft so the first edit after a reload is undoable; history itself is
// session-ephemeral and never serialised.
primeHistoryBaseline(useWorkflow.getState().workflowJson);
