import { randomBytes, randomUUID } from 'node:crypto';

import { ConfigService } from '@nestjs/config';
import type { INestApplication } from '@nestjs/common';
import { Client } from 'pg';
import request from 'supertest';
import { DataSource } from 'typeorm';

import type { EnvConfig } from '../src/config/env.config';
import { FailureEmailsJob } from '../src/failure-emails/failure-emails.job';
import { MailUnavailable } from '../src/mail/mail-errors';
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
import { startMailCatcher, type CaughtMail, type MailCatcher, type Refusal } from './support/mail-catcher';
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
  const silent = new Set<string>();

  const http = () => request(app.getHttpServer());
  const pass = () => app.get(FailureEmailsJob).pass(never);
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
    const back = `make_interval(secs => ${ms / 1000})`;
    await db.query(`UPDATE failure_alerts SET first_failed_at = first_failed_at - ${back}, last_failed_at = last_failed_at - ${back},
                           next_email_at = next_email_at - ${back}`);
    await db.query(`UPDATE failure_emails SET created_at = created_at - ${back}, tried_at = tried_at - ${back},
                           settled_at = settled_at - ${back}, first_failed_at = first_failed_at - ${back}, last_failed_at = last_failed_at - ${back}`);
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

  beforeAll(async () => {
    const url = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: url });
    await db.connect();
    catcher = await startMailCatcher({
      refuseRecipient: (address) => refused.get(address) ?? null,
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
    await db.query(`UPDATE runtime_runs SET failure_counted = true`);
    catcher.messages.length = 0;
    refused.clear();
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
    const auth = (req: request.Test): request.Test =>
      req.set('Authorization', `Bearer ${maker.session}`).set('X-Org-Id', maker.personalOrg);
    const deployed = await auth(http().post('/api/deploy'))
      .send({
        workflow_json: {
          ...ir(
            [
              irNode('trigger', 'orchestr:webhook', {}),
              codeStep("throw new Error('MARKED-ERROR ' + JSON.stringify(trigger))"),
            ],
            [edgeOn('trigger', 'charge')],
          ),
          name: 'Send invoices',
        },
      })
      .expect(201);
    const workflowId = deployed.body.workflow_id as string;
    const fired = await http()
      .post(`/api/hooks/${workflowId}/production`)
      .send({ secret: 'MARKED-PAYLOAD' })
      .expect(202);
    let error = '';
    for (let i = 0; i < 400; i++) {
      const { rows } = await db.query<{ error: string }>(
        `SELECT error FROM runtime_runs WHERE workflow_id = $1 AND status = 'error' AND finished_at IS NOT NULL`,
        [workflowId],
      );
      error = rows[0]?.error ?? '';
      if (error) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(error).toMatch(/MARKED-ERROR.*MARKED-PAYLOAD/);

    await pass();
    await pass();

    expect(subjectsTo(maker)).toEqual(['“Send invoices” failed in production']);
    const [mail] = mailTo(maker);
    expect(mail!.text).toMatch(/It happened on \w+ \d+ \w+, \d\d:\d\d UTC, at the step “Create invoice”\./);
    expect(mail!.text).toContain(
      `See the failed run: ${FRONTEND_URL}/workflows/${workflowId}/runs?run=${fired.body.run_id as string}`,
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
    const team = async () => {
      const [owner, second, maker] = [await person('owner'), await person('second'), await person('maker')];
      const org = await teamOf(owner);
      await addMember(db, org, second.id, 'owner');
      await addMember(db, org, maker.id, 'member');
      return { owner, second, maker, org, flow: await flowOf(maker.id, org) };
    };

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
        "You get this email because you're an owner of “Acme”. It comes at most once a day.",
      );

      const other = await team();
      await db.query(`UPDATE users SET email_verified = false WHERE id = $1`, [other.maker.id]);
      await fail(other.flow);
      await pass();
      expect([other.maker, other.owner, other.second].map((who) => mailTo(who).length)).toEqual([0, 1, 1]);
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
      const deletion = app.get(AccountDeletionService);
      await deletion.mark(maker.id);
      await deletion.finish(maker.id);
      const { rows } = await db.query(
        `SELECT (SELECT count(*)::int FROM failure_emails WHERE user_id = $1) AS emails,
                (SELECT count(*)::int FROM failure_email_opt_outs WHERE user_id = $1) AS switches,
                (SELECT count(*)::int FROM failure_emails) AS counted`,
        [maker.id],
      );
      expect(rows).toEqual([{ emails: 0, switches: 0, counted: 1 }]);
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

      const warn = jest.spyOn(app.get(FailureEmailsJob)['sender']['logger'], 'warn');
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
        `UPDATE failure_alerts SET emails = 1, next_email_at = now() + interval '1 day' WHERE workflow_id = $1`,
        [flow.id],
      );
      await fail(flow);
      await pass();
      expect(subjectsTo(maker)).toEqual(['“Send invoices” failed 2 times in production']);
      expect(await emailRows(maker)).toMatchObject([{ tries: 1, settled: true }]);
    });

    it('one whose answer was lost is sent again as it was after five minutes, three times at most, and nothing new goes before it', async () => {
      const [maker, next] = [await person('lost'), await person('next')];
      const flow = await flowOf(maker.id, maker.personalOrg);
      silent.add(maker.email);
      await fail(flow);
      await pass();
      await fail(flow);
      await fail(await flowOf(next.id, next.personalOrg));
      await pass();
      expect([mailTo(maker).length, mailTo(next).length]).toEqual([1, 0]);
      await later(6 * 60_000);
      await pass();
      await later(6 * 60_000);
      await pass();
      expect(new Set(subjectsTo(maker))).toEqual(new Set(['“Send invoices” failed in production']));
      expect(await emailRows(maker)).toMatchObject([{ tries: 3, settled: false, failures: 1 }]);
      await pass();
      expect([mailTo(maker).length, mailTo(next).length]).toEqual([3, 1]);
      await later(HOUR);
      await pass();
      expect(mailTo(maker)).toHaveLength(3);
    });

    it('one whose answers were all lost is not followed by another until it fails again', async () => {
      const maker = await person('lost-late');
      const flow = await flowOf(maker.id, maker.personalOrg);
      await fail(flow);
      await whileDown(async () => {
        await pass();
        await later(20 * HOUR);
      });
      await fail(flow);
      silent.add(maker.email);
      for (let i = 0; i < 3; i++) {
        await pass();
        await later(6 * 60_000);
      }
      expect(await emailRows(maker)).toMatchObject([{ tries: 3, settled: false, failures: 2 }]);
      silent.clear();
      // A day after it was claimed, and hours after the failure it told.
      await later(4 * HOUR);
      await pass();
      expect(mailTo(maker)).toHaveLength(3);
      await fail(flow);
      await pass();
      expect(subjectsTo(maker)[3]).toBe('“Send invoices” failed 3 times in production');
    });

    it('a provider that is down uses up no try and stops the pass, and once it is back the email says what is true by then and a day passes before the next', async () => {
      const [maker, other] = [await person('down'), await person('down-too')];
      const flow = await flowOf(maker.id, maker.personalOrg);
      await fail(flow);
      await whileDown(async () => {
        await pass();
        await fail(await flowOf(other.id, other.personalOrg));
        for (let i = 0; i < 5; i++) {
          await later(2 * HOUR);
          await fail(flow);
          await pass();
        }
      });
      expect(catcher.messages).toEqual([]);
      expect(await emailRows(maker)).toMatchObject([{ tries: 0, settled: false }]);
      expect(await emailRows(other)).toEqual([]);
      await later(6 * 60_000);
      await pass();
      expect(subjectsTo(maker)).toEqual(['“Send invoices” failed 6 times in production']);
      expect(mailTo(other)).toHaveLength(1);
      await later(20 * HOUR);
      await fail(flow);
      await pass();
      expect(mailTo(maker)).toHaveLength(1);
    });

    // Runs `during` with every message failing at the provider before any is taken.
    const whileDown = async (during: () => Promise<void>): Promise<void> => {
      const deliver = jest
        .spyOn(app.get(Mailer)['transport']!, 'deliver')
        .mockRejectedValue(new MailUnavailable('the server refused this login', true));
      try {
        await during();
      } finally {
        deliver.mockRestore();
      }
    };

    it('a refused address is not tried again, and the emails after it go', async () => {
      const [gone, fine] = [await person('gone'), await person('fine')];
      refused.set(gone.email, { code: 550, message: 'No such user' });
      await fail(await flowOf(gone.id, gone.personalOrg));
      await fail(await flowOf(fine.id, fine.personalOrg));
      await pass();
      await later(6 * 60_000);
      await pass();
      expect(mailTo(fine)).toHaveLength(1);
      expect(await emailRows(gone)).toMatchObject([{ tries: 1, settled: true }]);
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
      });
      env.mailTransport = { kind: 'none' };
      expect((await as(maker).get('account/failure-emails').expect(200)).body).toMatchObject({
        unavailable: 'no_mail',
      });
      expect((await as(maker).get(`workflows/${flow.id}/failure-emails`).expect(200)).body).toMatchObject({
        sent_as: null,
      });
      env.mailTransport = transport;
    });
  });
});
