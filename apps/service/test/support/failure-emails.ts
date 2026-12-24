import { randomBytes, randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import type { Client } from 'pg';

import { FailureEmailSender } from '../../src/failure-emails/failure-email-sender';
import { FailureEmailsJob } from '../../src/failure-emails/failure-emails.job';
import { addMember, insertAccount, type Account } from './accounts';
import type { CaughtMail, MailCatcher } from './mail-catcher';
import { SSO_SECRET_KEY } from './sso-app';

/** A workflow in an environment, as its failed runs name them. */
export interface Flow {
  id: string;
  name: string;
  owner: string;
  org: string;
  environment: string;
}

export interface FailedRun {
  source?: string;
  status?: string;
  agoMs?: number;
  parent?: string;
  dryRun?: boolean;
  error?: string;
  /** It took no step, so the same event sent again starts it anew. */
  unstarted?: boolean;
}

const never = new AbortController().signal;

/** What the suites about these emails seed and read, over the app, the database and the mail server each has once it has booted. */
export function failureEmailFixtures(
  suite: () => { app: INestApplication; db: Client; catcher: MailCatcher },
) {
  const db = () => suite().db;
  const catcher = () => suite().catcher;
  const sender = () => suite().app.get(FailureEmailSender);
  const pass = () => suite().app.get(FailureEmailsJob).pass(never);
  const person = (label: string, opts: { vouched?: boolean; email?: string } = {}) =>
    insertAccount(db(), label, SSO_SECRET_KEY, opts);

  const environmentOf = async (org: string, name: string): Promise<string> => {
    const { rows } = await db().query<{ id: string }>(
      `INSERT INTO environments (org_id, name, is_prod) VALUES ($1, $2, $2 = 'production') RETURNING id`,
      [org, name],
    );
    return rows[0]!.id;
  };

  const teamOf = async (owner: Account, name = 'Acme'): Promise<string> => {
    const org = randomUUID();
    await db().query(
      `INSERT INTO organizations (id, name, is_personal, created_at, updated_at) VALUES ($1, $2, false, now(), now())`,
      [org, name],
    );
    await addMember(db(), org, owner.id, 'owner');
    return org;
  };

  const flowOf = async (maker: string, org: string, name = 'Send invoices'): Promise<Flow> => {
    const id = randomUUID();
    await db().query(
      `INSERT INTO workflows (id, name, user_id, org_id, created_at, updated_at) VALUES ($1, $2, $3, $4, now(), now())`,
      [id, name, maker, org],
    );
    const { rows } = await db().query<{ id: string }>(
      `SELECT id FROM environments WHERE org_id = $1 AND name = 'production'`,
      [org],
    );
    return {
      id,
      name,
      owner: maker,
      org,
      environment: rows[0]?.id ?? (await environmentOf(org, 'production')),
    };
  };

  const fail = async (flow: Flow, run: FailedRun = {}, times = 1): Promise<string[]> => {
    const ids: string[] = [];
    for (let i = 0; i < times; i++) {
      const runId = `run-${randomBytes(8).toString('hex')}`;
      await db().query(
        `WITH run AS (
           INSERT INTO runtime_runs (id, run_id, user_id, plan_id, status, error, started_at, finished_at, workflow_id, source,
                                     environment, environment_id, org_id, parent_run_id, dry_run)
           VALUES ($1, $2, $3, 'seeded', $4, $5, now() - make_interval(secs => $6), now() - make_interval(secs => $6), $7, $8,
                   'production', $9, $10, $11, $12)
           RETURNING id, status, started_at, finished_at)
         INSERT INTO runtime_run_steps (id, run_id, step_key, node_id, kind, status, started_at, finished_at)
         SELECT gen_random_uuid(), id, 'n1', 'n1', 'action', status, started_at, finished_at FROM run WHERE NOT $13`,
        [
          `${flow.owner}:${runId}`,
          runId,
          flow.owner,
          run.status ?? 'error',
          run.error ?? 'boom',
          (run.agoMs ?? 0) / 1000,
          flow.id,
          run.source ?? 'trigger',
          flow.environment,
          flow.org,
          run.parent ?? null,
          run.dryRun ?? false,
          run.unstarted ?? false,
        ],
      );
      ids.push(runId);
    }
    return ids;
  };

  // Moves everything these emails go by back in time, as if `ms` had passed.
  const later = async (ms: number): Promise<void> => {
    sender()['providerPausedUntil'] -= ms;
    sender()['answeredAt'] -= ms;
    const back = `make_interval(secs => ${ms / 1000})`;
    await db()
      .query(`UPDATE failure_alerts SET first_failed_at = first_failed_at - ${back}, last_failed_at = last_failed_at - ${back},
                           next_email_at = next_email_at - ${back}, trigger_ended_at = trigger_ended_at - ${back}`);
    await db()
      .query(`UPDATE failure_emails SET created_at = created_at - ${back}, tried_at = tried_at - ${back},
                           settled_at = settled_at - ${back}, first_failed_at = first_failed_at - ${back}, last_failed_at = last_failed_at - ${back}`);
    await db().query(`UPDATE refused_addresses SET refused_at = refused_at - ${back}`);
    await db().query(
      `UPDATE runtime_runs SET started_at = started_at - ${back}, finished_at = finished_at - ${back}`,
    );
  };

  const mailTo = (who: { email: string }): CaughtMail[] =>
    catcher().messages.filter((mail) => mail.to.includes(who.email));
  const subjectsTo = (who: { email: string }): string[] => mailTo(who).map((mail) => mail.subject);
  return { sender, pass, person, environmentOf, teamOf, flowOf, fail, later, mailTo, subjectsTo };
}
