import { Body, Controller, Get, Param, Post, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { IsArray, IsIn, IsString, IsUUID, ValidateIf } from 'class-validator';
import type { Request } from 'express';

import { AuthGuard } from '../auth/auth.guard';
import { requirePrincipal } from '../auth/principal';
import { Scope } from '../auth/scope.decorator';
import type { AgainOffer } from './offer';
import { RunAgainService } from './run-again.service';

class RunAgainDto {
  /** The version the offer named; null for a run of a draft. */
  @ValidateIf((_body, value) => value !== null)
  @IsUUID()
  version_id!: string | null;

  /** `failure`: from where the run stopped, with what it did taken over. `beginning`: every step runs again. */
  @IsIn(['failure', 'beginning'])
  from!: 'failure' | 'beginning';

  /** The `variables` the offer named for that version: with others changed by now nothing starts. */
  @IsArray()
  @IsString({ each: true })
  variables!: string[];
}

/** Running a failed run again; closed to the keys and agents of a team workspace. */
@Controller('api/runs')
@UseGuards(AuthGuard)
export class RunAgainController {
  constructor(private readonly again: RunAgainService) {}

  /** What running this run again would do, or why it can't be. */
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Scope('run:execute')
  @Get(':runId/again')
  offer(@Req() req: Request, @Param('runId') runId: string): Promise<AgainOffer> {
    return this.again.offer(runId, requirePrincipal(req));
  }

  /** Runs it again as a new run; 409 with that run's id where it was run again already. */
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Scope('run:execute')
  @Post(':runId/again')
  start(
    @Req() req: Request,
    @Param('runId') runId: string,
    @Body() { version_id, from, variables }: RunAgainDto,
  ): Promise<{ run_id: string }> {
    return this.again.start(runId, requirePrincipal(req), { versionId: version_id, from, variables });
  }
}
