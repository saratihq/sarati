import { Logger } from '@nestjs/common';
import { DBOS } from '@dbos-inc/dbos-sdk';
import { Pool } from 'pg';

import { errorMessage } from '../common/error-message';

/** Reads back what one op of a durable run recorded, without loading the others. */
export class RecordedOps {
  private readonly logger = new Logger(RecordedOps.name);
  private pool: Pool | null = null;

  constructor(private readonly systemUrl: string) {}

  /** What the op `name` of a run returned, as a replay reads it; null when none that ended well is recorded. */
  async returned(runId: string, name: string): Promise<{ value: unknown } | null> {
    const { rows } = await this.connection().query<{ before: number }>(
      `SELECT count(*)::int AS before FROM dbos.operation_outputs
        WHERE workflow_uuid = $1 AND function_id < (
          SELECT min(function_id) FROM dbos.operation_outputs WHERE workflow_uuid = $1 AND function_name = $2)`,
      [runId, name],
    );
    const [op] = (await DBOS.listWorkflowSteps(runId, { limit: 1, offset: rows[0]!.before })) ?? [];
    return op?.name === name && !op.error ? { value: op.output } : null;
  }

  async close(): Promise<void> {
    await this.pool?.end();
  }

  private connection(): Pool {
    if (!this.pool) {
      this.pool = new Pool({
        connectionString: this.systemUrl,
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
