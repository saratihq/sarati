import { create } from "zustand";
import * as agent from "@/api/agent";
import * as api from "@/api/client";
import type { ComposerMergeConflict } from "@/api/client";
import { isAppTriggerNode } from "@/lib/constants";
import { activeConnections, matchingConnections } from "@/lib/connections";
import { irCanvasKey } from "@/lib/irCompare";
import { collectMissingRequired, hasStepBeyondTrigger } from "@/lib/workflow-validation";
import { draftSavedAs } from "@/lib/drafts";
import { localSessionUserId } from "@/lib/localSession";
import { own } from "@/lib/own";
import { onSessionsChanged } from "@/lib/sessionsChanged";
import { actsAsOwner, useOrgs } from "@/store/useOrgs";
import { mergeOntoCanvas, useWorkflow, type SaveOutcome } from "@/store/useWorkflow";
import { isUntitled } from "@/lib/workflowNames";

/**
 * Composer conversation state — ONE store, because ComposerBar and the canvas node badges render the
 * same records. The session id lives in sessionStorage as the same-tab fast path; attach also sends the
 * workflow id (or the scratch flag) so the server can resolve the durable thread by identity.
 */

export interface QuestionState {
  questionId: string;
  question: string;
  options: string[];
  nodeId?: string;
  answer?: string;
  timedOut?: boolean;
  submitting?: boolean;
}

export interface StepResult {
  status: "passed" | "failed";
  summary?: string;
}

/** A step waiting on an app connection (A4) — rendered as Connect chips on both surfaces. */
export interface ConnectionNeed {
  provider: string;
  providerLabel: string;
}

export type ThreadEntry =
  | { id: number; kind: "user"; text: string }
  | { id: number; kind: "text"; text: string }
  | { id: number; kind: "brief"; brief: agent.BriefData }
  | { id: number; kind: "question"; questionId: string }
  | { id: number; kind: "run"; status: "passed" | "failed"; text: string };

export type OfferChoice = "live" | "tweak";

interface ComposerStore {
  sessionId?: string;
  streaming: boolean;
  failure: string | null;
  thread: ThreadEntry[];
  /** questionId → live question state (thread chip + canvas chip read the same record). */
  questions: Record<string, QuestionState>;
  /** nodeId → assumption badge texts (draft-scoped, amber on the canvas). */
  assumptions: Record<string, string[]>;
  /** nodeId → latest test/run outcome (draft-scoped bead on the canvas). */
  stepResults: Record<string, StepResult>;
  /** nodeId → the app connection that step is waiting on (Connect chips). */
  connectionNeeds: Record<string, ConnectionNeed>;
  /** A canvas badge tap lands here; ComposerBar consumes it into the input. */
  prefill: string | null;
  /** The name the composer gave the plan — the pre-save workflow's name until a person renames it. */
  suggestedName: string | null;
  /** The agent offered to save (A3) — render the accept chips. */
  offerPending: boolean;
  /** An accept-offer save (existing) or create (new) is in flight. */
  accepting: boolean;

  send: (message: string, workflowId?: string) => Promise<void>;
  /** An accept-chip tap: drive the EXISTING save/publish flows, tell the session the outcome. */
  acceptOffer: (choice: OfferChoice, workflowId?: string) => Promise<void>;
  /** Reattach to a stored session after a refresh — replays the thread, rejoins a live turn. */
  attach: (workflowId?: string, draftId?: string) => Promise<void>;
  /** Clear this conversation: durable thread + live session + local state. */
  clearThread: (workflowId?: string) => Promise<void>;
  answer: (questionId: string, answer: string) => Promise<void>;
  /** A Connect chip finished its sign-in: clear the asks and tell the agent to re-test. */
  notifyConnected: (provider: string, providerLabel: string) => Promise<void>;
  requestPrefill: (text: string) => void;
  consumePrefill: () => string | null;
  reset: () => void;
}

let nextEntryId = 1;
let controller: AbortController | null = null;
/** The workflow the conversation is scoped to — lets canvas surfaces send without a prop chain. */
let activeWorkflowId: string | undefined;
/** The chat of the unsaved workflow on screen, by its draft; undefined for one from an earlier release, and once there is a workflow. */
let activeDraftId: string | undefined;
/** Re-key the live session onto a just-created workflow id, so the conversation follows it to the editor. */
export function adoptSessionForWorkflow(workflowId: string): void {
  const sid = useComposer.getState().sessionId;
  if (sid) rememberSession(workflowId, sid);
  activeWorkflowId = workflowId;
}

/** The canvas at turn start — the three-way merge base for co-editing. */
let turnBaseIr: Record<string, unknown> | null = null;
/** Same-field collisions found while merging; relayed to the agent at turn end. */
let pendingConflicts: ComposerMergeConflict[] = [];
let stopHandingToken: (() => void) | null = null;

const UNREACHABLE = "Can't reach the composer. Check your connection, then try again.";
const CONNECTION_LOST =
  "The connection to the composer broke. Reload the page soon to see how far it got: it stops after 90 seconds without an open page.";
const STOPPED_EARLY = "The composer stopped before it was done. Send a message to carry on.";

/** A turn's events as this page reads them, over the stream it opened and the one that picks it up. */
interface TurnReading {
  mine: AbortController;
  workflowId?: string;
  /** The message this page sent, already in its thread; absent when it joined a turn. */
  sent?: string;
  /** Still in the history a reattach begins with. */
  replaying: boolean;
  /** The last event read, where a broken stream is picked up; undefined until the server answered. */
  lastSeq?: number;
  /** An answer was asked for whose end this page hasn't read. */
  open: boolean;
  /** The server is still at that answer, as far as it said. */
  running: boolean;
}

/** How a stream came to its end; an Error is the server's refusal. */
type StreamEnd = "ended" | "dead" | "stopped" | "broken" | Error;

/** A moment for the network to settle; longer while the browser is offline, but within the 90 seconds the server keeps the turn. */
async function networkSettled(signal: AbortSignal): Promise<void> {
  const wait = (ms: number, sooner?: string) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      const now = () => {
        clearTimeout(timer);
        resolve();
      };
      signal.addEventListener("abort", now, { once: true });
      if (sooner) window.addEventListener(sooner, now, { once: true, signal });
    });
  await wait(1_000);
  if (!signal.aborted && !navigator.onLine) await wait(75_000, "online");
}

function startTokenRefresh(sessionId: string): void {
  stopTokenRefresh();
  const hand = () => void agent.refreshSessionToken(sessionId);
  // An access token lives 10 minutes, so an unattended build would otherwise outlive the one it began with.
  const timer = setInterval(hand, 45_000);
  const unhear = onSessionsChanged(hand);
  stopHandingToken = () => {
    clearInterval(timer);
    unhear();
  };
}

function stopTokenRefresh(): void {
  stopHandingToken?.();
  stopHandingToken = null;
}

/** Stamp the composer's name on a workflow that has never been named by hand. */
function nameUnsavedWorkflow(suggested: string | null): void {
  const doc = useWorkflow.getState().workflowJson;
  const current = typeof doc?.name === "string" ? doc.name : "";
  if (!suggested || !isUntitled(current)) return;
  useWorkflow.getState().setWorkflowDocName(suggested);
}

interface CanvasNode {
  id: string;
  node_type?: string;
  parameters?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}

function canvasNodes(): CanvasNode[] {
  return (useWorkflow.getState().workflowJson as { nodes?: CanvasNode[] } | null)?.nodes ?? [];
}

// Names the account just connected on each app trigger waiting on `provider` that names none; never on a step, whose account is decided when it runs.
async function bindWaitingTriggers(waiting: Array<[string, ConnectionNeed]>, provider: string): Promise<void> {
  const triggers = new Set(canvasNodes().flatMap((n) => (isAppTriggerNode(n.node_type, n.metadata) ? [n.id] : [])));
  const nodeIds = waiting.flatMap(([nodeId, need]) => (need.provider === provider && triggers.has(nodeId) ? [nodeId] : []));
  // A protected branch's canvas can't be saved, so nothing is written to it.
  if (nodeIds.length === 0 || useWorkflow.getState().editBranchProtected) return;
  try {
    const { connections } = await api.listConnections();
    const match = matchingConnections(activeConnections(connections), provider).sort((a, b) =>
      (b.created_at ?? "").localeCompare(a.created_at ?? ""),
    )[0];
    if (!match) return;
    for (const nodeId of nodeIds) {
      const live = canvasNodes().find((n) => n.id === nodeId);
      const p = live?.parameters ?? {};
      if (!live || (typeof p.connectionId === "string" && p.connectionId !== "")) continue;
      // A default, not a person's edit: the next save carries it either way.
      useWorkflow.getState().updateIrNode(nodeId, { parameters: { ...p, connectionId: match.id } }, { markDirty: false });
    }
  } catch {
    // Binding is best-effort — the agent's doctrine covers the miss.
  }
}

function storageKey(workflowId?: string): string {
  return `composer.session.${workflowId ?? activeDraftId ?? "new"}`;
}

function storedSession(workflowId?: string): string | null {
  try {
    return sessionStorage.getItem(storageKey(workflowId));
  } catch {
    return null;
  }
}

function rememberSession(workflowId: string | undefined, sessionId: string): void {
  try {
    sessionStorage.setItem(storageKey(workflowId), sessionId);
  } catch {
    // Storage may be unavailable (private mode) — reattach just won't work.
  }
}

function forgetSession(workflowId?: string): void {
  try {
    sessionStorage.removeItem(storageKey(workflowId));
  } catch {
    // ignore
  }
}

/** The draft the server finds a chat by: the unsaved workflow's, or the one a workflow was saved from, whose chat it has until its own. */
const draftFor = (workflowId?: string): string | undefined =>
  workflowId ? draftSavedAs(localSessionUserId(), workflowId) : activeDraftId;

const clone = (doc: Record<string, unknown>): Record<string, unknown> =>
  JSON.parse(JSON.stringify(doc)) as Record<string, unknown>;

export const useComposer = create<ComposerStore>((set, get) => {
  // The one reducer both live streaming and attach-replay run through; a replayed event restores the conversation, never the canvas.
  const handleEvent = async (
    evt: agent.SequencedComposerEvent,
    workflowId?: string,
    replayed = false,
  ): Promise<void> => {
    if (evt.event === "session") {
      set({ sessionId: evt.data.session_id });
      rememberSession(workflowId, evt.data.session_id);
      // The server may hand back a NEW id after a restart-driven retry — keep the refresh on the live one.
      startTokenRefresh(evt.data.session_id);
    } else if (evt.event === "user_message") {
      // Replay only; supersedes a standing offer and an earlier failure exactly as send() does, so replay ends in the same state.
      set((s) => ({
        offerPending: false,
        failure: null,
        thread: [...s.thread, { id: nextEntryId++, kind: "user", text: evt.data.text }],
      }));
    } else if (evt.event === "assistant_text") {
      set((s) => {
        const last = s.thread[s.thread.length - 1];
        if (last?.kind === "text") {
          const updated = { ...last, text: last.text + evt.data.text };
          return { thread: [...s.thread.slice(0, -1), updated] };
        }
        const text = evt.data.text.replace(/^\n+/, "");
        if (!text) return {};
        return { thread: [...s.thread, { id: nextEntryId++, kind: "text", text }] };
      });
    } else if (evt.event === "brief") {
      // The plan card carries the name the workflow saves under until a person renames it.
      if (evt.data.name) set({ suggestedName: evt.data.name });
      // A re-emitted brief REPLACES the card (the plan evolved).
      set((s) => {
        let idx = -1;
        for (let i = s.thread.length - 1; i >= 0; i -= 1) {
          if (s.thread[i]!.kind === "brief") {
            idx = i;
            break;
          }
        }
        if (idx >= 0) {
          const updated = [...s.thread];
          updated[idx] = { ...(updated[idx] as { id: number; kind: "brief" }), brief: evt.data };
          return { thread: updated };
        }
        return { thread: [...s.thread, { id: nextEntryId++, kind: "brief", brief: evt.data }] };
      });
    } else if (evt.event === "question") {
      const q: QuestionState = {
        questionId: evt.data.question_id,
        question: evt.data.question,
        options: evt.data.options,
        nodeId: evt.data.node_id,
      };
      set((s) => ({
        questions: { ...s.questions, [q.questionId]: q },
        thread: [...s.thread, { id: nextEntryId++, kind: "question", questionId: q.questionId }],
      }));
    } else if (evt.event === "question_resolved") {
      set((s) => {
        const q = s.questions[evt.data.question_id];
        if (!q) return {};
        return {
          questions: {
            ...s.questions,
            [q.questionId]: {
              ...q,
              answer: evt.data.answer,
              timedOut: evt.data.timed_out,
              submitting: false,
            },
          },
        };
      });
    } else if (evt.event === "assumption") {
      set((s) => {
        const existing = own(s.assumptions, evt.data.node_id) ?? [];
        if (existing.includes(evt.data.text)) return {};
        return { assumptions: { ...s.assumptions, [evt.data.node_id]: [...existing, evt.data.text] } };
      });
    } else if (evt.event === "step_result") {
      set((s) => {
        const next: Partial<ComposerStore> = {
          stepResults: {
            ...s.stepResults,
            [evt.data.node_id]: { status: evt.data.status, summary: evt.data.summary },
          },
        };
        // A green re-test clears the step's standing Connect ask (mirrors the server snapshot fold).
        if (evt.data.status === "passed" && own(s.connectionNeeds, evt.data.node_id)) {
          const remaining = { ...s.connectionNeeds };
          delete remaining[evt.data.node_id];
          next.connectionNeeds = remaining;
        }
        return next;
      });
    } else if (evt.event === "connection_needed") {
      set((s) => ({
        connectionNeeds: {
          ...s.connectionNeeds,
          [evt.data.node_id]: { provider: evt.data.provider, providerLabel: evt.data.provider_label },
        },
      }));
    } else if (evt.event === "connection_resolved") {
      set((s) => {
        if (!own(s.connectionNeeds, evt.data.node_id)) return {};
        const remaining = { ...s.connectionNeeds };
        delete remaining[evt.data.node_id];
        return { connectionNeeds: remaining };
      });
    } else if (evt.event === "run_result") {
      const passed = evt.data.status === "passed";
      set((s) => ({
        thread: [
          ...s.thread,
          {
            id: nextEntryId++,
            kind: "run",
            status: evt.data.status,
            text: passed ? "Everything ran clean." : "A step hit a problem during the test run.",
          },
        ],
      }));
    } else if (evt.event === "op_applied") {
      // The canvas is the saved version plus the person's edits: a batch from history never lands on it.
      if (replayed) return;
      // The agent's doc lands THROUGH a three-way merge, so mid-turn user edits survive.
      const ours = useWorkflow.getState().workflowJson;
      const base = turnBaseIr;
      // "Untouched" comes from the oracle, never a byte-compare (constitution #4). Canvas key, not
      // content key — a pure node move IS user work and must take the merge path.
      if (!base || !ours || irCanvasKey(ours) === irCanvasKey(base)) {
        useWorkflow.getState().resumeDraftIr(evt.data.ir);
        // Advance the base to the agent's own doc each batch, so its add-then-fill never re-diffs as
        // phantom user edits and a later batch can't read as a revert.
        turnBaseIr = clone(evt.data.ir);
      } else {
        try {
          // Another base by then is another turn's, or none: this one's editor was left.
          const landed = await mergeOntoCanvas(base, evt.data.ir, () => turnBaseIr !== base);
          if (!landed) return;
          turnBaseIr = clone(evt.data.ir);
          for (const c of landed.conflicts) {
            if (!pendingConflicts.some((p) => p.node_id === c.node_id && p.field_path === c.field_path)) {
              pendingConflicts.push(c);
            }
          }
        } catch {
          // Reconciliation unavailable — leave the user's canvas alone rather than clobber it.
        }
      }
    } else if (evt.event === "offer") {
      set({ offerPending: true });
    } else if (evt.event === "snapshot") {
      // Reattach hydration: state beats history (long sessions).
      const snap = evt.data;
      const thread: ThreadEntry[] = [];
      const questions: Record<string, QuestionState> = {};
      if (snap.brief) {
        thread.push({ id: nextEntryId++, kind: "brief", brief: snap.brief });
        if (snap.brief.name) set({ suggestedName: snap.brief.name });
      }
      for (const q of snap.questions) {
        questions[q.question_id] = {
          questionId: q.question_id,
          question: q.question,
          options: q.options,
          nodeId: q.node_id,
          answer: q.answer,
          timedOut: q.timed_out,
        };
        thread.push({ id: nextEntryId++, kind: "question", questionId: q.question_id });
      }
      const assumptions: Record<string, string[]> = {};
      for (const a of snap.assumptions) {
        assumptions[a.node_id] = [...(own(assumptions, a.node_id) ?? []), a.text];
      }
      const stepResults: Record<string, StepResult> = {};
      for (const r of snap.step_results) {
        stepResults[r.node_id] = { status: r.status, summary: r.summary };
      }
      const connectionNeeds: Record<string, ConnectionNeed> = {};
      for (const c of snap.connection_needs ?? []) {
        connectionNeeds[c.node_id] = { provider: c.provider, providerLabel: c.provider_label };
      }
      set({ thread, questions, assumptions, stepResults, connectionNeeds, offerPending: snap.offer_pending });
    } else if (evt.event === "error") {
      set({ failure: evt.data.message });
    }
  };

  // Reads one stream into the store. Returns true iff the session is dead, having forgotten its id.
  const read = async (events: AsyncGenerator<agent.SequencedComposerEvent>, turn: TurnReading): Promise<boolean> => {
    for await (const evt of events) {
      // An abort doesn't take back the events that had already arrived.
      if (turn.mine.signal.aborted) return false;
      if (evt.event === "error" && /unknown or expired session/i.test(evt.data.message)) {
        forgetSession(turn.workflowId);
        set({ sessionId: undefined });
        return true;
      }
      if (evt.event === "replayed") {
        // A joined turn merges from the canvas it started on, so only the composer's own changes land on this one.
        if (turn.replaying) {
          const base = evt.data.turn_base ?? useWorkflow.getState().workflowJson;
          turnBaseIr = base ? clone(base) : null;
        }
        turn.replaying = false;
        turn.running = evt.data.turn_base !== undefined;
        continue;
      }
      if (evt.event === "session") {
        // A reattach's `session` frame carries the newest number, ahead of the history it is about to send.
        turn.lastSeq ??= turn.replaying ? 0 : evt.seq;
      } else {
        turn.lastSeq = evt.seq;
        turn.running = true;
      }
      if (evt.event === "user_message") turn.open = true;
      else if (evt.event === "snapshot") turn.open = evt.data.busy;
      // An error without a number is a refusal: no answer was begun.
      else if (evt.event === "done" || (evt.event === "error" && evt.seq === 0)) turn.open = false;
      if (evt.event === "user_message" && evt.data.text === turn.sent) continue;
      await handleEvent(evt, turn.workflowId, turn.replaying);
    }
    return false;
  };

  // Reads one stream through and says how it ended: the server closes every answer with `done`, so an end without it is a break too.
  const readThrough = async (
    events: AsyncGenerator<agent.SequencedComposerEvent>,
    turn: TurnReading,
  ): Promise<StreamEnd> => {
    try {
      if (await read(events, turn)) return "dead";
      if (!turn.open) return "ended";
      return turn.running ? "broken" : "stopped";
    } catch (e) {
      // fetch() and its body fail with a bare TypeError when the connection does.
      if (!(e instanceof TypeError)) return e instanceof Error ? e : new Error(UNREACHABLE);
      return turn.open || turn.replaying ? "broken" : "ended";
    }
  };

  // Follows a turn to its end, picking it up ONCE where the connection broke: the server keeps it going for a while.
  // Returns true iff the session was dead from the start; streaming/controller cleanup is the CALLER's job.
  const follow = async (events: AsyncGenerator<agent.SequencedComposerEvent>, turn: TurnReading): Promise<boolean> => {
    const { mine, workflowId } = turn;
    const fail = (failure: string) => {
      if (!mine.signal.aborted) set({ failure });
      return false;
    };
    const end = await readThrough(events, turn);
    if (mine.signal.aborted) return false;
    if (end instanceof Error) return fail(end.message);
    if (end === "stopped") return fail(STOPPED_EARLY);
    if (end !== "broken") return end === "dead";
    if (turn.lastSeq === undefined) return fail(UNREACHABLE);

    await networkSettled(mine.signal);
    if (mine.signal.aborted) return false;
    const where = { sessionId: get().sessionId, workflowId, scratch: !workflowId, draftId: draftFor(workflowId), lastEventSeq: turn.lastSeq };
    const again = await readThrough(agent.composerAttach(where, mine.signal), turn);
    if (again === "ended") return false;
    if (again === "stopped" || again === "dead") return fail(STOPPED_EARLY);
    return fail(turn.open ? CONNECTION_LOST : UNREACHABLE);
  };

  return {
    sessionId: undefined,
    streaming: false,
    failure: null,
    thread: [],
    questions: {},
    assumptions: {},
    stepResults: {},
    connectionNeeds: {},
    prefill: null,
    suggestedName: null,
    offerPending: false,
    accepting: false,

    send: async (message: string, workflowId?: string) => {
      const trimmed = message.trim();
      if (!trimmed || get().streaming) return;
      activeWorkflowId = workflowId ?? activeWorkflowId;
      controller?.abort();
      const mine = new AbortController();
      controller = mine;
      const canvas = useWorkflow.getState().workflowJson;
      // The merge base: what BOTH sides start from this turn.
      turnBaseIr = canvas ? clone(canvas) : null;
      set((s) => ({
        streaming: true,
        failure: null,
        offerPending: false, // a new message supersedes a standing offer
        thread: [...s.thread, { id: nextEntryId++, kind: "user", text: trimmed }],
      }));
      const sid = get().sessionId;
      if (sid) startTokenRefresh(sid);
      try {
        const stream = () =>
          follow(
            agent.composerStream(
              {
                message: trimmed,
                sessionId: get().sessionId,
                workflowId,
                draftId: draftFor(workflowId),
                ir: canvas,
                branch: useWorkflow.getState().editBranch,
              },
              mine.signal,
            ),
            { mine, workflowId, sent: trimmed, replaying: false, open: true, running: true },
          );
        // An agent-service restart drops the in-memory session — retry ONCE on a fresh one.
        const dead = await stream();
        if (dead && !mine.signal.aborted) await stream();
      } finally {
        stopTokenRefresh();
        // Only the ACTIVE stream may clear the flag; a superseded one finishes late and must die silently.
        if (controller === mine) {
          controller = null;
          set({ streaming: false });
        }
      }
      await relayConflicts(workflowId);
    },

    acceptOffer: async (choice: OfferChoice, workflowId?: string) => {
      set({ offerPending: false });
      if (choice === "tweak") return;
      // An existing workflow is only saved; a new one goes live only for someone who may publish.
      set({ accepting: true });
      try {
        if (!workflowId) {
          const refusal = await createRefusal(useWorkflow.getState().workflowJson);
          if (refusal) {
            await get().send(refusal.note);
            set({ failure: refusal.failure });
            return;
          }
          // The agent's own document carries the seeded name, so the plan's name is stamped on
          // before the create — this chip saves without the compose page's header in the loop.
          nameUnsavedWorkflow(get().suggestedName);
          const { left } = await useWorkflow.getState().deploy();
          if (left) return;
          const { workflowId: createdId, error: deployError, createdLive, templateSlug } = useWorkflow.getState();
          if (deployError || !createdId) {
            set({ failure: deployError ?? "Couldn't create the workflow." });
            return;
          }
          activeWorkflowId = createdId;
          forgetSession(undefined);
          const sid = get().sessionId;
          if (sid) rememberSession(createdId, sid);
          await get().send(createdNote(createdLive, templateSlug), createdId);
          return;
        }
        // Save ≠ Live: commit a new version, never publish.
        const outcome = await useWorkflow.getState().saveDeployedEdits();
        // BranchMovedDialog now owns the resolution — bail quietly rather than stack a failure on it.
        if (outcome.kind === "moved" || outcome.kind === "left") return;
        await get().send(saveNote(outcome), workflowId);
        if (outcome.kind === "failed") set({ failure: `Couldn't save: ${outcome.message}` });
      } catch (e) {
        set({ failure: e instanceof Error ? e.message : "Couldn't save." });
      } finally {
        set({ accepting: false });
      }
    },

    attach: async (workflowId?: string, draftId?: string) => {
      activeWorkflowId = workflowId;
      activeDraftId = workflowId ? undefined : draftId;
      if (get().streaming) return;
      // The stored id is only a fast path — without one the server resolves the thread by identity.
      const sessionId = storedSession(workflowId) ?? undefined;
      controller?.abort();
      const mine = new AbortController();
      controller = mine;
      set({ streaming: true, failure: null, sessionId });
      if (sessionId) startTokenRefresh(sessionId);
      try {
        await follow(
          agent.composerAttach({ sessionId, workflowId, scratch: !workflowId, draftId: draftFor(workflowId), lastEventSeq: 0 }, mine.signal),
          { mine, workflowId, replaying: true, open: false, running: false },
        );
      } finally {
        stopTokenRefresh();
        if (controller === mine) {
          controller = null;
          set({ streaming: false });
        }
      }
      await relayConflicts(workflowId);
    },

    answer: async (questionId: string, answerText: string) => {
      const { sessionId, questions } = get();
      const q = questions[questionId];
      const trimmed = answerText.trim();
      if (!sessionId || !q || q.answer !== undefined || q.submitting || !trimmed) return;
      set((s) => ({
        questions: { ...s.questions, [questionId]: { ...q, submitting: true } },
      }));
      try {
        await agent.answerQuestion({ sessionId, questionId, answer: trimmed });
        // The open stream's question_resolved clears `submitting` and stamps the answer.
      } catch (e) {
        set((s) => ({
          questions: { ...s.questions, [questionId]: { ...s.questions[questionId]!, submitting: false } },
          failure: e instanceof Error ? e.message : "Couldn't send the answer.",
        }));
      }
    },

    notifyConnected: async (provider: string, providerLabel: string) => {
      await bindWaitingTriggers(Object.entries(get().connectionNeeds), provider);
      // A step's account is decided when it runs, so nothing is written to one; one connection serves every waiting node on that provider.
      set((s) => {
        const remaining: Record<string, ConnectionNeed> = {};
        for (const [nodeId, need] of Object.entries(s.connectionNeeds)) {
          if (need.provider !== provider) remaining[nodeId] = need;
        }
        return { connectionNeeds: remaining };
      });
      // Tell the agent so it re-tests the step; mid-turn the send guard drops this.
      if (!get().streaming) {
        await get().send(
          `(canvas note) ${providerLabel} is now connected — re-test the step that needed it.`,
          activeWorkflowId,
        );
      }
    },

    requestPrefill: (text: string) => set({ prefill: text }),
    consumePrefill: () => {
      const value = get().prefill;
      if (value !== null) set({ prefill: null });
      return value;
    },

    clearThread: async (workflowId?: string) => {
      try {
        await agent.composerClear(workflowId ? { workflowId } : { scratch: true, draftId: activeDraftId });
      } catch {
        // Best effort — the local reset below always happens.
      }
      forgetSession(workflowId);
      get().reset();
    },

    reset: () => {
      // In-memory only — the stored session id survives so a refresh or round-trip still reattaches.
      controller?.abort();
      controller = null;
      stopTokenRefresh();
      turnBaseIr = null;
      pendingConflicts = [];
      set({
        sessionId: undefined,
        streaming: false,
        failure: null,
        thread: [],
        questions: {},
        assumptions: {},
        stepResults: {},
        connectionNeeds: {},
        prefill: null,
        suggestedName: null,
        offerPending: false,
        accepting: false,
      });
    },
  };

  /** Send the turn's same-field collisions back to the agent as ONE labelled canvas note. */
  async function relayConflicts(workflowId?: string): Promise<void> {
    if (pendingConflicts.length === 0 || get().streaming) return;
    const conflicts = pendingConflicts;
    pendingConflicts = [];
    const lines = conflicts.map((c) => {
      const step = `step "${c.node_name || c.node_id}"`;
      if (c.kind === "field") {
        const didOf = (value: unknown) => (value === undefined ? "removed it" : `set ${JSON.stringify(value)}`);
        return `on ${step} (${c.field_path ?? "field"}) I ${didOf(c.ours)} while you ${didOf(c.theirs)} — mine is on the canvas`;
      }
      // An edit-vs-delete carries no value on the side that removed the step.
      return c.ours === null
        ? `I removed ${step} but you had edited it — yours is back on the canvas`
        : `you removed ${step} but I had edited it — I kept it`;
    });
    await get().send(
      `(canvas note) While you were building I made my own edits. We collided: ${lines.join("; ")}. Ask me which to keep where we disagree.`,
      workflowId,
    );
  }
});

// The compose page's create gate, so the chip never creates what the header's Save refuses.
async function createRefusal(doc: Record<string, unknown> | null): Promise<{ failure: string; note: string } | null> {
  if (!hasStepBeyondTrigger(doc)) {
    return {
      failure: "Nothing was created: the canvas has no steps yet.",
      note: "(canvas note) Nothing was created — the canvas has no step beyond the trigger, so it doesn't hold your draft.",
    };
  }
  const missing = await collectMissingRequired(doc);
  if (missing.length === 0) return null;
  const fields = missing.map((m) => `${m.nodeName} (${m.field})`).join(", ");
  return {
    failure: `Nothing was created: ${missing.length} required field${missing.length === 1 ? " is" : "s are"} empty.`,
    note: `(canvas note) Nothing was created — required fields are empty on the canvas: ${fields}.`,
  };
}

// What the composer is told a save chip did — never a version that wasn't minted.
function saveNote(outcome: Exclude<SaveOutcome, { kind: "moved" | "left" }>): string {
  if (outcome.kind === "failed") return `(canvas note) Nothing was saved — the save failed: ${outcome.message}`;
  if (outcome.kind === "unchanged") {
    const matched =
      outcome.matches === null
        ? "is unchanged since it was last opened or saved"
        : `already matches v${outcome.matches}, the latest version on ${outcome.branch}`;
    return `(canvas note) Nothing was saved — the canvas ${matched}, so no new version was made.`;
  }
  return outcome.branch === "main"
    ? "Saved a new version. It won't go live until it is published on the Overview page."
    : `Saved a new version on ${outcome.branch}. It reaches what runs only after a merge into main and a publish, or a promotion.`;
}

/** The one unanswered question pinned to this node, if any (canvas chip). */
export function pendingQuestionFor(
  questions: Record<string, QuestionState>,
  nodeId: string,
): QuestionState | null {
  for (const q of Object.values(questions)) {
    if (q.nodeId === nodeId && q.answer === undefined) return q;
  }
  return null;
}

// What the composer is told after its offer created the workflow: live, a draft, or a member's save.
function createdNote(createdLive: boolean | null, templateSlug: string | null): string {
  if (createdLive !== false && !templateSlug) return "Created it.";
  return templateSlug || actsAsOwner(useOrgs.getState()) !== false
    ? "Saved it. It runs on its own once it's published."
    : "Saved it. It isn't live yet — an owner or admin of this organization publishes it.";
}
