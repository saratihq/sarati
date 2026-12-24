import { randomUUID } from 'node:crypto';

import { Client } from 'pg';

import { insertAccount } from './support/accounts';
import { startMailCatcher, type MailCatcher } from './support/mail-catcher';
import { bootService, THIS_SERVICE, type ServiceProcess } from './support/service-process';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

/** The failure emails in a service of its own: their schedule, and what a boot that sends none leaves (child processes). */
describe('failure emails in the service (e2e)', () => {
  let databaseUrl = '';
  let db: Client;
  let catcher: MailCatcher;
  let service: ServiceProcess | undefined;

  const boot = async (env: Record<string, string>): Promise<ServiceProcess> => {
    service = await bootService({
      service: THIS_SERVICE,
      databaseUrl,
      env: {
        PGBOSS_ENABLED: 'true',
        SMTP_HOST: '127.0.0.1',
        SMTP_PORT: String(catcher.port),
        EMAIL_FROM: 'Sarati <no-reply@e2e.local>',
        ...env,
      },
    });
    return service;
  };

  beforeAll(async () => {
    databaseUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: databaseUrl });
    await db.connect();
    catcher = await startMailCatcher();
  });

  afterAll(async () => {
    await service?.crash();
    await db.end();
    await catcher.close();
  });

  it('are asked for every minute, one pass waiting at most and none repeated; a boot with FAILURE_EMAILS_PER_DAY=0 says so, forgets the counts and the emails, and keeps who turned them off', async () => {
    const first = await boot({});
    await first.logged(
      'A workflow whose triggered runs fail or whose trigger stops working is emailed about, at most 20 emails a day (FAILURE_EMAILS_PER_DAY)',
    );
    expect((await db.query(`SELECT cron FROM pgboss.schedule WHERE name = 'failure-emails'`)).rows).toEqual([
      { cron: '* * * * *' },
    ]);
    expect(
      (await db.query(`SELECT policy, retry_limit FROM pgboss.queue WHERE name = 'failure-emails'`)).rows,
    ).toEqual([{ policy: 'short', retry_limit: 0 }]);
    await first.terminate();

    const workflowId = randomUUID();
    const maker = await insertAccount(db, 'maker', 'unused');
    await db.query(
      `INSERT INTO workflows (id, name, user_id, org_id, created_at, updated_at) VALUES ($1, 'Seeded', $2, $3, now(), now())`,
      [workflowId, maker.id, maker.personalOrg],
    );
    await db.query(
      `WITH env AS (INSERT INTO environments (org_id, name) VALUES ($2, 'seeded') RETURNING id),
            alert AS (
              INSERT INTO failure_alerts (workflow_id, environment_id, failures, first_failed_at, last_failed_at, last_run_id, emails, next_email_at)
              SELECT $1, id, 1, now(), now(), 'gone', 1, now() + interval '1 day' FROM env RETURNING id)
       INSERT INTO failure_emails (alert_id, user_id, number, settled_at) SELECT id, $3, 1, now() FROM alert`,
      [workflowId, maker.personalOrg, maker.id],
    );
    await db.query(`INSERT INTO failure_email_opt_outs (user_id, workflow_id) VALUES ($1, $2)`, [
      maker.id,
      workflowId,
    ]);
    const kept = async (): Promise<number[]> =>
      Promise.all(
        ['failure_alerts', 'failure_emails', 'failure_email_opt_outs'].map(async (table) =>
          Number((await db.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`)).rows[0]!.n),
        ),
      );
    expect(await kept()).toEqual([1, 1, 1]);

    const second = await boot({ FAILURE_EMAILS_PER_DAY: '0' });
    await second.logged('No email is sent when a workflow fails');
    expect(await kept()).toEqual([0, 0, 1]);
  }, 120_000);
});
