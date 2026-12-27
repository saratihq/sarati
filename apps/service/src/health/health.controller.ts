import { Controller, Get, Inject, Logger, Res } from '@nestjs/common';
import type { Response } from 'express';
import type { Pool } from 'pg';

import { backupHealth } from '../backup/health';
import { errorMessage } from '../common/error-message';
import { PG_POOL } from '../database/database.module';

/** The readiness route, which the container's health check calls. */
export const READY_PATH = '/api/ready';

const BACKUP_ANSWERS = { ok: 200, failing: 503, off: 404 } as const;

/** Liveness (`/api/health`, no I/O), readiness (`/api/ready`, where a failed DB check gates 503), and whether the last nightly backup is recent and opens. */
@Controller()
export class HealthController {
  private readonly logger = new Logger(HealthController.name);

  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  @Get('api/health')
  health(): { status: string } {
    return { status: 'ok' };
  }

  @Get('api/health/backup')
  async backup(@Res() res: Response): Promise<void> {
    const status = await backupHealth();
    res.status(BACKUP_ANSWERS[status]).json({ status });
  }

  @Get(READY_PATH)
  async ready(@Res() res: Response): Promise<void> {
    let databaseOk = false;
    try {
      await this.pool.query('SELECT 1');
      databaseOk = true;
    } catch (err) {
      this.logger.warn(`Readiness DB check failed: ${errorMessage(err)}`);
    }

    res.status(databaseOk ? 200 : 503).json({
      status: databaseOk ? 'ready' : 'degraded',
      database: databaseOk,
    });
  }
}
