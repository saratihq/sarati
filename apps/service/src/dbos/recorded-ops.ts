import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Pool } from 'pg';

import { errorMessage } from '../common/error-message';
import type { EnvConfig } from '../config/env.config';
import { systemDatabaseUrlOf } from './system-db-url';

/** Where one op of a durable run stands among those DBOS recorded, so that it can be read without the others. */
@Injectable()
export class RecordedOps implements OnModuleDestroy {
  private readonly logger = new Logger(RecordedOps.name);
  private pool: Pool | null = null;

  constructor(private readonly config: ConfigService<{ env: EnvConfig }, true>) {}

  /** The one place in a run's list of ops at which the op `name` stands, if it is there at all. */
  async placeOf(runId: string, name: string): Promise<{ limit: number; offset: number }> {
    const { rows } = await this.connection().query<{ before: number }>(
      `SELECT count(*)::int AS before FROM dbos.operation_outputs
        WHERE workflow_uuid = $1 AND function_id < (
          SELECT min(function_id) FROM dbos.operation_outputs WHERE workflow_uuid = $1 AND function_name = $2)`,
      [runId, name],
    );
    return { limit: 1, offset: rows[0]!.before };
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool?.end();
  }

  private connection(): Pool {
    if (!this.pool) {
      this.pool = new Pool({
        connectionString: systemDatabaseUrlOf(this.config.get('env', { infer: true })),
        max: 2,
        idleTimeoutMillis: 10_000,
        application_name: 'sarati-recorded-ops',
      });
      // An idle connection the database ends is dropped from the pool; heard here, it never ends the process.
      this.pool.on('error', (err) => this.logger.warn(`Lost a connection: ${errorMessage(err)}`));
    }
    return this.pool;
  }
}
