import { randomUUID } from 'node:crypto';

import { ConfigService } from '@nestjs/config';
import type { INestApplication } from '@nestjs/common';
import type { FetchLike } from '@sarati/actions-sdk';
import { Client } from 'pg';
import request from 'supertest';

import type { EnvConfig } from '../src/config/env.config';
import { TriggerTroubleWatch } from '../src/failure-emails/trigger-trouble-watch';
import { SDK_POLLING_FETCH } from '../src/providers/sdk-polling.provider';
import type { ActivationFault, FaultCause, FaultMoment } from '../src/triggers/activation-fault';
import type { ActivationHealth } from '../src/triggers/activation-health';
import { TriggerReconcilerService } from '../src/triggers/canvas/trigger-reconciler.service';
import { TriggersService } from '../src/triggers/triggers.service';
import { addMember, type Account } from './support/accounts';
import { failureEmailFixtures, type Flow } from './support/failure-emails';
import { ir, irNode } from './support/golden-docs';
import { edgeOn } from './support/limits-fixture';
import { startMailCatcher, type MailCatcher, type Refusal } from './support/mail-catcher';
import { bootSsoApp, FRONTEND_URL, snapshotEnv } from './support/sso-app';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const never = new AbortController().signal;

const FEED = '<rss version="2.0"><channel><title>Posts</title></channel></rss>';
/** What every feed's address answers. */
let status = 200;
let answer = 'MARKED-ANSWER';
const feed: FetchLike = () =>
  Promise.resolve({
    status,
    headers: {
      forEach: (cb: (value: string, key: string) => void) => cb('application/rss+xml', 'content-type'),
    },
    text: () => Promise.resolve(status === 200 ? FEED : answer),
    arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
  });

const rss = (name: string) => ({
  ...ir(
    [
      {
        ...irNode('trigger', 'rss.new_item', { url: 'https://feed.example/posts' }),
        metadata: { trigger: true },
      },
      irNode('greet', 'text.concat', { texts: ['hello'], separator: '' }),
    ],
    [edgeOn('trigger', 'greet')],
  ),
  name,
});

const ACCOUNT = 'Assign a working account to production, under Integrations → Environments.';
const VERSION = 'Publish a version that can run.';
const TRIGGER = 'Open the workflow. Its Trigger card says what is wrong.';

/** The emails that say a workflow's trigger stopped working, against real Postgres and a real SMTP server on this machine; the job's pass is called, since pg-boss is off here. */
describe('trigger emails (e2e)', () => {
  const restoreEnv = snapshotEnv();
  let app: INestApplication;
  let db: Client;
  let catcher: MailCatcher;
  const silent = new Set<string>();
  const refused = new Map<string, Refusal>();

  const http = () => request(app.getHttpServer());
  const { sender, pass, person, teamOf, flowOf, fail, later, mailTo, subjectsTo } = failureEmailFixtures(
    () => ({
      app,
      db,
      catcher,
    }),
  );
  const watch = () => app.get(TriggerTroubleWatch);
  const checkAll = () => app.get(TriggersService).checkAppTriggers();
  const about = (flow: { name: string }) => `The trigger of “${flow.name}” isn't working in production`;

  // Puts a trigger in the flow's environment whose last try failed, and has for `agoMs`.
  const breakTrigger = async (
    flow: Flow,
    during: FaultMoment,
    cause: FaultCause,
    agoMs = 2 * HOUR,
    over: { paused?: boolean; environment?: string; node?: string; old?: boolean } = {},
  ): Promise<void> => {
    const reason = `MARKED-REASON ${cause}`;
    const fault: ActivationFault = {
      reason,
      during,
      cause,
      since: new Date(Date.now() - agoMs).toISOString(),
      ...(over.old && { first_seen_at: new Date(Date.now() - agoMs).toISOString() }),
      tried_at: new Date().toISOString(),
      failing_ms: agoMs,
      refused_ms: cause === 'passing' ? 0 : agoMs,
    };
    if (!over.node) await mend(flow, over.environment);
    await db.query(
      `INSERT INTO runtime_trigger_activations (id, workflow_id, environment_id, trigger_node_id, kind, trigger_type, version_id, props,
                                                paused, held, last_error, fault, created_at, updated_at)
       VALUES ($1, $2, $3, $7, 'polling', 'gmail.new_email', NULL, '{}'::json, $4, false, $5, $6, now(), now())`,
      [
        randomUUID(),
        flow.id,
        over.environment ?? flow.environment,
        over.paused ?? false,
        reason,
        JSON.stringify(fault),
        over.node ?? 'trigger',
      ],
    );
  };
  const mend = async (flow: Flow, environment = flow.environment): Promise<void> => {
    await db.query(`DELETE FROM runtime_trigger_activations WHERE workflow_id = $1 AND environment_id = $2`, [
      flow.id,
      environment,
    ]);
  };
  const flowFor = async (label: string, name = 'Send invoices'): Promise<{ maker: Account; flow: Flow }> => {
    const maker = await person(label);
    return { maker, flow: await flowOf(maker.id, maker.personalOrg, name) };
  };
  const alertsOf = async (flow: Flow) =>
    (
      await db.query<{ failures: number; emails: number; fix: string | null; ended: boolean }>(
        `SELECT failures, emails, trigger_trouble ->> 'fix' AS fix, trigger_ended_at IS NOT NULL AS ended FROM failure_alerts
          WHERE workflow_id = $1 ORDER BY environment_id`,
        [flow.id],
      )
    ).rows;

  beforeAll(async () => {
    const url = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: url });
    await db.connect();
    catcher = await startMailCatcher({
      losesAnswer: (address) => silent.has(address),
      refuseRecipient: (address) => refused.get(address) ?? null,
    });
    app = await bootSsoApp(
      url,
      { SMTP_HOST: '127.0.0.1', SMTP_PORT: String(catcher.port), EMAIL_FROM: 'Sarati <no-reply@e2e.local>' },
      (module) => module.overrideProvider(SDK_POLLING_FETCH).useValue(feed),
    );
    const env = app.get<ConfigService<{ env: EnvConfig }, true>>(ConfigService).get('env', { infer: true });
    env.pgBossEnabled = true;
    env.failureEmailsPerDay = 1000;
  }, 60_000);

  beforeEach(async () => {
    for (const table of ['failure_emails', 'failure_alerts', 'runtime_trigger_activations'])
      await db.query(`DELETE FROM ${table}`);
    await db.query(`DELETE FROM runtime_runs`);
    sender()['providerPausedUntil'] = 0;
    sender()['answeredAt'] = 0;
    catcher.messages.length = 0;
    silent.clear();
    refused.clear();
    status = 200;
    answer = 'MARKED-ANSWER';
  });

  afterAll(async () => {
    await app.close();
    await db.end();
    await catcher.close();
    restoreEnv();
    process.env.DATABASE_URL = ADMIN_URL;
  });

  describe('a real trigger whose app stops answering it', () => {
    const deploy = async (maker: Account, name: string): Promise<string> => {
      const deployed = await http()
        .post('/api/deploy')
        .set('Authorization', `Bearer ${maker.session}`)
        .set('X-Org-Id', maker.personalOrg)
        .send({ workflow_json: rss(name) })
        .expect(201);
      return deployed.body.workflow_id as string;
    };
    const cardOf = async (maker: Account, id: string): Promise<ActivationHealth> => {
      const res = await http()
        .get(`/api/triggers/activations?workflow_id=${id}`)
        .set('Authorization', `Bearer ${maker.session}`)
        .set('X-Org-Id', maker.personalOrg)
        .expect(200);
      return (res.body.activations as ActivationHealth[])[0]!;
    };
    // Checks go on failing for `ms`: the last of them is made for real.
    const goOn = async (ms: number): Promise<void> => {
      await db.query(
        `UPDATE runtime_trigger_activations SET fault = fault || jsonb_build_object(
           'since', to_char(((fault ->> 'since')::timestamptz - make_interval(secs => $1)) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
           'failing_ms', (fault ->> 'failing_ms')::bigint + $1 * 1000,
           'refused_ms', CASE WHEN fault ->> 'cause' = 'passing' THEN 0 ELSE (fault ->> 'refused_ms')::bigint + $1 * 1000 END)`,
        [ms / 1000],
      );
      await checkAll();
    };

    it('that says no is emailed about once after an hour, with since when and where to look, never what the app answered; once a check works nothing more comes', async () => {
      const maker = await person('no');
      const id = await deploy(maker, 'New posts');
      expect(await cardOf(maker, id)).toMatchObject({ listening: true, trouble: null });

      status = 404;
      await checkAll();
      await goOn(58 * MINUTE);
      await pass();
      expect(subjectsTo(maker)).toEqual([]);
      await goOn(3 * MINUTE);
      const { trouble } = await cardOf(maker, id);
      expect(trouble).toMatchObject({
        kind: 'failing',
        fix: 'trigger',
        since_at_least: false,
        lasting: true,
      });
      await pass();
      await pass();

      expect(subjectsTo(maker)).toEqual([about({ name: 'New posts' })]);
      const [mail] = mailTo(maker);
      expect(mail!.text).toMatch(
        /It has not worked since \w+ \d+ \w+, \d\d:\d\d UTC\. Until it does, it starts no runs there\./,
      );
      expect(mail!.text).toContain(TRIGGER);
      expect(mail!.text).toContain(
        `See what's wrong: ${FRONTEND_URL}/workflows/${id}/overview?focus=trigger`,
      );
      expect(mail!.text).toContain(
        'You get this email because you made the workflow. It comes at most once a day.',
      );
      expect(mail!.text).toContain(`${FRONTEND_URL}/workflows/${id}/runs?focus=failure-emails`);
      // Without the workflow's random id, which may hold a 404 of its own.
      expect(`${mail!.text}${mail!.html}`.replaceAll(id, '')).not.toMatch(/MARKED|404/);

      status = 200;
      await checkAll();
      expect((await cardOf(maker, id)).trouble).toBeNull();
      await later(2 * DAY);
      await pass();
      expect(subjectsTo(maker)).toHaveLength(1);
    }, 60_000);

    it('and that is switched off is no trouble: its alert ends, nothing more comes, and one not told of yet never is', async () => {
      const maker = await person('off');
      const [told, untold] = [await deploy(maker, 'Told of'), await deploy(maker, 'Not told of')];
      const switchOff = (id: string) =>
        http()
          .put(`/api/workflows/${id}/switch`)
          .set('Authorization', `Bearer ${maker.session}`)
          .set('X-Org-Id', maker.personalOrg)
          .send({ on: false })
          .expect(200);
      // What its app still has to be told takes a while: the row stands until then.
      const held = jest.spyOn(app.get(TriggerReconcilerService), 'reconcile').mockResolvedValue();
      status = 404;
      await checkAll();
      await goOn(3 * HOUR);
      await switchOff(untold);
      await pass();
      expect(subjectsTo(maker)).toEqual([about({ name: 'Told of' })]);
      expect(await alertsOf({ id: told } as Flow)).toMatchObject([{ ended: false }]);

      await switchOff(told);
      await pass();
      expect(await alertsOf({ id: told } as Flow)).toMatchObject([{ ended: true }]);
      expect(await alertsOf({ id: untold } as Flow)).toEqual([]);
      await later(2 * DAY);
      await pass();
      expect(subjectsTo(maker)).toHaveLength(1);
      held.mockRestore();
    }, 60_000);

    it('that answers nothing useful is emailed about only once no check has worked for a day', async () => {
      const maker = await person('down');
      await deploy(maker, 'New posts');
      status = 503;
      await checkAll();
      await goOn(23 * HOUR);
      await pass();
      expect(subjectsTo(maker)).toEqual([]);
      status = 200;
      await checkAll();
      status = 503;
      await checkAll();
      await goOn(23 * HOUR);
      await pass();
      expect(subjectsTo(maker)).toEqual([]);
      await goOn(HOUR);
      await pass();
      expect(subjectsTo(maker)).toEqual([about({ name: 'New posts' })]);
    }, 60_000);

    it('broken before the service could tell since when says it has not worked since at least then', async () => {
      const maker = await person('old');
      const id = await deploy(maker, 'New posts');
      status = 404;
      await db.query(
        `UPDATE runtime_trigger_activations SET last_error = 'HTTP 404', last_polled_at = '2026-12-20T09:12:00Z' WHERE workflow_id = $1`,
        [id],
      );
      await checkAll();
      await goOn(61 * MINUTE);
      await db.query(
        `UPDATE runtime_trigger_activations SET fault = fault || '{"since": "2026-12-20T09:12:00.000Z"}' WHERE workflow_id = $1`,
        [id],
      );
      await pass();
      expect(mailTo(maker)[0]!.text).toContain(
        'It has not worked since at least Sunday 20 December, 09:12 UTC.',
      );
    }, 60_000);
  });

  it('says what puts it right by what is wrong, and never the error', async () => {
    for (const [during, cause, way] of [
      ['slot', 'account', ACCOUNT],
      ['call', 'version', VERSION],
      ['set_up', 'refused', TRIGGER],
    ] as const) {
      const { maker, flow } = await flowFor(cause);
      await breakTrigger(flow, during, cause);
      await pass();
      expect(subjectsTo(maker)).toEqual([about(flow)]);
      expect(mailTo(maker)[0]!.text).toContain(way);
      expect(`${mailTo(maker)[0]!.text}${mailTo(maker)[0]!.html}`).not.toContain('MARKED');
    }
  });

  it('tells a team that an owner or admin can assign the account, as its maker may not', async () => {
    const [owner, maker] = [await person('team-owner'), await person('team-member')];
    const team = await teamOf(owner);
    await addMember(db, team, maker.id, 'member');
    await breakTrigger(await flowOf(maker.id, team), 'slot', 'account');
    await pass();
    expect(mailTo(maker)[0]!.text).toContain(
      'An owner or admin can assign a working account to production, under Integrations → Environments.',
    );
  });

  it.each([
    ['cut in the middle of an emoji', '😀'.repeat(800), 'x' + '😀'.repeat(800)],
    ['holding a NUL', 'not \0 allowed', 'nor \0 here'],
  ])('one whose app answers with text %s is known to fail', async (_, ...answers) => {
    const maker = await person('odd-answer');
    const { body } = await http()
      .post('/api/deploy')
      .set('Authorization', `Bearer ${maker.session}`)
      .set('X-Org-Id', maker.personalOrg)
      .send({ workflow_json: rss('Odd') })
      .expect(201);
    const failing = async () =>
      (
        await db.query<{ last_error: string | null; cause: string | null }>(
          `SELECT last_error, fault ->> 'cause' AS cause FROM runtime_trigger_activations WHERE workflow_id = $1`,
          [body.workflow_id],
        )
      ).rows[0]!;
    status = 404;
    for (const text of answers) {
      answer = text;
      await db.query(`UPDATE runtime_trigger_activations SET last_error = NULL, fault = NULL`);
      await checkAll();
      expect(await failing()).toMatchObject({ cause: 'refused', last_error: expect.stringContaining('404') });
    }
  });

  it('says nothing of a trigger that is paused, waits for its first account or for room, had one event fail, or has failed for less than it takes', async () => {
    const maker = await person('quiet');
    const quiet: Array<[FaultMoment, FaultCause, number?, { paused?: boolean }?]> = [
      ['slot', 'account', 2 * DAY, { paused: true }],
      ['slot', 'unassigned', 2 * DAY],
      ['check', 'no_room', 2 * DAY],
      ['event', 'refused', 2 * DAY],
      ['slot', 'account', 59 * MINUTE],
      ['check', 'passing', 23 * HOUR],
    ];
    for (const [during, cause, agoMs, over] of quiet)
      await breakTrigger(await flowOf(maker.id, maker.personalOrg, cause), during, cause, agoMs, over);
    await pass();
    expect(subjectsTo(maker)).toEqual([]);
    expect((await db.query(`SELECT 1 FROM failure_alerts`)).rowCount).toBe(0);
  });

  describe('its pace, one with that of the failed runs', () => {
    it('is once a day for three days and then once a week, until it works, and a day after the last at the soonest where it breaks again', async () => {
      const { maker, flow } = await flowFor('pace');
      await breakTrigger(flow, 'slot', 'account');
      const sent: number[] = [];
      for (let day = 0; day < 17; day++) {
        await pass();
        sent.push(mailTo(maker).length);
        await later(DAY);
      }
      expect(sent).toEqual([1, 2, 3, 3, 3, 3, 3, 3, 3, 4, 4, 4, 4, 4, 4, 4, 5]);
      expect(mailTo(maker)[2]!.text).toContain("While it isn't working, we'll email you once a week.");
      expect(mailTo(maker)[1]!.text).not.toContain('once a week');

      await mend(flow);
      await pass();
      await later(DAY);
      await breakTrigger(flow, 'slot', 'account');
      await pass();
      expect(mailTo(maker)).toHaveLength(5);
      await later(5 * DAY);
      await pass();
      expect(mailTo(maker)).toHaveLength(6);
    }, 60_000);

    it('tells of another trouble a day after the last email where the next would come a week after it, however often it changes in that day', async () => {
      const { maker, flow } = await flowFor('another');
      await breakTrigger(flow, 'slot', 'account');
      for (let day = 0; day < 3; day++) {
        await pass();
        if (day < 2) await later(DAY);
      }
      expect(mailTo(maker)).toHaveLength(3);
      for (const [during, cause] of [
        ['call', 'version'],
        ['set_up', 'refused'],
        ['call', 'version'],
      ] as const) {
        await later(HOUR);
        await breakTrigger(flow, during, cause);
        await pass();
      }
      await later(20 * HOUR);
      await pass();
      expect(mailTo(maker)).toHaveLength(3);
      await later(HOUR);
      await pass();
      expect(mailTo(maker)).toHaveLength(4);
      expect(mailTo(maker)[3]!.text).toContain(VERSION);
      await later(2 * DAY);
      await pass();
      expect(mailTo(maker)).toHaveLength(4);
    }, 60_000);

    it.each(['runs', 'trigger'])(
      'is one row and one email where both go wrong, the %s first: about the trigger, with a line on the runs',
      async (first) => {
        const { maker, flow } = await flowFor(`both-${first}`);
        const steps = [() => fail(flow, { agoMs: HOUR }, 3), () => breakTrigger(flow, 'slot', 'account')];
        if (first === 'trigger') steps.reverse();
        await steps[0]!();
        await steps[1]!();
        await pass();
        await pass();
        expect(subjectsTo(maker)).toEqual([about(flow)]);
        expect(mailTo(maker)[0]!.text).toMatch(
          /^3 of its runs also failed, the last on \w+ \d+ \w+, \d\d:\d\d UTC\. They were started earlier\.$/m,
        );
        expect(await alertsOf(flow)).toEqual([{ failures: 3, emails: 1, fix: 'account', ended: false }]);

        await later(DAY);
        await pass();
        expect(mailTo(maker)[1]!.text).not.toMatch(/also failed/);
        await later(DAY);
        await fail(flow);
        await pass();
        expect(mailTo(maker)[2]!.text).toMatch(/^4 of its runs also failed, the last on /m);
      },
    );

    it('says that a failed run may have been started another way where the workflow has a second trigger there', async () => {
      const { maker, flow } = await flowFor('second');
      await breakTrigger(flow, 'slot', 'account');
      await breakTrigger(flow, 'slot', 'account', HOUR / 2, { node: 'second' });
      await fail(flow);
      await pass();
      expect(mailTo(maker)[0]!.text).toMatch(/ UTC\. It was started earlier or in another way\.$/m);
    });

    it('is a day after an email about failed runs, and those are told again as before once the trigger works', async () => {
      const { maker, flow } = await flowFor('after');
      await fail(flow);
      await pass();
      await breakTrigger(flow, 'slot', 'account');
      await pass();
      expect(subjectsTo(maker)).toEqual(['“Send invoices” failed in production']);
      await later(DAY);
      await pass();
      expect(subjectsTo(maker)[1]).toBe(about(flow));
      expect(mailTo(maker)[1]!.text).not.toMatch(/also failed/);

      await mend(flow);
      await fail(flow);
      await later(DAY);
      await fail(flow);
      await pass();
      expect(subjectsTo(maker)).toHaveLength(3);
      expect(subjectsTo(maker)[2]).toMatch(/^“Send invoices” failed/);
    });

    it('tells of runs that begin failing a day after the last email, where the trigger’s are a week apart', async () => {
      const { maker, flow } = await flowFor('begin');
      await breakTrigger(flow, 'slot', 'account');
      for (let day = 0; day < 3; day++) {
        await pass();
        await later(DAY);
      }
      await mend(flow);
      const [run] = await fail(flow);
      await pass();
      expect(subjectsTo(maker)).toHaveLength(4);
      expect(subjectsTo(maker)[3]).toMatch(/^“Send invoices” failed/);
      expect(mailTo(maker)[3]!.text).toContain(`/workflows/${flow.id}/runs?run=${run}`);
    });

    it('forgets runs a week old while the trigger is in trouble, and the trouble a week after it ended', async () => {
      const { maker, flow } = await flowFor('forget');
      await fail(flow);
      await breakTrigger(flow, 'slot', 'account');
      await pass();
      await later(8 * DAY);
      await pass();
      expect(await alertsOf(flow)).toEqual([{ failures: 0, emails: 2, fix: 'account', ended: false }]);
      await later(DAY);
      await fail(flow);
      await pass();
      expect(mailTo(maker)[2]!.text).toMatch(
        /^One of its runs also failed, on \w+ \d+ \w+, \d\d:\d\d UTC\. It was started earlier\.$/m,
      );

      await mend(flow);
      await pass();
      expect(await alertsOf(flow)).toEqual([{ failures: 1, emails: 3, fix: 'account', ended: true }]);
      await later(8 * DAY);
      await pass();
      expect(await alertsOf(flow)).toEqual([]);
    });

    it('is one for each environment, of the trigger that has been wrong the longest there', async () => {
      const { maker, flow } = await flowFor('places');
      const { rows } = await db.query<{ id: string }>(
        `SELECT id FROM environments WHERE org_id = $1 AND name = 'staging'`,
        [flow.org],
      );
      const staging = rows[0]!.id;
      await breakTrigger(flow, 'slot', 'account');
      await breakTrigger(flow, 'call', 'version', 3 * HOUR, { environment: staging });
      await breakTrigger(flow, 'slot', 'account', 4 * HOUR, { environment: staging, node: 'second' });
      await breakTrigger(flow, 'set_up', 'refused', 2 * HOUR, { environment: staging, node: 'third' });
      await pass();
      expect(subjectsTo(maker).sort()).toEqual([about(flow), about(flow).replace('production', 'staging')]);
      expect(mailTo(maker).find((mail) => mail.subject.endsWith('staging'))!.text).toContain(
        ACCOUNT.replace('production', 'staging'),
      );
    });

    it('leaves out one that has not failed for long enough, wherever the workflow’s others have', async () => {
      const { maker, flow } = await flowFor('fresh');
      const { rows } = await db.query<{ id: string }>(
        `SELECT id FROM environments WHERE org_id = $1 AND name = 'staging'`,
        [flow.org],
      );
      await breakTrigger(flow, 'slot', 'account');
      await breakTrigger(flow, 'call', 'version', 10 * MINUTE, { environment: rows[0]!.id });
      await pass();
      expect(subjectsTo(maker)).toEqual([about(flow)]);
    });
  });

  describe('right after an upgrade that finds many triggers broken since before', () => {
    const OLD = { old: true };
    const perDay = async (most: number, during: () => Promise<void>): Promise<void> => {
      const env = app.get<ConfigService<{ env: EnvConfig }, true>>(ConfigService).get('env', { infer: true });
      const before = env.failureEmailsPerDay;
      env.failureEmailsPerDay = most;
      try {
        await during();
      } finally {
        env.failureEmailsPerDay = before;
      }
    };
    const sent = () => catcher.messages.map((mail) => mail.subject);

    it('tells of failed runs first, of a trigger that broke since next, and of the old ones in half of the day’s emails at most', () =>
      perDay(6, async () => {
        // It fails for the second day, and its trigger is one of the old ones.
        const failing = await flowFor('runs', 'Runs');
        await fail(failing.flow);
        await pass();
        await later(25 * HOUR);
        catcher.messages.length = 0;
        for (let i = 0; i < 5; i++)
          await breakTrigger((await flowFor(`old-${i}`, `Old ${i}`)).flow, 'slot', 'account', 2 * HOUR, OLD);
        await breakTrigger((await flowFor('new', 'New')).flow, 'slot', 'account');
        await fail(failing.flow);
        await breakTrigger(failing.flow, 'slot', 'account', 2 * HOUR, OLD);
        await pass();
        expect(sent()).toEqual([
          about({ name: 'Runs' }),
          about({ name: 'New' }),
          ...Array.from({ length: 3 }, () => expect.stringMatching(/“Old \d”/) as string),
        ]);
        // The last of the day is kept for what fails today.
        await fail((await flowFor('last', 'Later')).flow);
        await pass();
        expect(sent().slice(5)).toEqual(['“Later” failed in production']);
      }));

    it('leaves each person part of their own day’s emails too', async () => {
      const maker = await person('has-many');
      const flows = [];
      for (let i = 0; i < 5; i++) flows.push(await flowOf(maker.id, maker.personalOrg, `Old ${i}`));
      for (const flow of flows) await breakTrigger(flow, 'slot', 'account', 2 * HOUR, OLD);
      await pass();
      expect(subjectsTo(maker)).toHaveLength(3);
      await fail(await flowOf(maker.id, maker.personalOrg, 'Runs'));
      await pass();
      expect(subjectsTo(maker).slice(3)).toEqual([expect.stringContaining('Runs')]);
      await later(25 * HOUR);
      await pass();
      expect(new Set(subjectsTo(maker).slice(0, 3).concat(subjectsTo(maker).slice(4))).size).toBe(5);
    });
  });

  describe('is looked at again just before it goes', () => {
    it('so one that works by then sends nothing, and leaves the day free for the next', async () => {
      const { maker, flow } = await flowFor('healed');
      await breakTrigger(flow, 'slot', 'account');
      await watch().look(never);
      await mend(flow);
      await sender().send(never, 10_000);
      expect(subjectsTo(maker)).toEqual([]);
      expect(await alertsOf(flow)).toEqual([{ failures: 0, emails: 0, fix: 'account', ended: true }]);

      await breakTrigger(flow, 'call', 'version');
      await pass();
      expect(mailTo(maker)[0]!.text).toContain(VERSION);
    });

    it('and says nothing where another process found it working in between', async () => {
      const { maker, flow } = await flowFor('between');
      await breakTrigger(flow, 'slot', 'account');
      await watch().look(never);
      await db.query(`UPDATE failure_alerts SET trigger_ended_at = now() WHERE workflow_id = $1`, [flow.id]);
      await db.query(
        `UPDATE failure_alerts SET next_email_at = now() - interval '1 minute' WHERE workflow_id = $1`,
        [flow.id],
      );
      await db.query(
        `INSERT INTO failure_emails (alert_id, user_id, number) SELECT id, $2, 1 FROM failure_alerts WHERE workflow_id = $1`,
        [flow.id, maker.id],
      );
      const stillTrue = jest
        .spyOn(sender() as unknown as { stillTrue(): Promise<boolean> }, 'stillTrue')
        .mockResolvedValue(true);
      await mend(flow);
      try {
        await sender().send(never, 1_000);
      } finally {
        stillTrue.mockRestore();
      }
      expect(subjectsTo(maker)).toEqual([]);
      expect(
        (await db.query(`SELECT tries FROM failure_emails WHERE user_id = $1`, [maker.id])).rows,
      ).toEqual([{ tries: 0 }]);
    });

    it('so one whose answer was lost is sent again as it was, and not once the trigger works', async () => {
      const [still, well] = [await flowFor('still'), await flowFor('well')];
      for (const { maker, flow } of [still, well]) {
        silent.add(maker.email);
        await breakTrigger(flow, 'slot', 'account');
        await pass();
        expect(mailTo(maker)).toHaveLength(1);
      }
      silent.clear();
      await mend(well.flow);
      await breakTrigger(still.flow, 'call', 'version', 3 * HOUR);
      await later(7 * HOUR);
      await pass();
      expect([mailTo(still.maker).length, mailTo(well.maker).length]).toEqual([2, 1]);
      expect(mailTo(still.maker)[1]!.text).toBe(mailTo(still.maker)[0]!.text);
    }, 60_000);

    it('so one whose answer was lost is sent again as it was where its workflow’s old failures are forgotten in between', async () => {
      const { maker, flow } = await flowFor('forgotten');
      await fail(flow);
      await breakTrigger(flow, 'slot', 'account');
      await pass();
      await later(7 * DAY - 3 * MINUTE);
      silent.add(maker.email);
      await pass();
      silent.clear();
      await breakTrigger(flow, 'call', 'version', 3 * HOUR);
      await later(7 * MINUTE);
      await pass();
      expect(await alertsOf(flow)).toMatchObject([{ failures: 0, fix: 'version' }]);
      expect(mailTo(maker)).toHaveLength(3);
      expect(mailTo(maker)[1]!.text).toContain(ACCOUNT);
      expect(mailTo(maker)[2]!.text).toBe(mailTo(maker)[1]!.text);
    });
  });

  it('goes to whom the emails about failed runs go, by the same switch', async () => {
    const owner = await person('owner');
    const maker = await person('off');
    const team = await teamOf(owner);
    const [left, off] = [
      await flowOf(maker.id, team, 'Left'),
      await flowOf(maker.id, maker.personalOrg, 'Off'),
    ];
    await http()
      .put(`/api/workflows/${off.id}/failure-emails`)
      .set('Authorization', `Bearer ${maker.session}`)
      .set('X-Org-Id', maker.personalOrg)
      .send({ on: false })
      .expect(200);
    for (const flow of [left, off]) await breakTrigger(flow, 'slot', 'account');
    await pass();
    expect(subjectsTo(maker)).toEqual([]);
    expect(subjectsTo(owner)).toEqual([about(left)]);
    expect(mailTo(owner)[0]!.text).toContain("because you're an owner of “Acme”");
  });

  it('goes to the owners at once where the maker’s address is refused, and says what is wrong by then where it is tried again', async () => {
    const owner = await person('stands-in');
    const maker = await person('unreached');
    const team = await teamOf(owner);
    await addMember(db, team, maker.id, 'member');
    const flow = await flowOf(maker.id, team);
    refused.set(maker.email, { code: 452, message: '4.2.2 Mailbox full' });
    await breakTrigger(flow, 'slot', 'account');
    await pass();
    expect([mailTo(maker).length, mailTo(owner).length]).toEqual([0, 0]);
    refused.set(maker.email, { code: 550, message: '5.1.1 No such user' });
    await breakTrigger(flow, 'call', 'version');
    await later(6 * MINUTE);
    await pass();
    expect([mailTo(maker).length, mailTo(owner).length]).toEqual([0, 1]);
    expect(mailTo(owner)[0]!.text).toContain(VERSION);
  });

  it('one whose workflow somebody holds for a delete holds up no other, and the delete takes its alert along', async () => {
    const [held, other] = [await flowFor('held'), await flowFor('other')];
    for (const { flow } of [held, other]) await breakTrigger(flow, 'slot', 'account');
    await db.query('BEGIN');
    try {
      await db.query(`SELECT 1 FROM workflows WHERE id = $1 FOR UPDATE`, [held.flow.id]);
      await pass();
    } finally {
      await db.query('ROLLBACK');
    }
    expect([mailTo(held.maker).length, mailTo(other.maker).length]).toEqual([0, 1]);
    await pass();
    expect(mailTo(held.maker)).toHaveLength(1);
    await mend(held.flow);
    await db.query(`DELETE FROM workflows WHERE id = $1`, [held.flow.id]);
    expect(await alertsOf(held.flow)).toEqual([]);
  });
});
