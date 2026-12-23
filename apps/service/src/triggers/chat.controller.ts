import { Body, Controller, HttpCode, Param, Post } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';

import { DomainError } from '../common/domain-error';
import { CapabilityPath } from '../common/request-log-redaction';
import { isIdShape } from '../database/ids';
import { CHAT_PREFIX } from './canvas/webhook-url';
import { TriggersService } from './triggers.service';

/**
 * The public SYNCHRONOUS chat intake — NO auth guard: the unguessable
 * per-`(workflow, env)` path is the capability token. Locked contract:
 * `POST /api/chat/:workflowId/:env` `{ chatInput, sessionId?, action? }` as JSON or form fields, or the
 * message as text → 200 `{ run_id, session_id, reply }`; 422 `{ run_id, detail }`, one fixed sentence, when
 * its run failed; 404 when the env has no live chat node.
 */
@Controller(CHAT_PREFIX)
export class ChatController {
  constructor(private readonly triggers: TriggersService) {}

  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @HttpCode(200)
  @CapabilityPath()
  @Post(':workflowId/:env')
  async fireChat(
    @Param('workflowId') workflowId: string,
    @Param('env') env: string,
    @Body() body: unknown,
  ): Promise<Record<string, unknown>> {
    if (!isIdShape(workflowId)) throw new DomainError('Chat workflow not found', 404);
    const { chatInput, sessionId, action } = parseChatBody(body);
    const reply = await this.triggers.fireWorkflowChat(workflowId, env, { chatInput, sessionId, action });
    return {
      run_id: reply.runId,
      session_id: reply.sessionId,
      reply: reply.reply,
    };
  }
}

function parseChatBody(body: unknown): { chatInput: string; sessionId?: string; action?: string } {
  const message: unknown = typeof body === 'string' ? { chatInput: body } : body;
  if (message === null || typeof message !== 'object' || Array.isArray(message)) {
    throw new DomainError(
      'Chat request body must be the message text, or an object with a "chatInput" string',
      400,
    );
  }
  const record = message as Record<string, unknown>;
  if (typeof record.chatInput !== 'string' || record.chatInput.length === 0) {
    throw new DomainError('Chat request needs a non-empty "chatInput" string', 400);
  }
  const sessionId = typeof record.sessionId === 'string' ? record.sessionId : undefined;
  const action = typeof record.action === 'string' ? record.action : undefined;
  return { chatInput: record.chatInput, sessionId, action };
}
