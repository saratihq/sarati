import { Controller, Get, Req, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import type { Request } from 'express';
import type { DataSource } from 'typeorm';

import type { EnvConfig } from '../config/env.config';
import { AuthGuard } from './auth.guard';
import { requirePrincipal } from './principal';
import { LimitPerSession } from './request-limits';
import { TwoStepService } from './two-step/two-step.service';
import { providerLinksOf } from './ways-in';
import { Scope } from '../auth/scope.decorator';

/** Returns the caller's profile, provisioning the local row on first call. */
@Controller('api/auth')
@UseGuards(AuthGuard)
export class AuthController {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
    private readonly twoStep: TwoStepService,
  ) {}

  @Scope('workflow:read')
  @LimitPerSession()
  @Get('me')
  async me(@Req() req: Request): Promise<Record<string, unknown>> {
    const user = requirePrincipal(req).user;
    const env = this.config.get('env', { infer: true });
    return {
      user: { id: user.id, email: user.email, name: user.name },
      settings: {},
      email_verified: user.emailVerified,
      email_vouched: user.emailVouched && !user.emailVerified,
      sign_in: {
        password: Boolean(user.hashedPassword),
        providers: await providerLinksOf(this.dataSource.manager, env, user.id),
        two_step: await this.twoStep.status(user.id),
      },
    };
  }
}
