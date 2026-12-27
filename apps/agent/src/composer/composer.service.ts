import { type BeforeApplicationShutdown, Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { query, type Query, type SDKAssistantMessageError } from '@anthropic-ai/claude-agent-sdk';

import { settlesWithin, ShutdownDeadline, ShuttingDown } from '../common/shutdown-deadline';
import type { EnvConfig } from '../config/env.config';
import { aiCallBegins } from '../tracing/load';
import type { AiCallEnd } from '../tracing/on/ai-calls';
import { buildComposerServer, COMPOSER_TOOL_NAMES, summarizeDraft } from './agent-tools';
import { DISABLED_MESSAGE, noKeyReason } from './composer-availability.service';
import { EventChannel } from './event-channel';
import { anthropicParamCompleter, type ParamCompleteFn } from './param-filler';
import { PendingAnswers } from './pending-answers';
import { answerFailure, providerFailureMessage } from './provider-failure';
import { isolatedSdk, SDK_HOME } from './sdk-home';
import type { AttachEvent, CanvasStep, ComposerEvent, SequencedComposerEvent, WorkflowIr } from './protocol';
import {
  emitToSession,
  normalizeCanvas,
  recordUserMessage,
  ownedBy,
  refreshCaller,
  rehydrateIntoSession,
  sessionCaller,
  SessionStore,
  snapshotOf,
  stepsOf,
  type ComposerSession,
} from './sessions';
import { composerSystemPrompt } from './system-prompt';
import { ThreadStore, type ThreadRecord, type ThreadSubject } from './thread-store';
import { WorkflowServiceClient } from './workflow-client';
import { type CallerContext, PlatformKeysClient } from '../config/platform-keys.client';

/**
 * One composer turn: user message in, protocol events out. The SDK loop and
 * the tool handlers both write into an EventChannel; the controller drains it
 * to the SSE response. Draft state lives on the in-memory session.
 */

export interface StreamRequest {
  message: string;
  session_id?: string;
  workflow_id?: string;
  /** The unsaved workflow's draft, while there is no `workflow_id`. */
  draft_id?: string;
  /** The editor's CURRENT canvas document — refreshed every message so user edits between turns are honored. */
  ir?: WorkflowIr | null;
  /** The branch that canvas belongs to, so the composer never claims a save changes what runs when it doesn't. */
  branch?: string;
}

/**
 * Attach resolution keys, in precedence order: a live in-memory session id
 * (same-tab fast path), else the caller's durable thread — (user, workflow),
 * or, when `scratch` is set (pre-save compose), their thread about `draftId`.
 */
export interface AttachRequest {
  sessionId?: string;
  workflowId?: string | null;
  scratch?: boolean;
  draftId?: string | null;
  /** Replay everything after this seq (0 = the full thread, from seq 1). */
  lastSeq: number;
}

/** Injectable so tests drive the mapping with a scripted message stream. */
export const QUERY_FN = Symbol('QUERY_FN');
export type QueryFn = typeof query;

// Must comfortably exceed the ask_user pause ceiling (5 min) — a turn that
// waits on one question plus builds afterwards is the normal case, not the edge.
const TURN_TIMEOUT_MS = 12 * 60 * 1000;
/**
 * How long a live turn survives with NO connected consumer before it's
 * aborted (A2): a page refresh reattaches within seconds; a genuinely
 * abandoned tab stops spending tokens inside this window.
 */
const ORPHAN_GRACE_MS = 90 * 1000;
const MAX_TURNS = 40;
/** How long before a stop's deadline a running answer is ended: the Agent SDK takes 2 s to close one, and its last words are then still to be sent and stored. */
export const LAST_WORDS_MS = 3_000;

const INTERRUPTED = 'The conversation was interrupted — the build stopped.';
const RESTARTED = 'Sarati was restarted, so the composer stopped here. Send another message to go on.';

/** What a request is about; a workflow's can name the draft it was saved from. */
interface About extends ThreadSubject {
  savedFrom: string | null;
}

const aboutOf = (workflowId?: string | null, draftId?: string | null): About =>
  workflowId
    ? { workflowId, draftId: null, savedFrom: draftId ?? null }
    : { workflowId: null, draftId: draftId ?? null, savedFrom: null };

/** Whether that is what the session is about: two tabs can save one draft as two workflows, and one session is only one's. */
const isFor = (session: ComposerSession, { workflowId, draftId }: About): boolean =>
  session.workflowId === null || session.workflowId === workflowId || (!workflowId && !draftId);

@Injectable()
export class ComposerService implements BeforeApplicationShutdown {
  private readonly logger = new Logger(ComposerService.name);
  private readonly env: EnvConfig;
  private readonly turns = new Set<Promise<void>>();

  constructor(
    @Inject(ConfigService) config: ConfigService<{ env: EnvConfig }, true>,
    private readonly sessions: SessionStore,
    private readonly threads: ThreadStore,
    private readonly workflowService: WorkflowServiceClient,
    private readonly answers: PendingAnswers,
    @Inject(QUERY_FN) private readonly queryFn: QueryFn,
    private readonly platformKeys: PlatformKeysClient,
    @Inject(SDK_HOME) private readonly sdkHome: string,
    private readonly deadline: ShutdownDeadline,
  ) {
    this.env = config.get('env', { infer: true });
  }

  /** A stop lets the answers under way run on, read or not, and ends those still running shortly before its deadline. */
  async beforeApplicationShutdown(): Promise<void> {
    const over = Promise.all(this.turns);
    await settlesWithin(over, this.deadline.remainingMs() - LAST_WORDS_MS);
    this.sessions.endTurns(new ShuttingDown());
    await settlesWithin(over, this.deadline.remainingMs());
  }

  /** Non-null only when PARAM_MODEL is set — gates the fill_params tool AND its prompt section. */
  private paramCompleterFor(anthropicApiKey: string): ParamCompleteFn | null {
    return this.env.paramModel ? anthropicParamCompleter(anthropicApiKey, this.env.paramModel) : null;
  }

  /**
   * Resolve the session, run one agent turn, and stream sequenced protocol
   * events. Always terminates with `done` or `error`.
   */
  async *stream(
    request: StreamRequest,
    clientGone: AbortSignal,
    caller: CallerContext,
    userKey: string | null = null,
  ): AsyncGenerator<SequencedComposerEvent> {
    const about = aboutOf(request.workflow_id, request.draft_id);
    const canvas = request.ir ? normalizeCanvas(request.ir) : null;
    const named = request.session_id ? this.sessions.get(request.session_id) : undefined;
    if (request.session_id && (!named || !ownedBy(named, userKey))) {
      yield { event: 'error', data: { message: 'Unknown or expired session — start a new one.' }, seq: 0 };
      return;
    }
    const session =
      named && isFor(named, about)
        ? named
        : ((await this.threadSession(userKey, about)) ??
          this.sessions.create(about.workflowId, canvas, about.draftId));
    session.ownerSub ??= userKey;
    if (session.busy) {
      yield { event: 'error', data: { message: 'This session is already handling a message.' }, seq: 0 };
      return;
    }

    session.busy = true;
    session.turnBaseIr = canvas;
    session.turnKnown = null;
    try {
      // Freshest caller credentials win — tool calls run AS the user.
      refreshCaller(session, caller);
      session.callerOrgId = caller.orgId ?? null;
      await this.bindWorkflow(session, request.workflow_id);
      // Durable thread binding (find-or-create by user and subject) — fail-soft.
      await this.bindThread(session, userKey);
      // The editor's canvas is the source of truth for the draft: refresh it
      // on every message so manual edits between turns are never clobbered.
      const branch = request.branch ?? null;
      const missing = canvas ? notOnCanvas(session, canvas, branch) : [];
      if (canvas) session.draftIr = canvas;

      // Bookkeeping, not history: the session id is not buffered for replay.
      yield { event: 'session', data: { session_id: session.id }, seq: session.seq };

      recordUserMessage(session, request.message, { branch, steps: canvas ? stepsOf(canvas) : null });
      const { channel, leave } = this.join(session, clientGone);
      const turn = this.runTurn(session, request.message, missing);
      this.turns.add(turn);
      void turn.finally(() => this.turns.delete(turn));
      try {
        for await (const event of channel) {
          if (clientGone.aborted) break;
          yield event;
        }
        await turn;
      } finally {
        leave();
      }
    } finally {
      session.busy = false;
      session.turnBaseIr = null;
      session.lastUsedAt = Date.now();
    }
  }

  /**
   * Clear the caller's (user, workflow) conversation (owner, 2026-07-14):
   * delete the durable thread and drop any live session on it. Memory-only
   * mode has nothing durable — the client resets and the session TTLs out.
   */
  async clearThread(userKey: string, subject: ThreadSubject): Promise<{ cleared: boolean }> {
    const removed = await this.threads.deleteThread(userKey, subject);
    if (removed) {
      const live = this.sessions.findByThread(removed.threadId);
      if (live) this.sessions.remove(live.id);
      return { cleared: true };
    }
    return { cleared: false };
  }

  /** Reattach after a refresh or restart: replay the thread (durable log, else memory), a `replayed` marker, then any live turn — deduped by seq. */
  async *attach(
    request: AttachRequest,
    clientGone: AbortSignal,
    userKey: string | null = null,
  ): AsyncGenerator<AttachEvent> {
    const session = await this.locateForAttach(request, userKey);
    if (!session) {
      yield { event: 'error', data: { message: 'Unknown or expired session — start a new one.' }, seq: 0 };
      return;
    }
    yield { event: 'session', data: { session_id: session.id }, seq: session.seq };

    const { channel, leave } = this.join(session, clientGone);
    try {
      yield* this.replayThenFollow(session, channel, request.lastSeq, clientGone);
    } finally {
      leave();
    }
  }

  /** What an attach reads once it has joined: the history after `lastSeq`, the `replayed` marker, then the running turn. */
  private async *replayThenFollow(
    session: ComposerSession,
    channel: EventChannel<SequencedComposerEvent>,
    lastSeq: number,
    clientGone: AbortSignal,
  ): AsyncGenerator<AttachEvent> {
    let delivered = lastSeq;
    const durable = session.threadId ? await this.loadDurableLog(session.threadId, delivered) : null;
    if (durable) {
      for (const event of durable) {
        if (clientGone.aborted) break;
        if (event.seq <= delivered) continue;
        delivered = event.seq;
        yield event;
      }
      // The write-through is async — the freshest events may only exist in
      // the ring buffer yet.
      for (const event of [...session.buffer]) {
        if (clientGone.aborted) break;
        if (event.seq <= delivered) continue;
        delivered = event.seq;
        yield event;
      }
    } else {
      const oldestBuffered = session.buffer[0]?.seq ?? session.seq + 1;
      const gapFree = lastSeq > 0 && lastSeq >= oldestBuffered - 1;
      if (gapFree) {
        for (const event of [...session.buffer]) {
          if (clientGone.aborted) break;
          if (event.seq <= delivered) continue;
          delivered = event.seq;
          yield event;
        }
      } else {
        // State beats history: everything the surfaces need, in one event.
        delivered = session.seq;
        yield { event: 'snapshot', data: snapshotOf(session), seq: session.seq };
      }
    }
    const turnBase = session.busy ? session.turnBaseIr : null;
    yield { event: 'replayed', data: turnBase ? { turn_base: turnBase } : {}, seq: delivered };
    if (!session.busy) return;
    for await (const event of channel) {
      if (clientGone.aborted) break;
      if (event.seq <= delivered) continue;
      delivered = event.seq;
      yield event;
    }
  }

  private async locateForAttach(
    request: AttachRequest,
    userKey: string | null,
  ): Promise<ComposerSession | null> {
    const about = aboutOf(request.workflowId, request.draftId);
    const byId = request.sessionId ? this.sessions.get(request.sessionId) : undefined;
    if (byId && !ownedBy(byId, userKey)) return null;
    if (byId && isFor(byId, about)) {
      await this.bindWorkflow(byId, request.workflowId);
      return byId;
    }
    const keyed = request.scratch === true || typeof request.workflowId === 'string';
    if (!keyed) return null;
    return this.threadSession(userKey, about);
  }

  /** The session of the user's thread about that, and of one nobody has written in: its row comes with the first message. */
  private async threadSession(userKey: string | null, about: About): Promise<ComposerSession | null> {
    if (!this.threads.enabled || !userKey) return null;
    try {
      return (
        (await this.writtenSession(userKey, about)) ??
        (await this.sessionSavedWith(userKey, about)) ??
        this.unwrittenSession(userKey, about)
      );
    } catch (err) {
      this.logger.warn(`thread lookup failed (${about.workflowId ?? 'scratch'}): ${messageOf(err)}`);
      return null;
    }
  }

  private async writtenSession(userKey: string, subject: ThreadSubject): Promise<ComposerSession | null> {
    const thread = await this.threads.find(userKey, subject);
    if (!thread) return null;
    return this.sessions.findByThread(thread.id) ?? (await this.rehydrate(thread, userKey, subject));
  }

  /** The session about the draft a workflow was saved from, for a workflow without a thread: it is the workflow's from here on. */
  private async sessionSavedWith(
    userKey: string,
    { workflowId, savedFrom }: About,
  ): Promise<ComposerSession | null> {
    if (!workflowId || !savedFrom) return null;
    const session = await this.writtenSession(userKey, { workflowId: null, draftId: savedFrom });
    if (session) await this.bindWorkflow(session, workflowId);
    return session;
  }

  private unwrittenSession(userKey: string, subject: ThreadSubject): ComposerSession {
    const found = this.sessions.findUnwritten(userKey, subject);
    if (found) return found;
    const session = this.sessions.create(subject.workflowId, null, subject.draftId);
    session.ownerSub = userKey;
    return session;
  }

  /**
   * Rebuild an in-memory session from the thread's persisted event log — the
   * result is indistinguishable from a session that lived through the events
   * (seq, snapshot, capped ring buffer, draft). The stored SDK session id is
   * adopted only while its transcript file survives; otherwise the next turn
   * starts a fresh SDK session (the prompt re-seeds context — canvas state
   * travels with every message).
   */
  private async rehydrate(
    thread: ThreadRecord,
    userKey: string,
    { workflowId, draftId }: ThreadSubject,
  ): Promise<ComposerSession> {
    const session = this.sessions.create(workflowId, null, draftId);
    this.adoptThread(session, userKey, thread);
    for (const event of await this.threads.loadEvents(thread.id, 0)) {
      rehydrateIntoSession(session, event);
    }
    return session;
  }

  /** Find-or-create the caller's thread and bind it to the session — fail-soft (memory-only on error). */
  private async bindThread(session: ComposerSession, userKey: string | null): Promise<void> {
    if (!this.threads.enabled || !userKey || session.threadId) return;
    const { workflowId, draftId } = session;
    try {
      this.adoptThread(session, userKey, await this.threads.resolve(userKey, { workflowId, draftId }));
    } catch (err) {
      this.logger.warn(
        `thread resolve failed — session ${session.id} continues memory-only: ${messageOf(err)}`,
      );
    }
  }

  /** Wire a resolved thread onto the session: write-through, seq continuity, SDK resume. */
  private adoptThread(session: ComposerSession, userKey: string, thread: ThreadRecord): void {
    session.userKey = userKey;
    session.ownerSub ??= userKey;
    session.threadId = thread.id;
    session.persist = (event) => this.threads.append(thread.id, event);
    // New events continue the durable sequence, never collide with it.
    if (thread.lastSeq > session.seq) session.seq = thread.lastSeq;
    if (!session.sdkSessionId && thread.sdkSessionId && this.threads.transcriptExists(thread.sdkSessionId)) {
      session.sdkSessionId = thread.sdkSessionId;
    }
  }

  /**
   * A session that started before its workflow existed binds to it on the first request naming it, and never
   * rebinds. Its durable thread moves with it; an existing thread for that workflow yields to this history.
   */
  private async bindWorkflow(session: ComposerSession, workflowId?: string | null): Promise<void> {
    if (session.workflowId || !workflowId) return;
    session.workflowId = workflowId;
    session.draftId = null;
    await this.rekeyThread(session, workflowId);
  }

  /** Move the session's thread to the newly created workflow key (accept path) — fail-soft. */
  private async rekeyThread(session: ComposerSession, workflowId: string): Promise<void> {
    if (!this.threads.enabled || !session.threadId) return;
    try {
      if (!(await this.threads.rekey(session.threadId, workflowId))) {
        // The workflow went first and took the thread with it: the session goes on memory-only.
        session.threadId = null;
        session.persist = null;
      }
    } catch (err) {
      this.logger.warn(`thread rekey failed (session ${session.id}): ${messageOf(err)}`);
    }
  }

  /** The persisted transcript after `afterSeq` — null falls attach back to the memory paths. */
  private async loadDurableLog(threadId: string, afterSeq: number): Promise<SequencedComposerEvent[] | null> {
    if (!this.threads.enabled) return null;
    try {
      return await this.threads.loadEvents(threadId, afterSeq);
    } catch (err) {
      this.logger.warn(`durable replay unavailable (thread ${threadId}): ${messageOf(err)}`);
      return null;
    }
  }

  /**
   * Add a reader to the session, one for each open tab. A turn outlives its
   * readers by {@link ORPHAN_GRACE_MS}, so a refresh can reattach while an
   * abandoned one stops spending tokens.
   */
  private join(
    session: ComposerSession,
    clientGone: AbortSignal,
  ): { channel: EventChannel<SequencedComposerEvent>; leave: () => void } {
    const channel = new EventChannel<SequencedComposerEvent>();
    session.subscribers.add(channel);
    if (session.orphanTimer) clearTimeout(session.orphanTimer);
    session.orphanTimer = null;
    const leave = (): void => {
      clientGone.removeEventListener('abort', leave);
      channel.close();
      const wasReading = session.subscribers.delete(channel);
      if (wasReading && session.busy && session.subscribers.size === 0) this.armOrphanAbort(session);
    };
    clientGone.addEventListener('abort', leave, { once: true });
    if (clientGone.aborted) leave();
    return { channel, leave };
  }

  private armOrphanAbort(session: ComposerSession): void {
    session.orphanTimer = setTimeout(() => {
      session.orphanTimer = null;
      if (session.busy && session.subscribers.size === 0) {
        this.logger.warn(`session ${session.id}: no consumer reattached — aborting the orphaned turn`);
        session.turnAbort?.abort();
      }
    }, ORPHAN_GRACE_MS);
    session.orphanTimer.unref();
  }

  /**
   * Consume the SDK stream, mapping messages → protocol events through the
   * session emitter (buffered for replay + forwarded to the live consumer).
   * Closes every live consumer when the turn ends.
   */
  private async runTurn(session: ComposerSession, message: string, missing: CanvasStep[]): Promise<void> {
    const startedAt = Date.now();
    // Per-turn state: the two-fix and two-fill bounds count within one turn; a new message
    // also supersedes any standing save offer.
    session.fixAttempts = new Map();
    session.wrongFills = new Map();
    session.lastFailedNodeId = null;
    session.snapshot.offerPending = false;
    session.turnAbort = new AbortController();
    if (this.deadline.begun) session.turnAbort.abort(new ShuttingDown());
    const abort = AbortSignal.any([session.turnAbort.signal, AbortSignal.timeout(TURN_TIMEOUT_MS)]);
    const emit = (event: ComposerEvent): void => emitToSession(session, event);
    const endWithError = (error: string): void => {
      emit({ event: 'error', data: { message: error } });
      emit({ event: 'done', data: { session_id: session.id, duration_ms: Date.now() - startedAt } });
    };
    let q: Query | null = null;
    const onAbort = (): void => q?.close();

    let sawResult = false;
    let sawText = false;
    let callOver: ((end: AiCallEnd) => void) | null = null;
    let callEnd: AiCallEnd | null = null;
    let providerError: SDKAssistantMessageError | null = null;
    const failure = (): string => {
      if (!abort.aborted) return providerFailureMessage(providerError, this.env.composerModel);
      return abort.reason instanceof ShuttingDown ? RESTARTED : INTERRUPTED;
    };
    // Every way out of a turn is inside this try: stream() awaits the turn only once its channel has closed.
    try {
      const keyRead = await this.platformKeys.readAnthropicKey(sessionCaller(session));
      if (abort.aborted) {
        endWithError(failure());
        return;
      }
      if (!keyRead.key) {
        endWithError(DISABLED_MESSAGE[noKeyReason(keyRead)]);
        return;
      }
      callOver = aiCallBegins('invoke_agent', this.env.composerModel);
      q = this.startQuery(session, message, missing, keyRead.key, emit);
      abort.addEventListener('abort', onAbort, { once: true });
      for await (const msg of q) {
        if (abort.aborted) break;
        if (msg.type === 'system' && msg.subtype === 'init') {
          session.sdkSessionId = msg.session_id;
          // Durable resume key: a rehydrated thread can pick the SDK session
          // back up while its transcript file survives.
          if (session.threadId) this.threads.recordSdkSession(session.threadId, msg.session_id);
        } else if (msg.type === 'stream_event') {
          const event = msg.event;
          if (event.type === 'content_block_start' && event.content_block.type === 'text' && sawText) {
            // New narration block after a tool call — without a break the SSE
            // text concatenates across blocks ("…the steps.Got the pieces").
            emit({ event: 'assistant_text', data: { text: '\n\n' } });
          }
          if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
            sawText = true;
            emit({ event: 'assistant_text', data: { text: event.delta.text } });
          }
        } else if (msg.type === 'assistant' && msg.error) {
          providerError = msg.error;
        } else if (msg.type === 'result') {
          sawResult = true;
          callEnd = { failure: answerFailure(msg, providerError), usage: msg.usage };
          if (msg.subtype !== 'success') {
            this.logger.error(`turn ended with ${msg.subtype} (session ${session.id})`);
            emit({
              event: 'error',
              data: { message: `The composer stopped early (${msg.subtype}).` },
            });
          } else if (msg.is_error) {
            this.logger.error(
              `the provider refused the turn: ${providerError ?? 'no reason given'} (session ${session.id})`,
            );
            emit({ event: 'error', data: { message: failure() } });
          }
          emit({
            event: 'done',
            data: {
              session_id: session.id,
              duration_ms: Date.now() - startedAt,
              num_turns: msg.num_turns,
              total_cost_usd: msg.total_cost_usd,
            },
          });
        }
      }
      if (!sawResult) {
        // Subprocess ended without a result (orphan-aborted, timed out, or
        // died) — the buffered history must still END coherently for replay.
        endWithError(failure());
      }
    } catch (err) {
      this.logger.error(
        `agent turn failed (session ${session.id})`,
        err instanceof Error ? (err.stack ?? err.message) : String(err),
      );
      // The SDK throws after an error result it has already delivered; that turn is closed.
      if (!sawResult) endWithError(failure());
    } finally {
      callOver?.(callEnd ?? { failure: abort.aborted ? 'interrupted' : 'error' });
      abort.removeEventListener('abort', onAbort);
      session.turnAbort = null;
      if (session.orphanTimer) {
        clearTimeout(session.orphanTimer);
        session.orphanTimer = null;
      }
      // A turn that dies while paused on ask_user must not leave the question
      // answerable — late answers get a clean "unknown question".
      this.answers.cancelForSession(session.id);
      for (const channel of session.subscribers) channel.close();
      session.subscribers.clear();
    }
  }

  private startQuery(
    session: ComposerSession,
    message: string,
    missing: CanvasStep[],
    anthropicApiKey: string,
    emit: (event: ComposerEvent) => void,
  ): Query {
    const paramCompleter = this.paramCompleterFor(anthropicApiKey);
    const server = buildComposerServer({
      session,
      client: this.workflowService,
      emit,
      answers: this.answers,
      paramCompleter,
    });
    return this.queryFn({
      prompt: this.buildPrompt(session, message, missing),
      options: {
        model: this.env.composerModel,
        systemPrompt: composerSystemPrompt(paramCompleter !== null),
        mcpServers: { composer: server },
        // Custom-tools-only: no built-in file/bash tools in context at all.
        tools: [],
        allowedTools: [...COMPOSER_TOOL_NAMES],
        includePartialMessages: true,
        maxTurns: MAX_TURNS,
        ...(session.sdkSessionId ? { resume: session.sdkSessionId } : {}),
        ...isolatedSdk(this.sdkHome, anthropicApiKey),
      },
    });
  }

  /** Long-turn token refresh (A3): the client calls this when its access token rotates mid-stream. */
  refreshToken(sessionId: string, caller: CallerContext, sub: string | null = null): boolean {
    const session = this.sessions.get(sessionId);
    if (!session || !ownedBy(session, sub)) return false;
    refreshCaller(session, caller);
    return true;
  }

  /** Answer a pending clarifying question (thread chip or canvas chip — first answer wins). */
  answerQuestion(
    sessionId: string,
    questionId: string,
    answer: string,
    caller: CallerContext,
    sub: string | null = null,
  ): boolean {
    const session = this.sessions.get(sessionId);
    if (!session || !ownedBy(session, sub)) return false;
    if (!this.answers.answer(sessionId, questionId, answer)) return false;
    // An answer often arrives after a long pause — its fresh token unblocks
    // the tool calls that follow (access tokens are short-lived).
    refreshCaller(session, caller);
    return true;
  }

  /** The user message plus the current canvas so the agent never edits blind. */
  private buildPrompt(session: ComposerSession, message: string, missing: CanvasStep[]): string {
    const parts: string[] = [];
    if (session.canvasBranch && session.canvasBranch !== 'main') {
      parts.push(
        `<canvas_branch>${session.canvasBranch} — not main: its versions reach what runs only through a merge into main and a publish, or a promotion.</canvas_branch>`,
      );
    }
    if (session.draftIr && Array.isArray(session.draftIr.nodes) && session.draftIr.nodes.length > 0) {
      const json = JSON.stringify(session.draftIr);
      parts.push(
        `<canvas_state>\n${json.length <= 30_000 ? json : summarizeDraft(session.draftIr)}\n</canvas_state>`,
      );
    } else {
      parts.push('<canvas_state>empty — no steps yet</canvas_state>');
    }
    if (missing.length > 0) {
      const named = missing.map((step) => `"${step.name}" (${step.id})`).join(', ');
      parts.push(`<canvas_changes>Not on the canvas now: ${named}.</canvas_changes>`);
    }
    parts.push(message);
    return parts.join('\n\n');
  }
}

// Steps of the composer's last draft that the canvas lacks — a fact about the canvas, never a claim of who removed them.
function notOnCanvas(session: ComposerSession, canvas: WorkflowIr, branch: string | null): CanvasStep[] {
  if (!session.draftSteps || branch === null || branch !== session.canvasBranch) return [];
  const shown = new Set(stepsOf(canvas).map((step) => step.id));
  return session.draftSteps.filter((step) => !shown.has(step.id));
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
