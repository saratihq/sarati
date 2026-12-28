import { randomUUID } from 'node:crypto';

import { Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';

import type { CallerContext } from '../config/platform-keys.client';
import { EventChannel } from './event-channel';
import type { KnownWarnings } from './workflow-client';
import type {
  BriefData,
  CanvasStep,
  ComposerEvent,
  QuestionData,
  SequencedComposerEvent,
  SessionSnapshot,
  WorkflowIr,
} from './protocol';

/**
 * In-memory composer sessions — the hot path (A0). One live turn per session.
 * Durability is layered on, not in: when a session is bound to a durable
 * thread (ThreadStore), every emitted event ALSO write-throughs to Postgres
 * and an attach can rebuild the session from that log after a restart/TTL.
 * The ring buffer, TTL sweep, and orphan grace are unchanged.
 */
export interface ComposerSession {
  readonly id: string;
  /** The Agent SDK's session id — set after the first turn, used for resume. */
  sdkSessionId: string | null;
  workflowId: string | null;
  /** The unsaved workflow's draft while `workflowId` is null; null for one from before drafts had an id. */
  draftId: string | null;
  /** The durable composer_threads row this session writes through to (null = memory-only). */
  threadId: string | null;
  /** The verified caller identity (the session's `sub`, the account id) the thread is keyed by. */
  userKey: string | null;
  /** Write-through hook (armed when a thread is bound): every emitted event is persisted. */
  persist: ((event: SequencedComposerEvent) => void) | null;
  draftIr: WorkflowIr | null;
  /** The canvas the running turn started from; memory only, as a live turn never outlives the process. */
  turnBaseIr: WorkflowIr | null;
  /** What saving warned of when the running turn began, as its first batch learned it; null before that batch. */
  turnKnown: KnownWarnings | null;
  /** The branch the editor's canvas belongs to, as of the latest message; null when unknown. */
  canvasBranch: string | null;
  /** The steps of the composer's last draft — its latest batch, or the canvas the latest message carried; null when unknown. */
  draftSteps: CanvasStep[] | null;
  busy: boolean;
  lastUsedAt: number;
  /** Monotonic per-session event counter (the SSE `id:` line). */
  seq: number;
  /** Ring buffer of every emitted event — the attach/replay source. */
  buffer: SequencedComposerEvent[];
  /** The live SSE consumers (stream or attach), one for each open tab. */
  subscribers: Set<EventChannel<SequencedComposerEvent>>;
  /** The caller's bearer, which tool calls run as: the latest one a turn's /stream, a /token or an accepted /answer carried. */
  callerToken: string | null;
  /** The org the caller is acting in — decides whose platform keys the turn resolves. */
  callerOrgId: string | null;
  /** The visitor's address from their latest request, so the service counts this turn's calls against them. */
  callerAddress: string | null;
  /** The verified sub that created the session; a call naming it from any other sub is refused. */
  ownerSub: string | null;
  /** Aborts the RUNNING turn — fired only when the orphan grace period expires. */
  turnAbort: AbortController | null;
  /** Pending orphan-abort timer (armed on disconnect, cleared on reattach). */
  orphanTimer: NodeJS.Timeout | null;
  /** Rolling state for the reattach snapshot (updated on every emit). */
  snapshot: MutableSnapshot;
  /** node id → failed-test count THIS turn (the two-fix bound; reset at turn start). */
  fixAttempts: Map<string, number>;
  /** node id → fills in a row THIS turn that left a value of it wrong (the two-fill bound; reset at turn start). */
  wrongFills: Map<string, number>;
  /** The last run_result failure's node (run_draft's fix-bound check). */
  lastFailedNodeId: string | null;
}

interface MutableSnapshot {
  brief: BriefData | null;
  questions: Map<string, QuestionData & { answer?: string; timed_out?: boolean }>;
  assumptions: Array<{ node_id: string; text: string }>;
  stepResults: Map<string, { node_id: string; status: 'passed' | 'failed'; summary?: string }>;
  connectionNeeds: Map<string, { node_id: string; provider: string; provider_label: string }>;
  offerPending: boolean;
}

/** The caller a session's tool calls run as: the freshest bearer, org and address it was given. */
export function sessionCaller(session: ComposerSession): CallerContext {
  return { token: session.callerToken, orgId: session.callerOrgId, address: session.callerAddress };
}

/** Whether `sub` may act on this session — only the sub that created it can. */
export function ownedBy(session: ComposerSession, sub: string | null): boolean {
  return session.ownerSub === sub;
}

/** Take the caller's freshest credentials and address; a request without a bearer keeps the last one. */
export function refreshCaller(session: ComposerSession, caller: CallerContext): void {
  if (caller.token) session.callerToken = caller.token;
  session.callerAddress = caller.address ?? session.callerAddress;
}

/** The wire-shaped snapshot for POST /api/composer/attach. */
export function snapshotOf(session: ComposerSession): SessionSnapshot {
  return {
    brief: session.snapshot.brief,
    // Clone: fold mutates question entries in place (answer stamping) — a
    // snapshot must be a point-in-time copy, not a live view.
    questions: [...session.snapshot.questions.values()].map((q) => ({ ...q })),
    assumptions: [...session.snapshot.assumptions],
    step_results: [...session.snapshot.stepResults.values()],
    connection_needs: [...session.snapshot.connectionNeeds.values()],
    offer_pending: session.snapshot.offerPending,
    busy: session.busy,
  };
}

/** Fold an event into the rolling snapshot — the reattach source of truth. */
function foldIntoSnapshot(snapshot: MutableSnapshot, event: ComposerEvent): void {
  if (event.event === 'brief') {
    snapshot.brief = event.data;
  } else if (event.event === 'question') {
    snapshot.questions.set(event.data.question_id, { ...event.data });
  } else if (event.event === 'question_resolved') {
    const q = snapshot.questions.get(event.data.question_id);
    if (q) {
      q.answer = event.data.answer;
      if (event.data.timed_out) q.timed_out = true;
    }
  } else if (event.event === 'assumption') {
    if (!snapshot.assumptions.some((a) => a.node_id === event.data.node_id && a.text === event.data.text)) {
      snapshot.assumptions.push(event.data);
    }
  } else if (event.event === 'step_result') {
    snapshot.stepResults.set(event.data.node_id, { ...event.data });
    // A green re-test clears the step's standing connect ask.
    if (event.data.status === 'passed') snapshot.connectionNeeds.delete(event.data.node_id);
  } else if (event.event === 'connection_needed') {
    snapshot.connectionNeeds.set(event.data.node_id, { ...event.data });
  } else if (event.event === 'connection_resolved') {
    snapshot.connectionNeeds.delete(event.data.node_id);
  } else if (event.event === 'offer') {
    snapshot.offerPending = true;
  }
}

/** The steps of a document, named as the composer names them. */
export function stepsOf(ir: WorkflowIr): CanvasStep[] {
  const nodes: unknown[] = Array.isArray(ir.nodes) ? ir.nodes : [];
  return nodes.flatMap((node) => {
    const { id, name } = (node ?? {}) as { id?: unknown; name?: unknown };
    if (typeof id !== 'string') return [];
    return [{ id, name: typeof name === 'string' && name !== '' ? name : id }];
  });
}

const isObject = (entry: unknown): boolean => typeof entry === 'object' && entry !== null;

/** The editor's canvas without its node and edge entries that are not objects, as it arrives unchecked. */
export function normalizeCanvas(ir: WorkflowIr): WorkflowIr {
  const objectsIn = (list: unknown): unknown => (Array.isArray(list) ? list.filter(isObject) : list);
  return { ...ir, nodes: objectsIn(ir.nodes), edges: objectsIn(ir.edges) };
}

// What the composer last drafted, and on which branch — folded the same way live and on rehydrate.
function trackCanvas(session: ComposerSession, event: ComposerEvent): void {
  if (event.event === 'op_applied') {
    session.draftSteps = stepsOf(event.data.ir);
  } else if (event.event === 'user_message') {
    session.canvasBranch = event.data.branch ?? null;
    session.draftSteps = event.data.steps ?? null;
  }
}

/** Replay depth — text deltas dominate; older events fall off a very long session. */
export const EVENT_BUFFER_CAP = 1000;

/**
 * Assign the next seq, fold into the reattach snapshot, buffer for replay,
 * and forward to every live consumer.
 */
export function emitToSession(session: ComposerSession, event: ComposerEvent): void {
  session.seq += 1;
  foldIntoSnapshot(session.snapshot, event);
  trackCanvas(session, event);
  const sequenced = { ...event, seq: session.seq };
  session.buffer.push(sequenced);
  if (session.buffer.length > EVENT_BUFFER_CAP) session.buffer.shift();
  session.persist?.(sequenced);
  for (const channel of session.subscribers) channel.push(sequenced);
}

/** Record the user's message as the turn's opener; its sender joins only afterwards, since it shows the message already. */
export function recordUserMessage(
  session: ComposerSession,
  text: string,
  canvas: { branch: string | null; steps: CanvasStep[] | null },
): void {
  emitToSession(session, { event: 'user_message', data: { text, ...canvas } });
}

/**
 * Replay one persisted event into a freshly created session (attach
 * rehydration): the session ends up indistinguishable from one that lived
 * through the events — same seq, same snapshot, same ring buffer (capped),
 * same draft. No subscriber push and no re-persist: the event already IS
 * history.
 */
export function rehydrateIntoSession(session: ComposerSession, event: SequencedComposerEvent): void {
  if (event.seq > session.seq) session.seq = event.seq;
  foldIntoSnapshot(session.snapshot, event);
  trackCanvas(session, event);
  if (event.event === 'op_applied') session.draftIr = event.data.ir;
  session.buffer.push(event);
  if (session.buffer.length > EVENT_BUFFER_CAP) session.buffer.shift();
}

/** How long an idle session lives in memory. */
export const SESSION_TTL_MS = 30 * 60 * 1000;
const SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const MAX_SESSIONS = 200;

@Injectable()
export class SessionStore implements OnApplicationShutdown {
  private readonly logger = new Logger(SessionStore.name);
  private readonly sessions = new Map<string, ComposerSession>();
  private readonly sweeper: NodeJS.Timeout;

  constructor() {
    this.sweeper = setInterval(() => this.sweep(), SWEEP_INTERVAL_MS);
    this.sweeper.unref();
  }

  create(
    workflowId: string | null,
    draftIr: WorkflowIr | null,
    draftId: string | null = null,
  ): ComposerSession {
    if (this.sessions.size >= MAX_SESSIONS) this.evictOldestIdle();
    const session: ComposerSession = {
      id: randomUUID(),
      sdkSessionId: null,
      workflowId,
      draftId,
      threadId: null,
      userKey: null,
      persist: null,
      draftIr,
      turnBaseIr: null,
      turnKnown: null,
      canvasBranch: null,
      draftSteps: null,
      busy: false,
      lastUsedAt: Date.now(),
      seq: 0,
      buffer: [],
      subscribers: new Set(),
      callerToken: null,
      callerOrgId: null,
      callerAddress: null,
      ownerSub: null,
      turnAbort: null,
      orphanTimer: null,
      snapshot: {
        brief: null,
        questions: new Map(),
        assumptions: [],
        stepResults: new Map(),
        connectionNeeds: new Map(),
        offerPending: false,
      },
      fixAttempts: new Map(),
      wrongFills: new Map(),
      lastFailedNodeId: null,
    };
    this.sessions.set(session.id, session);
    return session;
  }

  get(id: string): ComposerSession | undefined {
    const session = this.sessions.get(id);
    if (session) session.lastUsedAt = Date.now();
    return session;
  }

  /** Drop a session outright (thread cleared) — aborts a turn in flight. */
  remove(id: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    session.turnAbort?.abort();
    if (session.orphanTimer) clearTimeout(session.orphanTimer);
    this.sessions.delete(id);
  }

  /** Ends every turn in flight, for `reason`. */
  endTurns(reason: Error): void {
    for (const session of this.sessions.values()) session.turnAbort?.abort(reason);
  }

  /** The live session already bound to a durable thread, if any (identity attach). */
  findByThread(threadId: string): ComposerSession | undefined {
    for (const session of this.sessions.values()) {
      if (session.threadId === threadId) {
        session.lastUsedAt = Date.now();
        return session;
      }
    }
    return undefined;
  }

  /** The user's live session about `subject` while nobody has written in it. */
  findUnwritten(
    ownerSub: string,
    subject: { workflowId: string | null; draftId: string | null },
  ): ComposerSession | undefined {
    for (const session of this.sessions.values()) {
      if (session.threadId || session.busy || session.seq > 0 || !ownedBy(session, ownerSub)) continue;
      if (session.workflowId !== subject.workflowId || session.draftId !== subject.draftId) continue;
      session.lastUsedAt = Date.now();
      return session;
    }
    return undefined;
  }

  /** The SDK session ids live sessions may still resume. */
  liveSdkSessionIds(): Set<string> {
    const ids = new Set<string>();
    for (const s of this.sessions.values()) if (s.sdkSessionId) ids.add(s.sdkSessionId);
    return ids;
  }

  /** The durable threads live sessions write through to. */
  boundThreadIds(): string[] {
    return [...this.sessions.values()].flatMap((s) => (s.threadId ? [s.threadId] : []));
  }

  /** Drops every live session bound to a thread of `checked` not in `existing`: its thread was cleared or deleted. */
  dropUnbound(checked: readonly string[], existing: Set<string>): void {
    const gone = new Set(checked.filter((id) => !existing.has(id)));
    for (const s of [...this.sessions.values()]) {
      if (s.threadId && gone.has(s.threadId)) this.remove(s.id);
    }
  }

  onApplicationShutdown(): void {
    clearInterval(this.sweeper);
  }

  private sweep(): void {
    const cutoff = Date.now() - SESSION_TTL_MS;
    for (const [id, s] of this.sessions) {
      if (!s.busy && s.lastUsedAt < cutoff) this.sessions.delete(id);
    }
  }

  private evictOldestIdle(): void {
    let oldest: ComposerSession | null = null;
    for (const s of this.sessions.values()) {
      if (!s.busy && (!oldest || s.lastUsedAt < oldest.lastUsedAt)) oldest = s;
    }
    if (oldest) {
      this.sessions.delete(oldest.id);
      this.logger.warn(`session cap reached — evicted idle session ${oldest.id}`);
    }
  }
}
