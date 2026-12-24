import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage } from '@nestjs/throttler';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { listenOnLoopback } from './support/listen';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

type Doc = Record<string, unknown>;

interface Step {
  id: string;
  /** Its id, unless it says another. */
  name?: string;
  subject?: string;
  /** Nothing leads to it, as when the step before it was deleted. */
  loose?: boolean;
}

/** A trigger wired to each of `steps` in turn, but for a loose one. */
const chain = (steps: Step[]): Doc => ({
  version: '1',
  name: 'Conflicts',
  description: '',
  nodes: [
    { id: 'trigger', name: 'Trigger', node_type: 'orchestr:trigger', parameters: {} },
    ...steps.map((s) => ({
      id: s.id,
      name: s.name ?? s.id,
      node_type: 'text.concat',
      parameters: { subject: s.subject ?? 'base' },
    })),
  ].map((n, i) => ({ type_version: 1, position: { x: i * 300, y: 0 }, metadata: {}, ...n })),
  edges: steps.flatMap((s, i) =>
    s.loose
      ? []
      : {
          id: `to-${s.id}`,
          source_node_id: steps[i - 1]?.id ?? 'trigger',
          source_port: 0,
          target_node_id: s.id,
          target_port: 0,
          port_type: 'main',
        },
  ),
  settings: { execution_order: 'v1', extra: {} },
  metadata: { engine: 'orchestr' },
});

const DOORS = ['the review', 'Merge into main'] as const;

interface BranchState {
  version: string;
  steps: string[];
  wires: string[];
}

/** What each pick in the conflict resolver lands, through both merge doors. */
describe('resolving merge conflicts (e2e, isolated DB, mock auth)', () => {
  let app: INestApplication;

  const http = (): ReturnType<typeof request> => request(app.getHttpServer());

  beforeAll(async () => {
    process.env.DATABASE_URL = await createE2eDatabase(ADMIN_URL);
    process.env.PGBOSS_ENABLED = 'false';
    process.env.MOCK_AUTH = 'true';

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ThrottlerStorage)
      .useValue({
        increment: () =>
          Promise.resolve({ totalHits: 1, timeToExpire: 60, isBlocked: false, timeToBlockExpire: 0 }),
      })
      .compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await listenOnLoopback(app);
    await http().get('/api/auth/me').expect(200);
  }, 30_000);

  afterAll(async () => {
    await app.close();
    process.env.DATABASE_URL = ADMIN_URL;
    process.env.MOCK_AUTH = 'false';
  });

  /** `base` on main, then `lane` and `main` each saved their own way, with a review of lane open. */
  async function diverged(base: Step[], lane: Step[], main: Step[]) {
    const wf = (
      await http()
        .post('/api/deploy')
        .send({ workflow_json: chain(base) })
        .expect(201)
    ).body.workflow_id as string;
    const url = `/api/workflows/${wf}`;
    const save = (branch: string, steps: Step[]): request.Test =>
      http()
        .post(`${url}/commit`)
        .send({ workflow_json: chain(steps), branch })
        .expect(201);
    await http().post(`${url}/branches`).send({ name: 'lane' }).expect(201);
    await save('lane', lane);
    await save('main', main);
    const review = (
      await http()
        .post(`${url}/reviews`)
        .send({ source_branch: 'lane', target_branch: 'main', title: 'Lane' })
        .expect(201)
    ).body.id as string;

    /** A branch's steps as `id=subject`, and its wires as `from>to`. */
    const stateOf = async (branch: string): Promise<BranchState> => {
      const { head } = (await http().get(`${url}/branches/${branch}/head`).expect(200)).body;
      const doc = head as {
        nodes: Array<{ id: string; parameters: { subject?: string } }>;
        edges: Array<{ source_node_id: string; target_node_id: string }>;
      };
      return {
        version: head.version_id,
        steps: doc.nodes
          .filter((n) => n.id !== 'trigger')
          .map((n) => `${n.id}=${n.parameters.subject}`)
          .sort(),
        wires: doc.edges.map((e) => `${e.source_node_id}>${e.target_node_id}`).sort(),
      };
    };

    return {
      merge: async (door: (typeof DOORS)[number], resolutions?: Doc[], status = 201): Promise<Doc> => {
        const picks = {
          source_version_id: (await stateOf('lane')).version,
          target_version_id: (await stateOf('main')).version,
          resolutions,
        };
        const merged =
          door === 'the review'
            ? http().post(`${url}/reviews/${review}/merge`).send(picks)
            : http()
                .post(`${url}/branches/lane/merge`)
                .send({ target_branch: 'main', ...picks });
        return (await merged.expect(status)).body;
      },
      reviewStatus: async (): Promise<string> =>
        (await http().get(`${url}/reviews/${review}`).expect(200)).body.status,
      main: () => stateOf('main'),
      heads: async (): Promise<{ lane: BranchState; main: BranchState }> => ({
        lane: await stateOf('lane'),
        main: await stateOf('main'),
      }),
    };
  }

  describe.each(DOORS)('from %s', (door) => {
    it.each([
      ['source', 'theirs'],
      ['target', 'ours'],
    ])(
      'picking %s on a field both sides changed lands that side, and the rest of the branch',
      async (choice, kept) => {
        const m = await diverged(
          [{ id: 'send' }, { id: 'log' }],
          [
            { id: 'send', subject: 'theirs' },
            { id: 'log', subject: 'lane only' },
          ],
          [{ id: 'send', subject: 'ours' }, { id: 'log' }],
        );
        const before = await m.heads();
        expect(await m.merge(door)).toMatchObject({
          status: 'conflicts',
          conflicts: [{ node_id: 'send', kind: 'field', field_path: 'parameters.subject' }],
        });
        expect(await m.heads()).toEqual(before);
        expect(await m.reviewStatus()).toBe('open');

        expect(
          await m.merge(door, [{ node_id: 'send', field_path: 'parameters.subject', choice }]),
        ).toMatchObject({ status: 'merged' });
        expect((await m.main()).steps).toEqual(['log=lane only', `send=${kept}`]);
        expect(await m.reviewStatus()).toBe('merged');
      },
    );

    describe.each([
      ['source', [], [{ id: 'send', subject: 'edited' }]],
      ['target', [{ id: 'send', subject: 'edited' }], []],
    ] as Array<[string, Step[], Step[]]>)(
      'a step edited on one side and deleted on the %s',
      (deletedOn, lane, main) => {
        it.each([
          ['keep', ['send=edited'], ['trigger>send']],
          ['delete', [], []],
        ])('%s lands it whole, wiring included', async (choice, steps, wires) => {
          const m = await diverged([{ id: 'send' }], lane, main);
          expect(await m.merge(door)).toMatchObject({
            status: 'conflicts',
            conflicts: [{ node_id: 'send', kind: 'edit_delete', field_path: null, deleted_on: deletedOn }],
          });
          expect(await m.merge(door, [{ node_id: 'send', field_path: null, choice }])).toMatchObject({
            status: 'merged',
          });
          expect(await m.main()).toMatchObject({ steps, wires });
          expect(await m.reviewStatus()).toBe('merged');
        });
      },
    );

    describe.each(['source', 'target'])(
      'a step with another after it, edited on one side and deleted on the %s',
      (deletedOn) => {
        const base = [{ id: 'send' }, { id: 'log' }];
        const edited = [{ id: 'send', subject: 'edited' }, { id: 'log' }];

        it.each([
          ['keep', 'left loose', [{ id: 'log', loose: true }], ['send>log', 'trigger>send']],
          ['delete', 'left loose', [{ id: 'log', loose: true }], []],
          ['delete', 'joined to the step before', [{ id: 'log' }], ['trigger>log']],
        ] as Array<[string, string, Step[], string[]]>)(
          '%s, with the next step %s by the deletion',
          async (choice, _, deleted, wires) => {
            const [lane, main] = deletedOn === 'source' ? [deleted, edited] : [edited, deleted];
            const m = await diverged(base, lane, main);
            const log = {
              node_id: 'log',
              node_name: 'log',
              name_shared: false,
              from: ['send'],
              unless_picked: [],
            };
            const leftAlone = deleted[0]!.loose ? [log] : [];
            const before = await m.heads();
            expect(await m.merge(door)).toMatchObject({
              status: 'conflicts',
              conflicts: [{ node_id: 'send', kind: 'edit_delete', deleted_on: deletedOn }],
              steps_left_alone: leftAlone,
            });
            expect(await m.heads()).toEqual(before);

            expect(await m.merge(door, [{ node_id: 'send', field_path: null, choice }])).toMatchObject({
              status: 'merged',
            });
            expect(await m.main()).toMatchObject({
              steps: choice === 'keep' ? ['log=base', 'send=edited'] : ['log=base'],
              wires,
            });
          },
        );
      },
    );

    it('says which steps share a name with another, one without a conflict too, and which conflict a refused choice is about', async () => {
      const steps = (mail: string, log: string): Step[] => [
        { id: 'mail_1', name: 'Send', subject: mail },
        { id: 'mail_2', name: 'Send' },
        { id: 'log', subject: log },
      ];
      const m = await diverged(steps('base', 'base'), steps('theirs', 'theirs'), steps('ours', 'ours'));
      const before = await m.heads();
      const { conflicts } = await m.merge(door);
      expect(conflicts).toMatchObject([
        { node_id: 'log', node_name: 'log', name_shared: false },
        { node_id: 'mail_1', node_name: 'Send', name_shared: true },
      ]);

      const log = { node_id: 'log', field_path: 'parameters.subject', choice: 'source' };
      const about = { node_id: 'mail_1', field_path: 'parameters.subject' };
      expect(await m.merge(door, [log, { ...about, choice: 'custom' }], 400)).toMatchObject({
        conflict: about,
      });
      expect(await m.heads()).toEqual(before);
    });

    it('resolving only some of the conflicts lands nothing, until every one is resolved', async () => {
      const m = await diverged(
        [{ id: 'send' }, { id: 'log' }],
        [{ id: 'send', subject: 'theirs' }],
        [
          { id: 'send', subject: 'ours' },
          { id: 'log', subject: 'edited' },
        ],
      );
      const before = await m.heads();
      const send = { node_id: 'send', field_path: 'parameters.subject', choice: 'target' };
      const partial = await m.merge(door, [send]);
      expect(partial.status).toBe('conflicts');
      expect(partial.conflicts).toEqual([expect.objectContaining({ node_id: 'log', kind: 'edit_delete' })]);
      expect(await m.heads()).toEqual(before);
      expect(await m.reviewStatus()).toBe('open');

      expect(await m.merge(door, [send, { node_id: 'log', field_path: null, choice: 'keep' }])).toMatchObject(
        { status: 'merged' },
      );
      expect((await m.main()).steps).toEqual(['log=edited', 'send=ours']);
    });
  });
});
