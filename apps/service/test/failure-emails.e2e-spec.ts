import { randomBytes, randomUUID } from 'node:crypto';

import { ConfigService } from '@nestjs/config';
import type { INestApplication } from '@nestjs/common';
import { Client } from 'pg';
import request from 'supertest';
import { DataSource } from 'typeorm';

import type { EnvConfig } from '../src/config/env.config';
import { FailureEmailSender } from '../src/failure-emails/failure-email-sender';
import { FailureEmailsJob } from '../src/failure-emails/failure-emails.job';
import { MailError, MailRecipientRefused, MailUnavailable } from '../src/mail/mail-errors';
import { Mailer } from '../src/mail/mailer';
import { FailedRunCounter, uncountedFailure } from '../src/runs/failed-run-counter';
import { RunRetentionService } from '../src/runs/run-retention.service';
import { RunsService } from '../src/runs/runs.service';
import { rearmUnstarted } from '../src/runtime/run-recorder.service';
import { AccountDeletionService } from '../src/accounts/account-deletion.service';
import { addMember, insertAccount, type Account } from './support/accounts';
import { insertApiKey } from './support/api-keys';
import { ir, irNode } from './support/golden-docs';
import { edgeOn } from './support/limits-fixture';
import { pause, waitingIn } from './support/lock-probes';
import {
  startMailCatcher,
  type CaughtMail,
  type MailCatcher,
  type MailCatcherOptions,
  type Refusal,
} from './support/mail-catcher';
import { CODE_SUBJECT, codeIn } from './support/sign-up';
import { bootSsoApp, FRONTEND_URL, snapshotEnv, SSO_SECRET_KEY } from './support/sso-app';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const HOUR = 3_600_000;
const never = new AbortController().signal;

/** A workflow in an environment, as its failed runs name them. */
interface Flow {
  id: string;
  name: string;
  owner: string;
  org: string;
  environment: string;
}

interface FailedRun {
  source?: string;
  status?: string;
  agoMs?: number;
  parent?: string;
  dryRun?: boolean;
  error?: string;
  /** It took no step, so the same event sent again starts it anew. */
  unstarted?: boolean;
}

const codeStep = (code: string) => ({
  ...irNode('charge', 'orchestr:code', { language: 'js', code }),
  name: 'Create invoice',
});

/** The emails that say a workflow failed, against real Postgres and a real SMTP server on this machine; the job's pass is called, since pg-boss is off here. */
describe('failure emails (e2e)', () => {
  const restoreEnv = snapshotEnv();
  let app: INestApplication;
  let db: Client;
  let catcher: MailCatcher;
  let env: EnvConfig;
  const refused = new Map<string, Refusal>();
  const unwanted = new Map<string, Refusal>();
  const silent = new Set<string>();

  const http = () => request(app.getHttpServer());
  const pass = () => app.get(FailureEmailsJob).pass(never);
  const sender = () => app.get(FailureEmailSender);
  const count = () => app.get(FailedRunCounter).count(never, 10_000);
  const person = (label: string, opts: { vouched?: boolean; email?: string } = {}) =>
    insertAccount(db, label, SSO_SECRET_KEY, opts);

  const environmentOf = async (org: string, name: string): Promise<string> => {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO environments (org_id, name, is_prod) VALUES ($1, $2, $2 = 'production') RETURNING id`,
      [org, name],
    );
    return rows[0]!.id;
  };

  const teamOf = async (owner: Account, name = 'Acme'): Promise<string> => {
    const org = randomUUID();
    await db.query(
      `INSERT INTO organizations (id, name, is_personal, created_at, updated_at) VALUES ($1, $2, false, now(), now())`,
      [org, name],
    );
    await addMember(db, org, owner.id, 'owner');
    return org;
  };

  const flowOf = async (maker: string, org: string, name = 'Send invoices'): Promise<Flow> => {
    const id = randomUUID();
    await db.query(
      `INSERT INTO workflows (id, name, user_id, org_id, created_at, updated_at) VALUES ($1, $2, $3, $4, now(), now())`,
      [id, name, maker, org],
    );
    const { rows } = await db.query<{ id: string }>(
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
      await db.query(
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
    await db.query(`UPDATE failure_alerts SET first_failed_at = first_failed_at - ${back}, last_failed_at = last_failed_at - ${back},
                           next_email_at = next_email_at - ${back}`);
    await db.query(`UPDATE failure_emails SET created_at = created_at - ${back}, tried_at = tried_at - ${back},
                           settled_at = settled_at - ${back}, first_failed_at = first_failed_at - ${back}, last_failed_at = last_failed_at - ${back}`);
    await db.query(`UPDATE refused_addresses SET refused_at = refused_at - ${back}`);
    await db.query(
      `UPDATE runtime_runs SET started_at = started_at - ${back}, finished_at = finished_at - ${back}`,
    );
  };

  const mailTo = (who: { email: string }): CaughtMail[] =>
    catcher.messages.filter((mail) => mail.to.includes(who.email));
  const subjectsTo = (who: { email: string }): string[] => mailTo(who).map((mail) => mail.subject);
  const alertOf = async (flow: Flow) =>
    (
      await db.query<{ failures: number; emails: number; last_run_id: string }>(
        `SELECT failures, emails, last_run_id FROM failure_alerts WHERE workflow_id = $1`,
        [flow.id],
      )
    ).rows[0] ?? null;
  const emailRows = async (who: Account) =>
    (
      await db.query<{ id: string; tries: number; settled: boolean; failures: number | null }>(
        `SELECT id, tries, settled_at IS NOT NULL AS settled, failures FROM failure_emails WHERE user_id = $1 ORDER BY created_at, id`,
        [who.id],
      )
    ).rows;

  // Runs `during`, given how often the provider was asked, with every message failing there before any is taken.
  const whileDown = async (during: (asked: () => number) => Promise<void>): Promise<void> => {
    const deliver = jest
      .spyOn(app.get(Mailer)['transport']!, 'deliver')
      .mockRejectedValue(new MailUnavailable('the server refused this login', true));
    try {
      await during(() => deliver.mock.calls.length);
    } finally {
      deliver.mockRestore();
    }
  };

  const marked = async (who: Account): Promise<boolean> =>
    (await db.query(`SELECT 1 FROM refused_addresses WHERE user_id = $1`, [who.id])).rowCount === 1;

  const team = async () => {
    const [owner, second, maker] = [await person('owner'), await person('second'), await person('maker')];
    const org = await teamOf(owner);
    await addMember(db, org, second.id, 'owner');
    await addMember(db, org, maker.id, 'member');
    return { owner, second, maker, org, flow: await flowOf(maker.id, org) };
  };

  const MINUTE = 60_000;
  type Outage = MailCatcherOptions | 'closed' | MailError;
  // Points the service at a server that behaves so for `during`, or meets `behaviour` in its place where a real one takes too long; what it was handed all the same.
  const against = async (behaviour: Outage, during: () => Promise<void>): Promise<CaughtMail[]> => {
    if (behaviour instanceof MailError) {
      const spy = jest.spyOn(app.get(Mailer)['transport']!, 'deliver').mockRejectedValue(behaviour);
      await during().finally(() => spy.mockRestore());
      return [];
    }
    const { config } = app.get(Mailer)['transport'] as unknown as { config: { port: number } };
    const broken = await startMailCatcher(behaviour === 'closed' ? {} : behaviour);
    const { port } = config;
    config.port = broken.port;
    if (behaviour === 'closed') await broken.close();
    try {
      await during();
    } finally {
      config.port = port;
      if (behaviour !== 'closed') await broken.close();
    }
    return broken.messages;
  };
  const every = async (step: number, minutes: number, until = () => false): Promise<number> => {
    for (let passed = 0; passed <= minutes; passed += step) {
      await pass();
      if (until()) return passed;
      await later(step * MINUTE + 1_000);
    }
    return Infinity;
  };
  const everyFiveMinutes = (minutes: number, until?: () => boolean): Promise<number> =>
    every(5, minutes, until);
  const refusing = (code: number, message: string): MailCatcherOptions => ({
    refuseRecipient: () => ({ code, message }),
  });

  // Deploys a webhook and one step, calls it, and waits for the run to fail there.
  const failForReal = async (maker: Account, step: ReturnType<typeof codeStep>, name: string) => {
    const deployed = await http()
      .post('/api/deploy')
      .set('Authorization', `Bearer ${maker.session}`)
      .set('X-Org-Id', maker.personalOrg)
      .send({
        workflow_json: {
          ...ir([irNode('trigger', 'orchestr:webhook', {}), step], [edgeOn('trigger', 'charge')]),
          name,
        },
      })
      .expect(201);
    const workflowId = deployed.body.workflow_id as string;
    const fired = await http()
      .post(`/api/hooks/${workflowId}/production`)
      .send({ secret: 'MARKED-PAYLOAD' })
      .expect(202);
    let error = '';
    for (let i = 0; i < 400 && !error; i++) {
      const { rows } = await db.query<{ error: string }>(
        `SELECT error FROM runtime_runs WHERE workflow_id = $1 AND status = 'error' AND finished_at IS NOT NULL`,
        [workflowId],
      );
      error = rows[0]?.error ?? '';
      if (!error) await pause(25);
    }
    return { workflowId, runId: fired.body.run_id as string, error };
  };

  beforeAll(async () => {
    const url = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: url });
    await db.connect();
    catcher = await startMailCatcher({
      refuseRecipient: (address) => refused.get(address) ?? null,
      refuseMessage: (address) => unwanted.get(address) ?? null,
      losesAnswer: (address) => silent.has(address),
    });
    app = await bootSsoApp(url, {
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(catcher.port),
      EMAIL_FROM: 'Sarati <no-reply@e2e.local>',
    });
    env = app.get<ConfigService<{ env: EnvConfig }, true>>(ConfigService).get('env', { infer: true });
    env.pgBossEnabled = true;
  }, 60_000);

  beforeEach(async () => {
    await db.query(`DELETE FROM failure_emails`);
    await db.query(`DELETE FROM failure_alerts`);
    await db.query(`DELETE FROM refused_addresses`);
    sender()['providerPausedUntil'] = 0;
    sender()['answeredAt'] = 0;
    await db.query(`UPDATE runtime_runs SET failure_counted = true`);
    catcher.messages.length = 0;
    refused.clear();
    unwanted.clear();
    silent.clear();
    env.failureEmailsPerDay = 20;
    env.runHistoryMaxAgeHours = 336;
  });

  afterAll(async () => {
    await app.close();
    await db.end();
    await catcher.close();
    restoreEnv();
    process.env.DATABASE_URL = ADMIN_URL;
  });

  it('a run a webhook started that fails for real emails its maker once: the workflow, the environment, the step and the run, and never the error or what the run was given', async () => {
    const maker = await person('real');
    const { workflowId, runId, error } = await failForReal(
      maker,
      codeStep("throw new Error('MARKED-ERROR ' + JSON.stringify(trigger))"),
      'Send invoices',
    );
    expect(error).toMatch(/MARKED-ERROR.*MARKED-PAYLOAD/);

    await pass();
    await pass();

    expect(subjectsTo(maker)).toEqual(['“Send invoices” failed in production']);
    const [mail] = mailTo(maker);
    expect(mail!.text).toMatch(/It happened on \w+ \d+ \w+, \d\d:\d\d UTC, at the step “Create invoice”\./);
    expect(mail!.text).toContain(
      `See the failed run: ${FRONTEND_URL}/workflows/${workflowId}/runs?run=${runId}`,
    );
    expect(mail!.text).toContain(
      `Turn off emails about this workflow: ${FRONTEND_URL}/workflows/${workflowId}/runs?focus=failure-emails`,
    );
    expect(mail!.text).toContain(
      'You get this email because you made the workflow. It comes at most once a day.',
    );
    expect(mail!.html).toContain(`href="${FRONTEND_URL}/workflows/${workflowId}/runs?focus=failure-emails"`);
    expect(`${mail!.subject}${mail!.text}${mail!.html}`).not.toMatch(/MARKED/);
    expect(await alertOf({ id: workflowId } as Flow)).toMatchObject({ failures: 1, emails: 1 });
  }, 60_000);

  it('counts a failed run a trigger or a webhook started, and no other: not one a person, a key, an agent, a test or another run started, nor a dry run, nor one that did not fail', async () => {
    const maker = await person('which');
    const flow = await flowOf(maker.id, maker.personalOrg);
    for (const source of ['manual', 'api', 'mcp', 'review_test', 'sub_workflow'])
      await fail(flow, { source });
    for (const status of ['completed', 'cancelled', 'running', 'waiting']) await fail(flow, { status });
    await fail(flow, { dryRun: true });
    const [root] = await fail(flow, { source: 'manual' });
    await fail(flow, { parent: `${maker.id}:${root}` });
    await pass();
    expect(await alertOf(flow)).toBeNull();

    await fail(flow);
    const [last] = await fail(flow, { source: 'webhook' });
    await count();
    expect(await alertOf(flow)).toEqual({ failures: 2, emails: 0, last_run_id: `${maker.id}:${last}` });
  });

  it('a run that took no step counts once ten minutes passed without its event being sent again, and one begun anew counts by how that ends', async () => {
    const maker = await person('anew');
    const silentOne = await flowOf(maker.id, maker.personalOrg, 'Never again');
    await fail(silentOne, { unstarted: true });
    await pass();
    expect([await alertOf(silentOne), mailTo(maker)]).toEqual([null, []]);
    await later(10 * 60_000);
    await pass();
    expect(subjectsTo(maker)).toEqual(['“Never again” failed in production']);

    const runs = app.get(RunsService);
    const code = (text: string) => ({
      ...ir([irNode('trigger', 'orchestr:webhook', {}), codeStep(text)], [edgeOn('trigger', 'charge')]),
      name: 'Anew',
    });
    const loop = { ...code('return 1'), edges: [edgeOn('trigger', 'charge'), edgeOn('charge', 'charge')] };
    const [heals, fails] = [
      await flowOf(maker.id, maker.personalOrg, 'Heals'),
      await flowOf(maker.id, maker.personalOrg, 'Fails'),
    ];
    const deliver = (flow: Flow, runId: string, doc: unknown) =>
      runs
        .startIr(doc as Parameters<RunsService['startIr']>[0], {
          externalUserId: maker.id,
          runId,
          initialScope: { trigger: {} },
          startedBy: null,
          workflowId: flow.id,
          source: 'webhook',
          environment: 'production',
          environmentId: flow.environment,
          orgId: flow.org,
          activeOrgId: flow.org,
        })
        .then((run) => run.outcome());
    for (const [flow, runId] of [
      [heals, 'heals'],
      [fails, 'fails'],
    ] as const) {
      await expect(deliver(flow, runId, loop)).rejects.toThrow(/^Workflow can't run: /);
      // As if it had been counted before its event came again.
      await db.query(`UPDATE runtime_runs SET failure_counted = true WHERE run_id = $1`, [runId]);
    }
    await expect(deliver(heals, 'heals', code('return 1'))).resolves.toMatchObject({
      outputs: { charge: 1 },
    });
    await expect(deliver(fails, 'fails', code("throw new Error('no')"))).rejects.toThrow();
    await pass();
    expect(await alertOf(heals)).toBeNull();
    expect(await alertOf(fails)).toMatchObject({ failures: 1, last_run_id: `${maker.id}:fails` });
    await later(HOUR);
    await pass();
    expect(subjectsTo(maker).slice(1)).toEqual(['“Fails” failed in production']);

    const [again] = await fail(heals, { unstarted: true });
    await db.query(`UPDATE runtime_runs SET failure_counted = true WHERE run_id = $1`, [again]);
    const anew = await rearmUnstarted(app.get(DataSource).manager, `${maker.id}:${again}`, null, {
      workflowId: heals.id,
      environmentId: heals.environment,
    });
    const { rows } = await db.query(`SELECT status, failure_counted FROM runtime_runs WHERE run_id = $1`, [
      again,
    ]);
    expect([anew, rows]).toEqual([true, [{ status: 'running', failure_counted: false }]]);
  }, 60_000);

  it('counts each failure once, however many counts run at once, from the index alone', async () => {
    const maker = await person('once');
    const flow = await flowOf(maker.id, maker.personalOrg);
    await fail(flow, {}, 1_200);
    await Promise.all([count(), count(), count(), count()]);
    await count();
    expect(await alertOf(flow)).toMatchObject({ failures: 1_200 });
    const { rows } = await db.query<{ 'QUERY PLAN': string }>(
      `EXPLAIN SELECT r.id FROM runtime_runs r WHERE ${uncountedFailure('r')} ORDER BY r.finished_at, r.id LIMIT 1000`,
    );
    expect(rows.map((row) => row['QUERY PLAN']).join('\n')).toContain('ix_runtime_runs_failures_uncounted');
  }, 60_000);

  it('a workflow being deleted holds up neither the count of the others nor its own delete, and the delete takes its count along', async () => {
    const maker = await person('deleting');
    const [going, staying] = [
      await flowOf(maker.id, maker.personalOrg, 'Going'),
      await flowOf(maker.id, maker.personalOrg, 'Staying'),
    ];
    await fail(going);
    await count();
    await fail(going);
    await fail(staying);
    const deleter = new Client({ connectionString: process.env.DATABASE_URL });
    await deleter.connect();
    try {
      await deleter.query('BEGIN');
      await deleter.query(`SELECT id FROM workflows WHERE id = $1 FOR UPDATE`, [going.id]);
      await count();
      expect([await alertOf(going), await alertOf(staying)]).toMatchObject([
        { failures: 1 },
        { failures: 1 },
      ]);
      await deleter.query(`DELETE FROM workflows WHERE id = $1`, [going.id]);
      await deleter.query('COMMIT');
    } finally {
      await deleter.end();
    }
    await pass();
    expect(await alertOf(going)).toBeNull();
    expect(subjectsTo(maker)).toEqual(['“Staying” failed in production']);
  });

  it('says it once a day for each workflow and environment, only when it failed again, once a week after the third, and as a first again after a week without failing', async () => {
    const maker = await person('pace');
    const flow = await flowOf(maker.id, maker.personalOrg);
    const pilot: Flow = { ...flow, environment: await environmentOf(flow.org, 'pilot') };
    await fail(flow);
    await fail(pilot);
    await pass();
    expect(subjectsTo(maker).sort()).toEqual([
      '“Send invoices” failed in pilot',
      '“Send invoices” failed in production',
    ]);

    await fail(flow, {}, 3);
    await pass();
    await later(23 * HOUR);
    await pass();
    expect(mailTo(maker)).toHaveLength(2);
    await later(HOUR + 60_000);
    // The one failure in pilot was told, so its day passing says nothing new.
    await fail(flow);
    await pass();
    expect(subjectsTo(maker).slice(2)).toEqual(['“Send invoices” failed 5 times in production']);
    expect(mailTo(maker)[2]!.text).toMatch(/The first time was .+ UTC\. The last was .+ UTC\./);
    expect(mailTo(maker)[2]!.text).not.toContain('once a week');

    await later(24 * HOUR + 60_000);
    await fail(flow);
    await pass();
    expect(subjectsTo(maker).slice(3)).toEqual(['“Send invoices” failed 6 times in production']);
    expect(mailTo(maker)[3]!.text).toContain("While it keeps failing, we'll email you once a week.");
    expect(mailTo(maker)[3]!.text).not.toContain('at most once a day');

    for (let day = 1; day < 7; day++) {
      await later(24 * HOUR);
      await fail(flow);
      await pass();
    }
    expect(mailTo(maker)).toHaveLength(4);
    await later(24 * HOUR + 60_000);
    await fail(flow);
    await pass();
    expect(subjectsTo(maker).slice(4)).toEqual(['“Send invoices” failed 13 times in production']);

    await later(7 * 24 * HOUR + 60_000);
    await fail(flow);
    await pass();
    expect(subjectsTo(maker).slice(5)).toEqual(['“Send invoices” failed in production']);
    expect(await alertOf(flow)).toMatchObject({ failures: 1, emails: 1 });
  }, 60_000);

  it('counts a failure more than a day old and never emails about it alone, and forgets one more than a week old', async () => {
    const maker = await person('old');
    const flow = await flowOf(maker.id, maker.personalOrg);
    await fail(flow, { agoMs: 8 * 24 * HOUR }, 4);
    await fail(flow, { agoMs: 25 * HOUR }, 2);
    await pass();
    expect(await alertOf(flow)).toMatchObject({ failures: 2, emails: 0 });
    expect(mailTo(maker)).toEqual([]);
    const { rows } = await db.query(
      `SELECT count(*)::int AS left FROM runtime_runs WHERE workflow_id = $1 AND NOT failure_counted`,
      [flow.id],
    );
    expect(rows).toEqual([{ left: 0 }]);
    await fail(flow);
    await pass();
    expect(subjectsTo(maker)).toEqual(['“Send invoices” failed 3 times in production']);
    await later(7 * 24 * HOUR + 60_000);
    await count();
    expect(await alertOf(flow)).toBeNull();
  });

  describe('who gets it', () => {
    it("goes to the maker alone; to every owner, told why, once the maker has left or their address isn't theirs", async () => {
      const { owner, second, maker, org, flow } = await team();
      await fail(flow);
      await pass();
      expect([mailTo(maker), mailTo(owner), mailTo(second)].map((mails) => mails.length)).toEqual([1, 0, 0]);

      await db.query(`DELETE FROM org_members WHERE org_id = $1 AND user_id = $2`, [org, maker.id]);
      await later(24 * HOUR + 60_000);
      await fail(flow);
      await pass();
      expect([mailTo(maker), mailTo(owner), mailTo(second)].map((mails) => mails.length)).toEqual([1, 1, 1]);
      expect(mailTo(owner)[0]!.text).toContain(
        "You get this email because you're an owner of “Acme”, and whoever made this workflow can't be emailed. It comes at most once a day.",
      );

      const other = await team();
      await db.query(`UPDATE users SET email_verified = false WHERE id = $1`, [other.maker.id]);
      await fail(other.flow);
      await pass();
      expect([other.maker, other.owner, other.second].map((who) => mailTo(who).length)).toEqual([0, 1, 1]);
    });

    it('goes to three owners at most, those told longest ago first', async () => {
      const { owner, second, maker, org, flow } = await team();
      const more = await Promise.all(Array.from({ length: 5 }, (_, i) => person(`owner-${i}`)));
      for (const who of more) await addMember(db, org, who.id, 'owner');
      await db.query(`DELETE FROM org_members WHERE org_id = $1 AND user_id = $2`, [org, maker.id]);
      const owners = [owner, second, ...more];
      const told = () => owners.map((who) => mailTo(who).length);
      const total = () => told().reduce((sum, n) => sum + n, 0);
      await fail(flow);
      await pass();
      expect([total(), Math.max(...told())]).toEqual([3, 1]);
      await later(24 * HOUR + 60_000);
      await fail(flow);
      await pass();
      expect([total(), Math.max(...told())]).toEqual([6, 1]);
      await later(24 * HOUR + 60_000);
      await fail(flow);
      await pass();
      expect([total(), Math.min(...told()), Math.max(...told())]).toEqual([9, 1, 2]);
    });

    it("goes to the owners at once when the maker's address is refused for good, and to the maker again once that address changes or a code emailed there is entered", async () => {
      const { owner, second, maker, org, flow } = await team();
      const gone = { code: 550, message: '5.1.1 No such user' };
      const received = () =>
        [maker, owner, second].map(
          (who) => subjectsTo(who).filter((subject) => / failed /.test(subject)).length,
        );
      const toldRefused = async (who: Account): Promise<boolean> =>
        (
          await http()
            .get('/api/account/failure-emails')
            .set('Authorization', `Bearer ${who.session}`)
            .expect(200)
        ).body.address_refused as boolean;
      const again = async () => {
        await later(24 * HOUR + 60_000);
        await fail(flow);
        await pass();
      };
      refused.set(maker.email, gone);
      await fail(flow);
      await pass();
      expect(received()).toEqual([0, 1, 1]);
      expect(subjectsTo(owner)).toEqual(['“Send invoices” failed in production']);
      expect(await alertOf(flow)).toMatchObject({ failures: 1, emails: 1 });
      expect([await toldRefused(maker), await toldRefused(owner)]).toEqual([true, false]);
      await pass();
      expect(received()).toEqual([0, 1, 1]);
      refused.clear();
      await again();
      expect(received()).toEqual([0, 2, 2]);

      const reset = await http()
        .post('/api/auth/local/password-reset')
        .send({ email: maker.email })
        .expect(202);
      const code = codeIn(await catcher.to(maker.email, CODE_SUBJECT));
      await http()
        .post('/api/auth/local/password-reset/complete')
        .send({
          challenge_id: (reset.body as { challenge_id: string }).challenge_id,
          code,
          new_password: 'a-passphrase-nobody-guessed-yet',
        })
        .expect(200);
      await again();
      expect(received()).toEqual([1, 2, 2]);

      const other = await flowOf(maker.id, org, 'Other');
      refused.set(maker.email, gone);
      await fail(other);
      await pass();
      expect(received()).toEqual([1, 3, 3]);
      await db.query(`UPDATE users SET email = 'moved-' || email WHERE id = $1`, [maker.id]);
      await fail(await flowOf(maker.id, org, 'Third'));
      await pass();
      expect(subjectsTo({ email: `moved-${maker.email}` })).toEqual(['“Third” failed in production']);

      await db.query(`UPDATE users SET email = $2 WHERE id = $1`, [maker.id, maker.email]);
      const quiet = await flowOf(maker.id, org, 'Quiet');
      await db.query(`INSERT INTO failure_email_opt_outs (user_id, workflow_id) VALUES ($1, $2)`, [
        maker.id,
        quiet.id,
      ]);
      await fail(quiet);
      await pass();
      expect(subjectsTo(owner)).not.toContain('“Quiet” failed in production');
    }, 60_000);

    it('a message refused for what it holds says nothing of the address: the owners are asked, and the maker again next time', async () => {
      const { owner, second, maker, flow } = await team();
      const received = () => [maker, owner, second].map((who) => mailTo(who).length);
      const refusal = new MailRecipientRefused('the mail server refused the message (554 5.6.0)');
      const spy = jest.spyOn(app.get(Mailer)['transport']!, 'deliver').mockRejectedValueOnce(refusal);
      await fail(flow);
      await pass();
      spy.mockRestore();
      expect(received()).toEqual([0, 1, 1]);
      expect(await emailRows(maker)).toMatchObject([{ tries: 0, settled: true }]);
      expect(await marked(maker)).toBe(false);
      await later(24 * HOUR + 60_000);
      await fail(flow);
      await pass();
      expect(received()).toEqual([1, 1, 1]);
    });

    it('a refused address is still asked, once a day, where there is nobody else', async () => {
      const maker = await person('alone');
      const flow = await flowOf(maker.id, maker.personalOrg);
      refused.set(maker.email, { code: 550, message: '5.1.1 No such user' });
      await fail(flow);
      await pass();
      await pass();
      expect(await emailRows(maker)).toMatchObject([{ tries: 0, settled: true }]);
      refused.clear();
      await later(24 * HOUR + 60_000);
      await fail(flow);
      await pass();
      expect(mailTo(maker)).toHaveLength(1);
      expect(await marked(maker)).toBe(false);
    });

    it('goes to nobody when the maker turned it off, for this workflow or for all: the owners are not asked instead', async () => {
      for (const path of [(id: string) => `workflows/${id}/failure-emails`, () => 'account/failure-emails']) {
        const { owner, maker, org, flow } = await team();
        await http()
          .put(`/api/${path(flow.id)}`)
          .set('Authorization', `Bearer ${maker.session}`)
          .send({ on: false })
          .expect(200);
        const other = await flowOf(maker.id, org, 'Other');
        await fail(flow);
        await fail(other);
        await pass();
        expect(mailTo(owner)).toEqual([]);
        expect(subjectsTo(maker)).toEqual(
          path(flow.id).startsWith('w') ? ['“Other” failed in production'] : [],
        );
      }
    });

    it.each([
      [
        'left',
        (maker: Account, org: string) =>
          db.query(`DELETE FROM org_members WHERE org_id = $1 AND user_id = $2`, [org, maker.id]),
      ],
      [
        'turned them off',
        (maker: Account) =>
          http()
            .put('/api/account/failure-emails')
            .set('Authorization', `Bearer ${maker.session}`)
            .send({ on: false })
            .expect(200),
      ],
    ])(
      'asks again as it sends, so an email claimed before its reader %s goes to nobody',
      async (_what, meanwhile) => {
        const { maker, org, flow } = await team();
        await fail(flow);
        const provider = jest.spyOn(app.get(Mailer), 'pause', 'get');
        provider.mockReturnValueOnce(null).mockReturnValue({ reason: 'unavailable', until: new Date() });
        await pass();
        provider.mockRestore();
        expect(await emailRows(maker)).toMatchObject([{ tries: 0, settled: false }]);
        await meanwhile(maker, org);
        await pass();
        expect(mailTo(maker)).toEqual([]);
        expect(await emailRows(maker)).toMatchObject([{ tries: 0, settled: true }]);
      },
    );

    it('a maker whose address is refused and who turned it off keeps the owners out of it', async () => {
      const { owner, second, maker, flow } = await team();
      refused.set(maker.email, { code: 550, message: '5.1.1 No such user' });
      await fail(flow);
      await pass();
      const told = () => mailTo(owner).length + mailTo(second).length;
      expect(told()).toBe(2);
      await db.query(`INSERT INTO failure_email_opt_outs (user_id) VALUES ($1)`, [maker.id]);
      await later(24 * HOUR + 60_000);
      await fail(flow);
      await pass();
      expect(told()).toBe(2);
    });

    it('a maker who turns it off during an outage and on again after it still gets it, and no owner in their place', async () => {
      const { owner, second, maker, flow } = await team();
      await fail(flow);
      await whileDown(async () => {
        await pass();
        await db.query(`INSERT INTO failure_email_opt_outs (user_id) VALUES ($1)`, [maker.id]);
      });
      await later(6 * 60_000);
      await pass();
      await db.query(`DELETE FROM failure_email_opt_outs WHERE user_id = $1`, [maker.id]);
      await later(61 * 60_000);
      await pass();
      expect([maker, owner, second].map((who) => mailTo(who).length)).toEqual([1, 0, 0]);
    });

    it('an owner told late, once another turned it off during an outage, is told once', async () => {
      const { owner, second, maker, org, flow } = await team();
      await db.query(`DELETE FROM org_members WHERE org_id = $1 AND user_id = $2`, [org, maker.id]);
      const down = jest
        .spyOn(app.get(Mailer)['transport']!, 'deliver')
        .mockRejectedValue(new MailUnavailable('nothing listens', true));
      await fail(flow);
      await pass();
      await db.query(`INSERT INTO failure_email_opt_outs (user_id) VALUES ($1)`, [second.id]);
      for (let i = 0; i < 3; i++) {
        await later(6 * 60_000);
        await pass();
      }
      down.mockRestore();
      await later(6 * 60_000);
      await pass();
      expect([mailTo(owner).length, mailTo(second).length]).toEqual([1, 0]);
    });

    it('an owner who turns it off while the others are being told starts no second email to them', async () => {
      const { owner, second, maker, org, flow } = await team();
      await db.query(`DELETE FROM org_members WHERE org_id = $1 AND user_id = $2`, [org, maker.id]);
      const transport = app.get(Mailer)['transport']!;
      const deliver = transport.deliver.bind(transport);
      const spy = jest.spyOn(transport, 'deliver').mockImplementationOnce(async (mail) => {
        const other = mail.to === owner.email ? second : owner;
        await db.query(`INSERT INTO failure_email_opt_outs (user_id) VALUES ($1)`, [other.id]);
        return deliver(mail);
      });
      await fail(flow);
      await pass();
      spy.mockRestore();
      await fail(flow);
      await pass();
      expect(mailTo(owner).length + mailTo(second).length).toBe(1);
    });

    it("a deleted account is sent nothing and keeps no row of these, while the day's emails it had still count", async () => {
      const maker = await person('erased');
      const flow = await flowOf(maker.id, maker.personalOrg);
      await fail(flow);
      await pass();
      await http()
        .put('/api/account/failure-emails')
        .set('Authorization', `Bearer ${maker.session}`)
        .send({ on: false })
        .expect(200);
      await db.query(`INSERT INTO refused_addresses (user_id, address_hash) VALUES ($1, 'x')`, [maker.id]);
      const deletion = app.get(AccountDeletionService);
      await deletion.mark(maker.id);
      await deletion.finish(maker.id);
      const { rows } = await db.query(
        `SELECT (SELECT count(*)::int FROM failure_emails WHERE user_id = $1) AS emails,
                (SELECT count(*)::int FROM failure_email_opt_outs WHERE user_id = $1) AS switches,
                (SELECT count(*)::int FROM refused_addresses WHERE user_id = $1) AS refused,
                (SELECT count(*)::int FROM failure_emails) AS counted`,
        [maker.id],
      );
      expect(rows).toEqual([{ emails: 0, switches: 0, refused: 0, counted: 1 }]);
      await later(24 * HOUR + 60_000);
      await pass();
      expect((await db.query(`SELECT 1 FROM failure_emails`)).rowCount).toBe(0);
    });
  });

  describe('its limits', () => {
    it('sends one person five in 24 hours, whatever else of theirs fails, and the others get theirs', async () => {
      const [busy, other] = [await person('busy'), await person('other')];
      for (let i = 0; i < 7; i++) await fail(await flowOf(busy.id, busy.personalOrg, `Flow ${i}`));
      await fail(await flowOf(other.id, other.personalOrg, 'Mine'));
      await pass();
      expect([mailTo(busy).length, mailTo(other).length]).toEqual([5, 1]);
      await later(23 * HOUR);
      await pass();
      expect(mailTo(busy)).toHaveLength(5);
    });

    it('sends this instance FAILURE_EMAILS_PER_DAY in 24 hours, first failures before repeats, and says once a day how many it holds back', async () => {
      env.failureEmailsPerDay = 3;
      const repeats = [await person('repeat-a'), await person('repeat-b')];
      const flows = await Promise.all(repeats.map((who) => flowOf(who.id, who.personalOrg, 'Repeats')));
      for (const flow of flows) await fail(flow);
      await pass();
      await later(24 * HOUR + 60_000);
      for (const flow of flows) await fail(flow);
      const firsts = [await person('first-a'), await person('first-b')];
      for (const who of firsts) await fail(await flowOf(who.id, who.personalOrg, 'First'));
      const quiet = await person('quiet');
      await db.query(`UPDATE users SET email_verified = false WHERE id = $1`, [quiet.id]);
      await fail(await flowOf(quiet.id, quiet.personalOrg, 'Unheard'));

      const warn = jest.spyOn(sender()['logger'], 'warn');
      try {
        await pass();
        await pass();
        expect(firsts.map((who) => mailTo(who).length)).toEqual([1, 1]);
        expect(mailTo(repeats[0]!).length + mailTo(repeats[1]!).length).toBe(3);
        expect(warn.mock.calls.map(([line]) => String(line))).toEqual([
          '1 email(s) about failed workflows are held back: 3 were sent in the last 24 hours, the most FAILURE_EMAILS_PER_DAY allows. This is said once a day.',
        ]);
      } finally {
        warn.mockRestore();
      }
    });

    it('shares the day out: whoever has had the fewest today goes first, so a few accounts never fill it', async () => {
      env.failureEmailsPerDay = 4;
      const [busy, quiet] = [await person('fills'), await person('one-only')];
      for (let i = 0; i < 5; i++) await fail(await flowOf(busy.id, busy.personalOrg, `Flow ${i}`));
      await count();
      await later(HOUR);
      await fail(await flowOf(quiet.id, quiet.personalOrg, 'Mine'));
      await pass();
      expect([mailTo(busy).length, mailTo(quiet).length]).toEqual([3, 1]);

      env.failureEmailsPerDay = 6;
      await later(HOUR);
      const late = await person('late-one');
      await fail(await flowOf(late.id, late.personalOrg, 'Mine'));
      await pass();
      expect([mailTo(busy).length, mailTo(late).length]).toEqual([4, 1]);
    });

    it('30 workflows failing in one minute: 20 emails, and every failure counted', async () => {
      const people = await Promise.all(Array.from({ length: 30 }, (_, i) => person(`crash-${i}`)));
      const flows = await Promise.all(people.map((who) => flowOf(who.id, who.personalOrg, 'After a crash')));
      await Promise.all(flows.map((flow) => fail(flow, {}, 4)));
      await pass();
      expect(catcher.messages).toHaveLength(20);
      const { rows } = await db.query(
        `SELECT count(*)::int AS alerts, sum(failures)::int AS failures FROM failure_alerts`,
      );
      expect(rows).toEqual([{ alerts: 30, failures: 120 }]);
      await later(24 * HOUR - 60_000);
      await pass();
      expect(catcher.messages).toHaveLength(20);
      await later(2 * 60_000);
      await Promise.all(flows.map((flow) => fail(flow)));
      await pass();
      expect(new Set(catcher.messages.flatMap((mail) => mail.to)).size).toBe(30);
    }, 60_000);
  });

  describe('an answer that names no mailbox', () => {
    const RELAY = { code: 554, message: '5.7.1 <x>: Relay access denied' };
    const failedTo = (...people: Account[]): number[] =>
      people.map((who) => subjectsTo(who).filter((subject) => / failed /.test(subject)).length);
    const hourly = async (hours: number, flow: Flow): Promise<void> => {
      for (let hour = 0; hour < hours; hour++) {
        await fail(flow);
        await pass();
        await later(HOUR + 1_000);
      }
    };
    const switchOf = async (who: Account, org: string, flow: Flow) =>
      (
        await http()
          .get(`/api/workflows/${flow.id}/failure-emails`)
          .set('Authorization', `Bearer ${who.session}`)
          .set('X-Org-Id', org)
          .expect(200)
      ).body.sent_as as string | null;

    it.each<[string, MailCatcherOptions]>([
      ['Exim, the sender not verified', refusing(550, 'Sender verify failed')],
      [
        'Microsoft 365, the sender not the mailbox signed in as',
        { refuseMessage: { code: 554, message: '5.2.252 SendAsDenied; no-reply@e2e.local not allowed' } },
      ],
      [
        'Microsoft 365, the sender’s own limit used up',
        { refuseMessage: { code: 550, message: '5.2.2 Submission quota exceeded' } },
      ],
    ])(
      'to everybody for four days marks nobody and uses up no email: once it ends the maker alone hears, and hears daily (%s)',
      async (_what, behaviour) => {
        const { owner, second, maker, flow } = await team();
        await against(behaviour, () => hourly(24 * 4, flow));
        expect(await alertOf(flow)).toMatchObject({ emails: 0 });
        expect(await everyFiveMinutes(10, () => mailTo(maker).length > 0)).toBeLessThanOrEqual(5);
        await everyFiveMinutes(30);
        expect(failedTo(maker, owner, second)).toEqual([1, 0, 0]);
        expect(mailTo(maker)[0]!.text).not.toContain('once a week');
        expect(await Promise.all([maker, owner, second].map(marked))).toEqual([false, false, false]);
      },
      60_000,
    );

    it('to everybody for nearly a day asks the owners too, once, and where it ends then the maker alone hears', async () => {
      const { owner, second, maker, flow } = await team();
      for (const who of [maker, owner, second]) refused.set(who.email, RELAY);
      await fail(flow);
      await pass();
      await later(23 * HOUR + MINUTE);
      await everyFiveMinutes(15);
      for (const who of [maker, owner, second])
        expect(await emailRows(who)).toMatchObject([{ tries: 0, settled: false }]);
      refused.clear();
      await everyFiveMinutes(60);
      expect(failedTo(maker, owner, second)).toEqual([1, 0, 0]);
    });

    it('to everybody for nearly a day, put right with a restart minutes after the last try: the owners wait for the maker, who alone hears', async () => {
      const { owner, second, maker, org, flow } = await team();
      const third = await person('third');
      await addMember(db, org, third.id, 'owner');
      const everybody = [maker, owner, second, third];
      for (const who of everybody) refused.set(who.email, RELAY);
      await fail(flow);
      await pass();
      await later(23 * HOUR + MINUTE);
      await pass();
      expect((await Promise.all(everybody.map(emailRows))).flat()).toHaveLength(4);
      refused.clear();
      Object.assign(sender(), { providerPausedUntil: 0, answeredAt: 0 });
      for (let minute = 1; minute < 5; minute++) {
        await later(MINUTE);
        await pass();
        expect(failedTo(...everybody)).toEqual([0, 0, 0, 0]);
      }
      await everyFiveMinutes(60);
      expect(failedTo(...everybody)).toEqual([1, 0, 0, 0]);
    });

    it('to the maker alone, asks the owners after a day, whose email then marks the maker’s address, and daily from then on', async () => {
      const { owner, second, maker, org, flow } = await team();
      refused.set(maker.email, RELAY);
      await hourly(22, flow);
      expect(failedTo(maker, owner, second)).toEqual([0, 0, 0]);
      expect(await marked(maker)).toBe(false);
      await hourly(2, flow);
      expect(failedTo(maker, owner, second)).toEqual([0, 1, 1]);
      expect(await marked(maker)).toBe(true);
      expect(await switchOf(owner, org, flow)).toBe('owner');
      await hourly(25, flow);
      expect(failedTo(maker, owner, second)).toEqual([0, 2, 2]);
    }, 60_000);

    it('to the maker alone asks the owners at once where another’s email gets through after it', async () => {
      const { owner, maker, flow } = await team();
      const other = await person('through');
      refused.set(maker.email, RELAY);
      await fail(flow);
      await count();
      await later(1_000);
      await fail(await flowOf(other.id, other.personalOrg));
      await pass();
      expect(failedTo(maker, other, owner)).toEqual([0, 1, 1]);
      expect(await marked(maker)).toBe(true);
    });

    it('says nothing of the address where another’s got through before it, or where it gets through asked again', async () => {
      const { owner, maker, flow } = await team();
      const [before, after] = [await person('before'), await person('after')];
      refused.set(maker.email, RELAY);
      await fail(await flowOf(before.id, before.personalOrg));
      await count();
      await later(1_000);
      await fail(flow);
      await pass();
      expect(failedTo(before, maker, owner)).toEqual([1, 0, 0]);
      expect(await marked(maker)).toBe(false);

      refused.clear();
      const transport = app.get(Mailer)['transport']!;
      const deliver = transport.deliver.bind(transport);
      const once = new MailRecipientRefused('the mail server refused the recipient', 'recipient', 'unclear');
      const spy = jest.spyOn(transport, 'deliver');
      spy.mockImplementation((mail) => {
        if (mail.to !== maker.email) return deliver(mail);
        spy.mockImplementation(deliver);
        return Promise.reject(once);
      });
      await later(6 * MINUTE);
      await db.query(`DELETE FROM failure_emails WHERE user_id = $1`, [maker.id]);
      await db.query(
        `UPDATE failure_alerts SET next_email_at = now() - interval '1 minute' WHERE workflow_id = $1`,
        [flow.id],
      );
      await fail(await flowOf(after.id, after.personalOrg));
      await pass();
      spy.mockRestore();
      expect(failedTo(after, maker, owner)).toEqual([1, 1, 0]);
      expect(await marked(maker)).toBe(false);
    });

    it('to the maker’s message marks no address, and an owner told instead can turn it off', async () => {
      const { owner, second, maker, org, flow } = await team();
      unwanted.set(maker.email, { code: 554, message: '5.7.1 Message rejected' });
      await hourly(24, flow);
      expect(failedTo(maker, owner, second)).toEqual([0, 1, 1]);
      expect(await marked(maker)).toBe(false);
      expect([await switchOf(maker, org, flow), await switchOf(owner, org, flow)]).toEqual([
        'maker',
        'owner',
      ]);
      const stranger = await flowOf(maker.id, org, 'Another');
      expect(await switchOf(owner, org, stranger)).toBeNull();
    }, 60_000);

    it('asking for later marks no address: the maker gets it at a later try, or the owners once its tries are used up', async () => {
      const { owner, maker, flow } = await team();
      const other = await person('at-once');
      refused.set(maker.email, { code: 450, message: '4.7.1 Greylisted' });
      const together = async () => {
        await fail(flow);
        await count();
        await later(1_000);
        await fail(await flowOf(other.id, other.personalOrg, `Beside ${mailTo(other).length}`));
        await pass();
      };
      await together();
      expect(failedTo(other, maker, owner)).toEqual([1, 0, 0]);
      refused.clear();
      await later(6 * MINUTE);
      await pass();
      expect(failedTo(other, maker, owner)).toEqual([1, 1, 0]);

      await later(25 * HOUR);
      refused.set(maker.email, { code: 452, message: '4.2.2 Mailbox full' });
      await together();
      for (const minutes of [6, 361]) {
        expect(failedTo(maker, owner)).toEqual([1, 0]);
        await later(minutes * MINUTE);
        await pass();
      }
      expect(failedTo(maker, owner)).toEqual([1, 1]);
      expect(await marked(maker)).toBe(false);
    });
  });

  describe('an address refused for good', () => {
    const GONE = { code: 550, message: '5.1.1 No such user' };
    const told = (...people: Account[]): number[] => people.map((who) => mailTo(who).length);

    it('makes room for the next owners at once, and what was refused takes none of the day’s', async () => {
      env.failureEmailsPerDay = 3;
      const { owner, second, maker, org, flow } = await team();
      const more = [await person('third'), await person('fourth'), await person('fifth')];
      for (const [i, who] of more.entries())
        await addMember(db, org, who.id, 'owner', new Date(Date.now() + (i + 1) * MINUTE));
      const owners = [owner, second, ...more];
      for (const who of [maker, ...owners.slice(0, 3)]) refused.set(who.email, GONE);
      await fail(flow);
      await pass();
      expect(told(maker, ...owners)).toEqual([0, 0, 0, 0, 1, 1]);
      expect(await alertOf(flow)).toMatchObject({ emails: 1 });
    });

    it('is asked once more, and no more that day, where the owners’ emails are refused too', async () => {
      const { owner, second, maker, flow } = await team();
      refused.set(maker.email, GONE);
      await fail(flow);
      await pass();
      expect(told(maker, owner, second)).toEqual([0, 1, 1]);
      await later(24 * HOUR + MINUTE);
      await fail(flow);
      const transport = app.get(Mailer)['transport']!;
      const deliver = transport.deliver.bind(transport);
      const spy = jest.spyOn(transport, 'deliver');
      spy.mockImplementation((mail) =>
        mail.to === maker.email
          ? deliver(mail)
          : Promise.reject(new MailRecipientRefused('the mail server refused the message')),
      );
      for (let i = 0; i < 4; i++) {
        await pass();
        await later(2 * HOUR);
      }
      const asked = spy.mock.calls.map(([mail]) => mail.to);
      spy.mockRestore();
      expect(asked.sort()).toEqual([maker, owner, second].map((who) => who.email).sort());
      expect(await alertOf(flow)).toMatchObject({ emails: 1 });
    });

    it('is asked again beside the owners once a week, until it gets through', async () => {
      const { owner, second, maker, flow } = await team();
      const day = async () => {
        await later(24 * HOUR + MINUTE);
        await fail(flow);
        await db.query(`UPDATE failure_alerts SET next_email_at = now() - interval '1 minute'`);
        await pass();
      };
      const deliver = jest.spyOn(app.get(Mailer)['transport']!, 'deliver');
      const asked = () => deliver.mock.calls.filter(([mail]) => mail.to === maker.email).length;
      refused.set(maker.email, GONE);
      await fail(flow);
      await pass();
      for (let i = 0; i < 6; i++) await day();
      expect([asked(), ...told(owner, second)]).toEqual([1, 7, 7]);
      await day();
      expect([asked(), ...told(owner, second)]).toEqual([2, 8, 8]);
      await day();
      expect([asked(), ...told(owner, second)]).toEqual([2, 9, 9]);
      expect(await marked(maker)).toBe(true);

      refused.clear();
      for (let i = 0; i < 6; i++) await day();
      deliver.mockRestore();
      expect(told(maker, owner, second)).toEqual([1, 15, 15]);
      expect(await marked(maker)).toBe(false);
      await day();
      expect(told(maker, owner, second)).toEqual([2, 15, 15]);
    }, 60_000);

    it('is asked before the owners in that week’s email, so theirs show whom a refusal was about', async () => {
      const { owner, second, maker, org, flow } = await team();
      const third = await person('third');
      await addMember(db, org, third.id, 'owner');
      refused.set(maker.email, GONE);
      await fail(flow);
      await pass();
      await later(7 * 24 * HOUR + MINUTE);
      refused.set(maker.email, { code: 554, message: '5.7.1 <x>: Relay access denied' });
      await fail(flow);
      await pass();
      expect(told(owner, second, third)).toEqual([2, 2, 2]);
      expect((await emailRows(maker)).at(-1)).toMatchObject({ tries: 0, settled: true });
      const { rows } = await db.query(
        `SELECT refused_at > now() - interval '1 minute' AS now FROM refused_addresses WHERE user_id = $1`,
        [maker.id],
      );
      expect(rows).toEqual([{ now: true }]);
    });
  });

  describe('a stop or a provider in the way', () => {
    it('an email claimed and never tried is sent by the next pass, saying what is true by then', async () => {
      const maker = await person('claimed');
      const flow = await flowOf(maker.id, maker.personalOrg);
      await fail(flow);
      await count();
      await db.query(
        `INSERT INTO failure_emails (alert_id, user_id, number) SELECT id, $2, 1 FROM failure_alerts WHERE workflow_id = $1`,
        [flow.id, maker.id],
      );
      await db.query(
        `UPDATE failure_alerts SET next_email_at = now() + interval '1 day' WHERE workflow_id = $1`,
        [flow.id],
      );
      await fail(flow);
      await pass();
      expect(subjectsTo(maker)).toEqual(['“Send invoices” failed 2 times in production']);
      expect(await emailRows(maker)).toMatchObject([{ tries: 1, settled: true }]);
    });

    it('one whose answer was lost is sent again as it was: after five minutes, and once more after an hour in which another got through, or after six', async () => {
      const again = async (minutes: number) => {
        await later(minutes * 60_000 + 1_000);
        await pass();
      };
      const others: Account[] = [];
      const anotherFails = async () => {
        const who = await person(`next-${others.length}`);
        others.push(who);
        await fail(await flowOf(who.id, who.personalOrg));
      };
      for (const released of [true, false]) {
        const maker = await person('lost');
        const flow = await flowOf(maker.id, maker.personalOrg);
        silent.add(maker.email);
        await fail(flow);
        await pass();
        await fail(flow);
        await anotherFails();
        await pass();
        expect([mailTo(maker).length, mailTo(others.at(-1)!).length]).toEqual([1, 1]);
        await again(5);
        expect(mailTo(maker)).toHaveLength(2);
        if (released) await anotherFails();
        await again(released ? 10 : 60);
        await again(released ? 45 : 4 * 60);
        expect([mailTo(maker).length, mailTo(others.at(-1)!).length]).toEqual([2, 1]);
        await again(released ? 5 : 60);
        expect(mailTo(maker)).toHaveLength(3);
        expect(new Set(subjectsTo(maker))).toEqual(new Set(['“Send invoices” failed in production']));
        expect(await emailRows(maker)).toMatchObject([{ tries: 3, settled: false, failures: 1 }]);
        await again(7 * 60);
        expect(mailTo(maker)).toHaveLength(3);
      }
    });

    it('one whose answer was lost may have gone out: it is repeated as it was after an outage too, and refused then, nobody else is told of the same', async () => {
      const { owner, second, maker, flow } = await team();
      silent.add(maker.email);
      await fail(flow);
      await pass();
      silent.clear();
      await fail(flow);
      await later(6 * 60_000);
      await whileDown(async (asked) => {
        await pass();
        expect(asked()).toBe(1);
      });
      await later(6 * 60_000);
      await pass();
      expect(subjectsTo(maker)).toEqual(Array(2).fill('“Send invoices” failed in production'));

      const other = await flowOf(maker.id, flow.org, 'Other');
      silent.add(maker.email);
      await fail(other);
      await pass();
      silent.clear();
      refused.set(maker.email, { code: 550, message: '5.1.1 No such user' });
      await later(6 * 60_000);
      await pass();
      await pass();
      expect(subjectsTo(maker).filter((subject) => subject.includes('Other'))).toHaveLength(1);
      expect(mailTo(owner).length + mailTo(second).length).toBe(0);
      // Either may have arrived, so each takes one of the day's.
      expect(await emailRows(maker)).toMatchObject(Array(2).fill({ tries: 2, settled: true }));
      await later(24 * HOUR);
      await fail(other);
      await pass();
      expect(subjectsTo(owner)).toEqual(['“Other” failed 2 times in production']);
    });

    it('one whose answers were all lost is not followed by another until it fails again and a day has passed since the last try', async () => {
      const maker = await person('lost-late');
      const flow = await flowOf(maker.id, maker.personalOrg);
      silent.add(maker.email);
      await fail(flow);
      for (const minutes of [6, 361, 0]) {
        await pass();
        await later(minutes * 60_000);
      }
      expect(await emailRows(maker)).toMatchObject([{ tries: 3, settled: false, failures: 1 }]);
      silent.clear();
      await later(23 * HOUR);
      await fail(flow);
      await pass();
      expect(mailTo(maker)).toHaveLength(3);
      await later(HOUR + 60_000);
      await pass();
      expect(subjectsTo(maker)[3]).toBe('“Send invoices” failed 2 times in production');
    });

    it('a provider that is down is asked once in five minutes and uses up no try, and once it is back each email says what is true by then and a day passes before the next', async () => {
      const [maker, other] = [await person('down'), await person('down-too')];
      const flow = await flowOf(maker.id, maker.personalOrg);
      await fail(flow);
      await whileDown(async (asked) => {
        await pass();
        await fail(await flowOf(other.id, other.personalOrg));
        await pass();
        expect(asked()).toBe(1);
        for (let i = 0; i < 5; i++) {
          await later(2 * HOUR);
          await fail(flow);
          await pass();
          await pass();
        }
        expect(asked()).toBe(6);
      });
      expect(catcher.messages).toEqual([]);
      expect(await emailRows(maker)).toMatchObject([{ tries: 0, settled: false, failures: null }]);
      expect(await emailRows(other)).toMatchObject([{ tries: 0, settled: false, failures: null }]);
      await later(6 * 60_000);
      await pass();
      expect(subjectsTo(maker)).toEqual(['“Send invoices” failed 6 times in production']);
      expect(mailTo(other)).toHaveLength(1);
      await later(20 * HOUR);
      await fail(flow);
      await pass();
      expect(mailTo(maker)).toHaveLength(1);
    });

    describe('five hours without mail lose nobody their email:', () => {
      it.each<[string, Outage, number, number]>([
        ['nothing listens', 'closed', 5, 0],
        [
          'a server that hangs before it lets anyone in',
          new MailUnavailable('no answer in time', true),
          5,
          0,
        ],
        ['a server that hangs once it let us in', new MailUnavailable('no answer', false, 'unclear'), 65, 0],
        ['421 to every recipient', refusing(421, '4.3.2 Shutting down'), 5, 0],
        ['a refused sender', { refuseSender: { code: 550, message: '5.1.8 Sender unknown' } }, 5, 0],
        ['451 to every recipient', refusing(451, '4.3.0 Temporary system problem'), 5, 0],
        ['no relaying for anybody', refusing(554, '5.7.1 Relay access denied'), 5, 0],
        [
          'Postfix, the sender’s domain unknown, to every recipient',
          refusing(550, '5.1.8 <no-reply@e2e.local>: Sender address rejected: Domain not found'),
          5,
          0,
        ],
        [
          'Postfix, the sender’s domain not looked up, to every recipient',
          refusing(450, '4.1.8 <no-reply@e2e.local>: Sender address rejected: Domain not found'),
          5,
          0,
        ],
        [
          'Postfix, the sender in no list of its own, to every recipient',
          refusing(
            550,
            '5.1.0 <no-reply@e2e.local>: Sender address rejected: User unknown in virtual mailbox table',
          ),
          5,
          0,
        ],
        ['Exim, the sender not verified, to every recipient', refusing(550, 'Sender verify failed'), 5, 0],
        [
          'Gmail, the day’s limit used up, to every message',
          { refuseMessage: { code: 550, message: '5.4.5 Daily user sending limit exceeded.' } },
          5,
          0,
        ],
        [
          'SES, the day’s limit used up, to every message',
          { refuseMessage: { code: 454, message: 'Throttling failure: Daily message quota exceeded.' } },
          5,
          0,
        ],
        [
          'SES, an address not verified, to every message',
          { refuseMessage: { code: 554, message: 'Message rejected: Email address is not verified.' } },
          5,
          0,
        ],
        [
          'SendGrid, the sender not verified, to every message',
          {
            refuseMessage: {
              code: 550,
              message: 'The from address does not match a verified Sender Identity.',
            },
          },
          5,
          0,
        ],
        ['every answer lost once the message was handed over', { losesAnswer: () => true }, 65, 2],
      ])(
        '%s',
        async (_what, behaviour, within, copies) => {
          for (const label of ['alone', 'together']) {
            const people =
              label === 'alone' ? [await person(label)] : [await person('both-a'), await person('both-b')];
            for (const who of people) await fail(await flowOf(who.id, who.personalOrg));
            const step = copies > 0 || behaviour instanceof MailError ? 5 : 30;
            const handedOver = await against(behaviour, async () => void (await every(step, 300)));
            for (const who of people) {
              expect(handedOver.filter((mail) => mail.to.includes(who.email))).toHaveLength(copies);
            }
            const waited = await everyFiveMinutes(120, () => people.every((who) => mailTo(who).length > 0));
            expect(waited).toBeLessThanOrEqual(within);
            await everyFiveMinutes(60);
            expect(people.map((who) => subjectsTo(who))).toEqual(
              people.map(() => ['“Send invoices” failed in production']),
            );
          }
        },
        60_000,
      );
    });

    it('days without mail use up none of the daily emails: the first goes as soon as mail is back, and the weeks begin after the third that went out', async () => {
      env.failureEmailsPerDay = 1;
      const maker = await person('days-down');
      const flow = await flowOf(maker.id, maker.personalOrg);
      await whileDown(async () => {
        for (let hour = 0; hour < 76; hour += 4) {
          await fail(flow);
          await pass();
          await later(4 * HOUR);
        }
      });
      await fail(flow);
      await pass();
      expect(subjectsTo(maker)).toEqual(['“Send invoices” failed 20 times in production']);
      for (let day = 1; day <= 3; day++) {
        await later(24 * HOUR + 60_000);
        await fail(flow);
        await pass();
      }
      expect(mailTo(maker).map((mail) => mail.text.includes('once a week'))).toEqual([false, false, true]);
    });

    it('one that went out long after it was claimed is not repeated where a stop came before its number was taken', async () => {
      const maker = await person('cut-off');
      const flow = await flowOf(maker.id, maker.personalOrg);
      await whileDown(async () => {
        await fail(flow);
        await pass();
        await later(20 * HOUR);
      });
      await fail(flow);
      const stopped = jest
        .spyOn(sender() as never, 'counted')
        .mockRejectedValueOnce(new Error('stopped') as never);
      await pass().catch(() => undefined);
      stopped.mockRestore();
      expect(subjectsTo(maker)).toEqual(['“Send invoices” failed 2 times in production']);
      await later(5 * HOUR);
      await pass();
      expect(mailTo(maker)).toHaveLength(1);
    });

    it('a failure told to nobody while mail was down is told once it is back, without failing again', async () => {
      const maker = await person('untold');
      const flow = await flowOf(maker.id, maker.personalOrg);
      await fail(flow);
      await whileDown(async () => {
        await pass();
        await later(20 * HOUR);
        await fail(flow);
        await pass();
        await later(5 * HOUR);
        await pass();
      });
      await later(6 * 60_000);
      await pass();
      expect(subjectsTo(maker)).toEqual(['“Send invoices” failed 2 times in production']);
    });

    it('a refused address is not tried again, and the emails after it go', async () => {
      const [gone, fine] = [await person('gone'), await person('fine')];
      refused.set(gone.email, { code: 550, message: 'No such user' });
      await fail(await flowOf(gone.id, gone.personalOrg));
      await count();
      await later(1_000);
      await fail(await flowOf(fine.id, fine.personalOrg));
      await pass();
      await later(6 * 60_000);
      await pass();
      expect(mailTo(fine)).toHaveLength(1);
      expect(await emailRows(gone)).toMatchObject([{ tries: 0, settled: true }]);
    });

    it('a full mailbox holds nobody up, however many there are: each is tried three times, and a try is never given back', async () => {
      const full = [await person('full-a'), await person('full-b')];
      const others = [await person('hears-a'), await person('hears-b'), await person('hears-c')];
      for (const who of full) {
        refused.set(who.email, { code: 452, message: '4.2.2 Mailbox full' });
        await fail(await flowOf(who.id, who.personalOrg));
      }
      for (const who of others) await fail(await flowOf(who.id, who.personalOrg));
      await pass();
      expect(others.map((who) => mailTo(who).length)).toEqual([1, 1, 1]);
      for (const who of full) expect(await emailRows(who)).toMatchObject([{ tries: 1, settled: false }]);
      await later(6 * 60_000);
      await pass();
      const late = await person('hears-late');
      await fail(await flowOf(late.id, late.personalOrg));
      await pass();
      expect(mailTo(late)).toHaveLength(1);
      refused.delete(full[0]!.email);
      await later(HOUR);
      await pass();
      expect(full.map((who) => mailTo(who).length)).toEqual([1, 0]);
      await later(HOUR);
      await pass();
      expect(await emailRows(full[1]!)).toMatchObject([{ tries: 0, settled: true }]);
      expect(await marked(full[1]!)).toBe(false);
    });

    it('a silence is the provider’s once the next message meets it too, and otherwise that one address’s, which uses up its tries and holds nobody up', async () => {
      const [stuck, other, later1] = [await person('tarpit'), await person('behind'), await person('after')];
      const transport = app.get(Mailer)['transport']!;
      const deliver = transport.deliver.bind(transport);
      const hung = new Set([stuck.email]);
      const asked: string[] = [];
      const spy = jest.spyOn(transport, 'deliver').mockImplementation((mail) => {
        asked.push(mail.to);
        return hung.has(mail.to)
          ? Promise.reject(new MailUnavailable('the mail server did not answer in time', true, 'unclear'))
          : deliver(mail);
      });
      try {
        await fail(await flowOf(stuck.id, stuck.personalOrg));
        await count();
        await later(1_000);
        await fail(await flowOf(other.id, other.personalOrg));
        await pass();
        expect(asked).toEqual([stuck.email, other.email]);
        expect(mailTo(other)).toHaveLength(1);
        expect(await emailRows(stuck)).toMatchObject([{ tries: 1, settled: false }]);

        await later(6 * 60_000);
        await fail(await flowOf(later1.id, later1.personalOrg));
        hung.add(later1.email);
        await pass();
        expect(asked.slice(2)).toEqual([later1.email, stuck.email]);
        expect(await emailRows(stuck)).toMatchObject([{ tries: 1, settled: false }]);
        expect(await emailRows(later1)).toMatchObject([{ tries: 0, settled: false }]);
        await fail(await flowOf(other.id, other.personalOrg, 'Second'));
        await pass();
        expect(asked).toHaveLength(4);
      } finally {
        spy.mockRestore();
      }
    });

    it('two processes claiming at the same moment, as at a restart, email once', async () => {
      const maker = await person('twice');
      const flow = await flowOf(maker.id, maker.personalOrg);
      await fail(flow);
      await count();
      const holder = new Client({ connectionString: process.env.DATABASE_URL });
      await holder.connect();
      try {
        await holder.query('BEGIN');
        await holder.query(`SELECT id FROM failure_alerts WHERE workflow_id = $1 FOR UPDATE`, [flow.id]);
        const claims = Promise.all([sender()['claim'](), sender()['claim']()]);
        while ((await waitingIn(db, /INSERT INTO failure_emails/)).length < 2) await pause(10);
        await holder.query('COMMIT');
        await claims;
      } finally {
        await holder.end();
      }
      expect(await emailRows(maker)).toHaveLength(1);
      await pass();
      expect(mailTo(maker)).toHaveLength(1);
    });

    it('a step whose name is no text is left out of the email', async () => {
      const maker = await person('nameless');
      await failForReal(maker, { ...codeStep("throw new Error('no')"), name: 'Odd one' }, 'Nameless step');
      // As a version saved before a publish refused such a name has it.
      const changed = await db.query(
        `UPDATE workflow_versions SET workflow_ir = replace(workflow_ir::text, '"Odd one"', '{"a": 1}')::json
          WHERE workflow_ir::text LIKE '%"Odd one"%'`,
      );
      expect(changed.rowCount).toBeGreaterThan(0);
      await pass();
      expect(subjectsTo(maker)).toEqual(['“Nameless step” failed in production']);
      expect(mailTo(maker)[0]!.text).not.toContain('at the step');
    }, 60_000);

    it('one a later release left behind that counts no failed run, as about a trigger, is never sent and holds nobody up', async () => {
      const [maker, other] = [await person('later-release'), await person('beside-it')];
      const flow = await flowOf(maker.id, maker.personalOrg);
      // As migration 083 leaves the table, which a release going back keeps.
      for (const column of ['first_failed_at', 'last_failed_at', 'last_run_id'])
        await db.query(`ALTER TABLE failure_alerts ALTER COLUMN ${column} DROP NOT NULL`);
      await db.query(
        `WITH alert AS (
           INSERT INTO failure_alerts (workflow_id, environment_id, failures) VALUES ($1, $2, 0) RETURNING id)
         INSERT INTO failure_emails (alert_id, user_id, number) SELECT id, $3, 1 FROM alert`,
        [flow.id, flow.environment, maker.id],
      );
      await fail(await flowOf(other.id, other.personalOrg));
      await pass();
      expect([mailTo(maker).length, mailTo(other).length]).toEqual([0, 1]);
      expect(await emailRows(maker)).toMatchObject([{ tries: 0 }]);
      await later(25 * HOUR);
      await pass();
      expect(await emailRows(maker)).toEqual([]);
    });

    it('one that can’t be written holds nobody up', async () => {
      const [broken, fine] = [await person('unwritten'), await person('written')];
      const unwritten = await flowOf(broken.id, broken.personalOrg);
      await fail(unwritten);
      await fail(await flowOf(fine.id, fine.personalOrg));
      const composing = sender() as unknown as {
        compose: (workflowId: string, ...rest: unknown[]) => unknown;
      };
      const real = composing.compose.bind(composing);
      let broke = false;
      const compose = jest.spyOn(composing, 'compose').mockImplementation((workflowId, ...rest) => {
        if (broke || workflowId !== unwritten.id) return real(workflowId, ...rest);
        broke = true;
        return Promise.reject(new Error('no such thing'));
      });
      const error = jest.spyOn(sender()['logger'], 'error').mockImplementation(() => undefined);
      try {
        await pass();
        expect([mailTo(broken).length, mailTo(fine).length]).toEqual([0, 1]);
        expect(error).toHaveBeenCalledTimes(1);
        await later(6 * 60_000);
        await pass();
        expect(mailTo(broken)).toHaveLength(1);
      } finally {
        compose.mockRestore();
        error.mockRestore();
      }
    });

    it('while mail is paused nothing is claimed, and what failed is still counted', async () => {
      const maker = await person('paused');
      const flow = await flowOf(maker.id, maker.personalOrg);
      await fail(flow);
      const provider = jest
        .spyOn(app.get(Mailer), 'pause', 'get')
        .mockReturnValue({ reason: 'daily_limit', until: new Date(Date.now() + HOUR) });
      await pass();
      provider.mockRestore();
      expect(await alertOf(flow)).toMatchObject({ failures: 1, emails: 0 });
      expect(await emailRows(maker)).toEqual([]);
    });
  });

  describe('run history', () => {
    const prune = () => app.get(RunRetentionService).prune(never);
    const kept = async (flow: Flow): Promise<number> =>
      Number(
        (
          await db.query<{ n: string }>(`SELECT count(*) AS n FROM runtime_runs WHERE workflow_id = $1`, [
            flow.id,
          ])
        ).rows[0]!.n,
      );

    // Each of the hundreds failed above would be deleted in a transaction of its own.
    beforeAll(() => db.query(`DELETE FROM runtime_runs WHERE status = 'error'`));

    it('a run is counted before it is deleted, and its email then leads to the list of runs', async () => {
      env.runHistoryMaxAgeHours = 1;
      const maker = await person('pruned');
      const flow = await flowOf(maker.id, maker.personalOrg);
      await fail(flow, { agoMs: 2 * HOUR }, 2);
      await prune();
      expect(await kept(flow)).toBe(0);
      await pass();
      expect(subjectsTo(maker)).toEqual(['“Send invoices” failed 2 times in production']);
      expect(mailTo(maker)[0]!.text).toMatch(
        new RegExp(`See its runs: ${FRONTEND_URL}/workflows/${flow.id}/runs\\s`),
      );
    });

    it('says how long the run is kept where that is less than a week', async () => {
      const maker = await person('short');
      const flow = await flowOf(maker.id, maker.personalOrg);
      env.runHistoryMaxAgeHours = 24;
      await fail(flow);
      await pass();
      expect(mailTo(maker)[0]!.text).toMatch(/This run is kept until \w+ \d+ \w+, \d\d:\d\d UTC\./);
      env.runHistoryMaxAgeHours = 168;
      await later(24 * HOUR + 60_000);
      await fail(flow);
      await pass();
      expect(mailTo(maker)[1]!.text).not.toContain('is kept until');
    });

    it('is deleted on time all the same where no such email is sent, where the count fails and where it waits', async () => {
      env.runHistoryMaxAgeHours = 1;
      const maker = await person('on-time');
      const flow = await flowOf(maker.id, maker.personalOrg);
      const old = { agoMs: 2 * HOUR };

      env.failureEmailsPerDay = 0;
      await fail(flow, old);
      await prune();
      expect([await kept(flow), await alertOf(flow)]).toEqual([0, null]);
      env.failureEmailsPerDay = 20;

      const transport = env.mailTransport;
      env.mailTransport = { kind: 'none' };
      await fail(flow, old);
      await prune();
      expect([await kept(flow), await alertOf(flow)]).toEqual([0, null]);
      env.mailTransport = transport;

      await fail(flow, old);
      const holder = new Client({ connectionString: process.env.DATABASE_URL });
      await holder.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('LOCK TABLE failure_alerts IN ACCESS EXCLUSIVE MODE');
        await prune();
        expect(await kept(flow)).toBe(0);
      } finally {
        await holder.query('ROLLBACK');
        await holder.end();
      }
    }, 30_000);
  });

  describe('the switches', () => {
    const as = (who: Account) => ({
      get: (path: string) => http().get(`/api/${path}`).set('Authorization', `Bearer ${who.session}`),
      put: (path: string, body: object) =>
        http().put(`/api/${path}`).set('Authorization', `Bearer ${who.session}`).send(body),
    });

    it('are on until turned off, each person their own, and say to whom the emails about a workflow go', async () => {
      const [owner, maker, member, stranger] = [
        await person('s-owner'),
        await person('s-maker'),
        await person('s-member'),
        await person('s-stranger'),
      ];
      const org = await teamOf(owner);
      await addMember(db, org, maker.id, 'member');
      await addMember(db, org, member.id, 'member');
      const flow = await flowOf(maker.id, org);
      const one = `workflows/${flow.id}/failure-emails`;

      expect((await as(maker).get('account/failure-emails').expect(200)).body).toEqual({
        on: true,
        unavailable: null,
        address_refused: false,
      });
      const shown = async (who: Account) => (await as(who).get(one).expect(200)).body as unknown;
      expect(await shown(maker)).toEqual({ on: true, sent_as: 'maker', all_off: false });
      expect(await shown(member)).toEqual({ on: true, sent_as: null, all_off: false });
      expect(await shown(owner)).toEqual({ on: true, sent_as: null, all_off: false });
      await as(stranger).get(one).expect(404);
      await as(stranger).put(one, { on: false }).expect(404);

      expect((await as(maker).put(one, { on: false }).expect(200)).body).toEqual({
        on: false,
        sent_as: 'maker',
        all_off: false,
      });
      await as(maker).put(one, { on: false }).expect(200);
      expect(await shown(owner)).toMatchObject({ on: true });
      await as(maker).put(one, { on: true }).expect(200);
      expect((await as(maker).put('account/failure-emails', { on: false }).expect(200)).body).toEqual({
        on: false,
        unavailable: null,
        address_refused: false,
      });
      expect(await shown(maker)).toEqual({ on: true, sent_as: 'maker', all_off: true });
      await as(maker).put('account/failure-emails', { on: true }).expect(200);
      expect(await shown(maker)).toEqual({ on: true, sent_as: 'maker', all_off: false });

      await db.query(`DELETE FROM org_members WHERE org_id = $1 AND user_id = $2`, [org, maker.id]);
      expect(await shown(owner)).toEqual({ on: true, sent_as: 'owner', all_off: false });
      await as(maker).get(one).expect(404);
    });

    it('are a signed-in person’s alone: no key reads or moves one, nobody names another person, and only on or off is taken', async () => {
      const maker = await person('s-key');
      const flow = await flowOf(maker.id, maker.personalOrg);
      const key = await insertApiKey(db, maker.id, maker.personalOrg);
      for (const path of ['account/failure-emails', `workflows/${flow.id}/failure-emails`]) {
        await http().get(`/api/${path}`).expect(401);
        await http().get(`/api/${path}`).set('Authorization', `Bearer ${key}`).expect(403);
        await http()
          .put(`/api/${path}`)
          .set('Authorization', `Bearer ${key}`)
          .send({ on: false })
          .expect(403);
        for (const on of ['false', 0, null, undefined]) await as(maker).put(path, { on }).expect(400);
      }
      const victim = await person('s-victim');
      await as(maker).put('account/failure-emails', { on: false, user_id: victim.id }).expect(200);
      expect((await as(victim).get('account/failure-emails').expect(200)).body).toMatchObject({ on: true });
      await as(maker).get('workflows/not-an-id/failure-emails').expect(404);
    });

    it('say that this instance sends none, and why, and no workflow shows one then', async () => {
      const maker = await person('s-off');
      const flow = await flowOf(maker.id, maker.personalOrg);
      const transport = env.mailTransport;
      env.failureEmailsPerDay = 0;
      expect((await as(maker).get('account/failure-emails').expect(200)).body).toEqual({
        on: true,
        unavailable: 'turned_off',
        address_refused: false,
      });
      env.mailTransport = { kind: 'none' };
      expect((await as(maker).get('account/failure-emails').expect(200)).body).toMatchObject({
        unavailable: 'no_mail',
        address_refused: false,
      });
      expect((await as(maker).get(`workflows/${flow.id}/failure-emails`).expect(200)).body).toMatchObject({
        sent_as: null,
      });
      env.mailTransport = transport;
    });
  });
});
