import {
  type CanActivate,
  Controller,
  type ExecutionContext,
  Header,
  Injectable,
  type MessageEvent,
  Param,
  Query,
  Sse,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { Observable } from 'rxjs';

import { AuthGuard } from '../auth/auth.guard';
import { requirePrincipal } from '../auth/principal';
import { SessionOnly } from '../auth/scope.decorator';
import { DomainError } from '../common/domain-error';
import { CapabilityPath } from '../common/request-log-redaction';
import { AgentStepBus, channelKey } from '../runtime/agent-step-bus';
import { WorkflowAccessService } from '../workflows/workflow-access.service';
import { CHAT_PREFIX } from './canvas/webhook-url';

/** Idle keepalive cadence — a named `ping` frame every 15s so proxies never drop the stream. */
const HEARTBEAT_MS = 15_000;

/** Refuses whoever may not read the workflow, before the stream opens: Nest sends a stream's 200 without waiting for an async handler. */
@Injectable()
export class ReadsStreamedWorkflowGuard implements CanActivate {
  constructor(private readonly access: WorkflowAccessService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<Request<{ workflowId: string }>>();
    await this.access.require(requirePrincipal(req), req.params.workflowId, 'read');
    return true;
  }
}

/**
 * An agent's steps as they happen, for a signed-in person who may read the workflow: they carry every tool's
 * input and result. A key is refused, since it may read only its own runs and a stream carries any visitor's.
 */
@Controller(CHAT_PREFIX)
@UseGuards(AuthGuard, ReadsStreamedWorkflowGuard)
@SessionOnly()
export class ChatEventsController {
  constructor(private readonly agentStepBus: AgentStepBus) {}

  /**
   * The LIVE agent-step SSE side-channel:
   * `GET /api/chat/:workflowId/:env/events?session_id=X`. The SSE `id` is the bus's per-channel
   * monotonic `seq`, NOT `step_index` (which resets to 0 on every agent-loop invocation, so a
   * client deduping on it would drop a later invocation's steps).
   */
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Header('Cache-Control', 'no-cache, no-transform')
  @Header('X-Accel-Buffering', 'no')
  @CapabilityPath()
  @Sse(':workflowId/:env/events')
  streamChatEvents(
    @Param('workflowId') workflowId: string,
    @Param('env') env: string,
    @Query('session_id') sessionId: string,
  ): Observable<MessageEvent> {
    if (typeof sessionId !== 'string' || !sessionId.trim()) {
      throw new DomainError('A "session_id" query parameter is required', 400);
    }
    const steps$ = this.agentStepBus.subscribe(channelKey(workflowId, env, sessionId));
    // One Observable, so the keepalive ticker stops the instant the stream ends or the
    // client disconnects.
    return new Observable<MessageEvent>((subscriber) => {
      const inner = steps$.subscribe({
        next: ({ seq, step }) => subscriber.next({ data: step, id: String(seq) }),
        error: (err) => subscriber.error(err),
        complete: () => subscriber.complete(),
      });
      const heartbeat = setInterval(
        () => subscriber.next({ type: 'ping', data: `${Date.now()}` }),
        HEARTBEAT_MS,
      );
      heartbeat.unref?.();
      return () => {
        clearInterval(heartbeat);
        inner.unsubscribe();
      };
    });
  }
}
