import { Body, Controller, Get, Param, Put, Req, UseGuards } from '@nestjs/common';
import { IsBoolean } from 'class-validator';
import type { Request } from 'express';

import { AuthGuard } from '../auth/auth.guard';
import { SessionOnly } from '../auth/scope.decorator';
import { sessionPrincipal } from '../auth/sessions/session-principal';
import {
  type FailureEmailSetting,
  FailureEmailSettingsService,
  type WorkflowFailureEmailSetting,
} from './failure-email-settings.service';

class SwitchDto {
  @IsBoolean()
  on!: boolean;
}

/** The signed-in person's own switches for the emails that say a workflow failed; a session only, never an API key. */
@Controller('api')
@UseGuards(AuthGuard)
@SessionOnly()
export class FailureEmailsController {
  constructor(private readonly settings: FailureEmailSettingsService) {}

  @Get('account/failure-emails')
  forAll(@Req() req: Request): Promise<FailureEmailSetting> {
    return this.settings.forAll(sessionPrincipal(req).user.id);
  }

  @Put('account/failure-emails')
  setForAll(@Req() req: Request, @Body() body: SwitchDto): Promise<FailureEmailSetting> {
    return this.settings.setForAll(sessionPrincipal(req).user.id, body.on);
  }

  @Get('workflows/:workflowId/failure-emails')
  forWorkflow(
    @Req() req: Request,
    @Param('workflowId') workflowId: string,
  ): Promise<WorkflowFailureEmailSetting> {
    return this.settings.forWorkflow(sessionPrincipal(req), workflowId);
  }

  @Put('workflows/:workflowId/failure-emails')
  setForWorkflow(
    @Req() req: Request,
    @Param('workflowId') workflowId: string,
    @Body() body: SwitchDto,
  ): Promise<WorkflowFailureEmailSetting> {
    return this.settings.setForWorkflow(sessionPrincipal(req), workflowId, body.on);
  }
}
