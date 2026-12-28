import type { EntityManager } from 'typeorm';

import { type Credential, recordCredentialsEnded } from '../auth/credential-events';
import { revokeSessions } from '../auth/sessions/session-rows';
import { rawMutate, rawMutateReturning, rawQuery } from '../database/raw-query';
import { sqlOver } from '../database/sql-port';
import { disconnectAgents } from '../mcp-auth/disconnect-agents';
import { endInterruptedRun } from '../runs/run-reaper.service';
import { lockRunRow, parkedStep } from '../runtime/run-recorder.service';
import { TIMER_TOPIC_SQL_PREFIX } from '../runtime/timer-wait';

/** What a run that was going when the copy was made says on its page. */
export const RESTORED_RUN_ERROR =
  'Sarati was restored from a copy made while this run was going. The run may have finished after that, so check before you start it again.';
/** Later than any run's start, whatever the clocks of the two servers say. */
const EVERY_START = new Date('9999-12-31T00:00:00Z');

/** An approval a restored run was waiting for, which nobody can give any more. */
export interface LostApproval {
  runId: string;
  workflowId: string | null;
  since: Date;
}

/** What the step "from now" ended, reset or deleted in a restored database. */
export interface FromNow {
  sessions: number;
  agents: number;
  keys: number;
  invites: number;
  runs: number;
  triggers: number;
  waitingEvents: number;
  approvals: LostApproval[];
}

/** Make the restored database in the folder `data` one that goes on from now, in the caller's transaction and with nothing else running: nobody is signed in, nothing that was going is taken up again, and no trigger fires for the time since the copy. Refuses any other database before it writes. */
export async function startFromNow(em: EntityManager, data: string): Promise<FromNow> {
  const [server] = await rawQuery<{ data_directory: string }>(em, 'SHOW data_directory');
  if (server?.data_directory !== data) throw new Error('this is not the database the restore made');
  const approvals = await openApprovals(em);
  const runs = await endRuns(em);
  await quietFailureEmails(em);
  await em.query('UPDATE instance_state SET unsettled_starts = 0');
  return {
    approvals,
    runs,
    triggers: await rawMutate(em, 'UPDATE runtime_trigger_activations SET materialized = NULL'),
    waitingEvents: await rawMutate(em, 'DELETE FROM trigger_waiting_events'),
    ...(await signOutEverything(em)),
  };
}

async function openApprovals(em: EntityManager): Promise<LostApproval[]> {
  return rawQuery<LostApproval>(
    em,
    `SELECT r.id AS "runId", r.workflow_id AS "workflowId", s.waiting_since AS since
       FROM runtime_run_steps s JOIN runtime_runs r ON r.id = s.run_id
      WHERE r.status = 'waiting' AND ${parkedStep('s')} AND s.claimed_at IS NULL
        AND NOT starts_with(s.waiting_topic, $1)
      ORDER BY s.waiting_since, s.id`,
    [TIMER_TOPIC_SQL_PREFIX],
  );
}

async function endRuns(em: EntityManager): Promise<number> {
  const going = await rawQuery<{ id: string }>(
    em,
    `SELECT id FROM runtime_runs WHERE status IN ('running', 'waiting') ORDER BY id`,
  );
  let ended = 0;
  for (const { id } of going) {
    await lockRunRow(em, id);
    ended += await endInterruptedRun(em, id, EVERY_START, RESTORED_RUN_ERROR);
  }
  return ended;
}

// The old server may have sent these already, and the runs just ended are no news to anybody.
async function quietFailureEmails(em: EntityManager): Promise<void> {
  await em.query(
    `UPDATE runtime_runs SET failure_counted = true WHERE status = 'error' AND NOT failure_counted`,
  );
  await em.query('UPDATE failure_emails SET settled_at = now() WHERE settled_at IS NULL');
  await em.query(
    `UPDATE failure_alerts SET next_email_at = GREATEST(next_email_at, now() + interval '1 day')`,
  );
}

async function signOutEverything(
  em: EntityManager,
): Promise<Pick<FromNow, 'sessions' | 'agents' | 'keys' | 'invites'>> {
  const sql = sqlOver(em);
  let sessions = 0;
  for (const { id } of await sql<{ id: string }>('SELECT id FROM users ORDER BY id')) {
    sessions += await revokeSessions(sql, id, 'operator');
  }
  const keys = await rawMutateReturning<Credential>(
    em,
    'UPDATE api_keys SET revoked_at = now() WHERE revoked_at IS NULL RETURNING id, user_id, org_id, name',
  );
  await recordCredentialsEnded(sql, 'api_key', keys, 'operator');
  const agents = await disconnectAgents(em, 'true', [], 'operator');
  const invites = await rawMutate(em, 'DELETE FROM org_invites WHERE accepted_at IS NULL');
  await em.query('DELETE FROM oidc_login_states');
  await em.query('DELETE FROM oauth_states');
  await em.query('DELETE FROM agent_oauth_requests');
  return { sessions, agents, keys: keys.length, invites };
}
