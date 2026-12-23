import {
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Req,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import type { Request } from 'express';

import { DomainError } from '../../common/domain-error';
import { AnswerShownOnce } from '../../common/idempotency.interceptor';
import { isIdShape } from '../../database/ids';
import { AuthGuard } from '../auth.guard';
import { assertRecentlyVerified } from '../reverification';
import { SessionOnly } from '../scope.decorator';
import type { IssuedSession } from './issued-session';
import { SessionCookieInterceptor } from './refresh-cookie';
import { sessionEnded, sessionPrincipal } from './session-principal';
import { type SessionListing, SessionStore } from './session-store';

/** Settings → Security → Where you're signed in: the caller's live sessions, each of which it can end. */
@Controller('api/account/sessions')
@UseGuards(AuthGuard)
@SessionOnly()
@UseInterceptors(SessionCookieInterceptor)
export class AccountSessionsController {
  constructor(private readonly sessions: SessionStore) {}

  @Get()
  list(@Req() req: Request): Promise<SessionListing[]> {
    const principal = sessionPrincipal(req);
    return this.sessions.list(principal.user.id, principal.sessionId);
  }

  /** Ending another device's session confirms it is you first; ending your own is signing out. */
  @HttpCode(204)
  @Delete(':id')
  async revoke(@Req() req: Request, @Param('id') id: string): Promise<void> {
    const principal = sessionPrincipal(req);
    if (id !== principal.sessionId) assertRecentlyVerified(principal);
    if (!isIdShape(id) || !(await this.sessions.revoke(principal.user.id, id, 'revoked'))) {
      throw new DomainError('That session has already ended.', 404, { code: 'session_not_found' });
    }
  }

  /** Ends every other device's session, and answers this one's under its new id. */
  @HttpCode(200)
  @AnswerShownOnce()
  @Post('revoke-others')
  async revokeOthers(@Req() req: Request): Promise<{ revoked: number } & IssuedSession> {
    const principal = sessionPrincipal(req);
    assertRecentlyVerified(principal);
    const others = await this.sessions.revokeOthers(principal.user.id, principal.sessionId);
    if (!others) throw sessionEnded();
    return { revoked: others.ended, ...others.kept };
  }
}
