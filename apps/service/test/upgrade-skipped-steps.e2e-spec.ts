import type { AgainOffer } from '../src/run-again/offer';
import { lastReleaseWithout } from './support/earlier-build';
import { ir, irNode } from './support/golden-docs';
import { chain, edgeOn } from './support/limits-fixture';
import { rollbackSuite } from './support/rollback';

/** The release whose runs settle each skipped step as its turn comes, the one before `skippedStepsFirst`. */
const BY_TURN = lastReleaseWithout('apps/service/db/migrations/091_run_again.sql');
const UNKNOWN = 'points at unknown step "skipped"';

interface Run {
  run_id: string;
  workflow_id: string;
  status: string;
  error: string | null;
  again: boolean;
}

/** An If reads a step on the way the run did not take, one added after it (child processes, DBOS on, mock auth). */
describe(`runs that read a skipped step, from ${BY_TURN.tag} to this build and back (e2e)`, () => {
  const asked = new Map<string, number>();
  const release = rollbackSuite(
    BY_TURN.sha,
    (req, res) => {
      asked.set(req.url!, (asked.get(req.url!) ?? 0) + 1);
      res.setHeader('content-type', 'application/json');
      setTimeout(() => res.end('{"ok":true}'), req.url!.startsWith('/busy') ? 2_000 : 0);
    },
    { startsOn: 'earlier' },
  );
  const { post, eventually } = release;
  const times = (...paths: string[]): number[] => paths.map((path) => asked.get(path) ?? 0);
  let base = '';

  const boot = async (build: 'this' | 'earlier') => {
    if (build === 'this') await release.migrate('this');
    const service = await release.boot(build);
    base = service.base;
    return service;
  };

  const hook = irNode('trigger', 'orchestr:webhook', {});
  const send = (id: string, path: string) =>
    irNode(id, 'http.send_request', { method: 'POST', url: release.fixtureUrl(path), body: {} });
  const wait = irNode('ok', 'orchestr:wait_for_event', { topic: 'ok', timeout_minutes: 30 });
  const when = (id: string, left: unknown, op: string, right?: unknown) =>
    irNode(id, 'orchestr:if', { left, op, right });
  const reads = when('reads', '{{skipped.status}}', 'ne', 100);

  const deploy = async (name: string, nodes: unknown[], edges: unknown[]): Promise<string> => {
    const made = await post('/api/deploy', { workflow_json: { ...ir(nodes, edges), name } });
    expect(made.status).toBe(201);
    return ((await made.json()) as { workflow_id: string }).workflow_id;
  };

  const runsOf = async (workflow: string): Promise<Run[]> =>
    (
      await release.db().query<Run>(
        `SELECT run_id, workflow_id, status, error, to_jsonb(r) ->> 'again_of' IS NOT NULL AS again
             FROM runtime_runs r WHERE workflow_id = $1 ORDER BY started_at`,
        [workflow],
      )
    ).rows;

  /** The newest run of `workflow`, once there are `count` and it has come to `status`. */
  const newest = async (workflow: string, status: string, count: number): Promise<Run> =>
    (
      await eventually(
        () => runsOf(workflow),
        (runs) => runs.length === count && runs.at(-1)!.status === status,
        `run ${count} of ${workflow} ${status}`,
      )
    ).at(-1)!;

  const start = async (workflow: string, body: object = {}): Promise<void> => {
    expect((await post(`/api/hooks/${workflow}/production`, body)).status).toBe(202);
  };
  const decide = async ({ run_id }: Run): Promise<void> => {
    const decided = { topic: 'ok', step_key: 'ok', payload: { approved: true } };
    await eventually(
      async () => (await post(`/api/runs/${run_id}/events`, decided)).status,
      (status) => status === 200,
      'the decision taken',
    );
  };
  const goOn = async ({ run_id }: Run): Promise<void> => {
    const { versions } = (await (await fetch(`${base}/api/runs/${run_id}/again`)).json()) as AgainOffer;
    const { version_id, variables, in_the_way } = versions[0]!;
    expect(in_the_way).toBeNull();
    expect((await post(`/api/runs/${run_id}/again`, { version_id, from: 'failure', variables })).status).toBe(
      201,
    );
  };

  /** Whether each run's saved arguments carry the mark, by run id. */
  const marks = async (): Promise<Record<string, boolean>> => {
    const dbos = await release.systemDb();
    try {
      const { rows } = await dbos.query<{ id: string; inputs: string }>(
        `SELECT workflow_uuid AS id, inputs FROM dbos.workflow_status`,
      );
      return Object.fromEntries(
        rows.map(({ id, inputs }) => [
          id.slice(id.indexOf(':') + 1),
          inputs.includes('"skippedStepsFirst":true'),
        ]),
      );
    } finally {
      await dbos.end();
    }
  };

  it('fails a run of before as it did there and goes on with Run again, doing nothing twice, runs a new one through, and leaves nothing done twice on going back', async () => {
    let service = await boot('earlier');
    const straight = await deploy(
      'Order',
      [
        hook,
        send('charge', '/charge/{{trigger.body.order}}'),
        wait,
        when('check', '{{trigger.body.paid}}', 'truthy'),
        reads,
        send('after', '/after/{{trigger.body.order}}'),
        send('skipped', '/never'),
      ],
      [
        ...chain(['trigger', 'charge', 'ok', 'check']),
        edgeOn('check', 'skipped', 0),
        edgeOn('check', 'reads', 1),
        edgeOn('reads', 'after', 0),
      ],
    );
    const loop = await deploy(
      'Rows',
      [
        hook,
        irNode('each', 'orchestr:loop', { items: '{{trigger.body.rows}}' }),
        send('sent', '/sent/{{item}}'),
        when('check', '{{item}}', 'eq', 'a'),
        reads,
        send('told', '/told/{{item}}'),
        send('skipped', '/other/{{item}}'),
        send('end', '/end'),
      ],
      [
        edgeOn('trigger', 'each'),
        edgeOn('each', 'sent', 0),
        edgeOn('each', 'end', 1),
        edgeOn('sent', 'check'),
        edgeOn('check', 'skipped', 0),
        edgeOn('check', 'reads', 1),
        edgeOn('reads', 'told', 0),
      ],
    );
    const child = await deploy(
      'Receipt',
      [
        irNode('trigger', 'orchestr:tool_trigger', {
          tool_name: 'receipt',
          description: 'Sends it',
          inputs: [{ name: 'order', type: 'string', description: 'which', required: true }],
        }),
        when('check', '{{trigger.paid}}', 'truthy'),
        reads,
        send('receipt', '/receipt/{{trigger.order}}'),
        send('skipped', '/never'),
      ],
      [
        edgeOn('trigger', 'check'),
        edgeOn('check', 'skipped', 0),
        edgeOn('check', 'reads', 1),
        edgeOn('reads', 'receipt', 0),
      ],
    );
    const calls = await deploy(
      'Calls',
      [
        hook,
        wait,
        irNode('call', 'orchestr:call_workflow', {
          workflow_id: child,
          input: { order: '{{trigger.body.order}}' },
        }),
      ],
      chain(['trigger', 'ok', 'call']),
    );
    const passed = await deploy(
      'Passed',
      [
        hook,
        when('check', '{{trigger.body.paid}}', 'truthy'),
        reads,
        send('before', '/before'),
        wait,
        send('last', '/last'),
        send('skipped', '/never'),
      ],
      [
        edgeOn('trigger', 'check'),
        edgeOn('check', 'skipped', 0),
        edgeOn('check', 'reads', 1),
        edgeOn('reads', 'before', 0),
        ...chain(['before', 'ok', 'last']),
      ],
    );
    const busy = Array.from({ length: 7 }, (_, i) => send(`busy${i}`, `/busy/${i}`));
    const handled = await deploy(
      'Handled',
      [
        hook,
        ...busy,
        when('check', '{{trigger.body.paid}}', 'truthy'),
        send('tells', '/tells/{{skipped.status}}'),
        send('skipped', '/never'),
        send('instead', '/instead'),
        send('told', '/told'),
        irNode('stop', 'orchestr:code', { language: 'js', code: 'throw new Error("stopped");' }),
      ],
      [
        ...busy.map(({ id }) => edgeOn('trigger', id)),
        edgeOn('trigger', 'check'),
        edgeOn('check', 'skipped', 0),
        edgeOn('check', 'tells', 1),
        edgeOn('tells', 'told', 0),
        edgeOn('tells', 'instead', 0, 'error'),
        edgeOn('busy0', 'stop'),
      ],
    );
    const plain = await deploy(
      'Plain',
      [hook, send('first', '/first'), wait, send('second', '/second')],
      chain(['trigger', 'first', 'ok', 'second']),
    );

    // Failed there, and still under way there as it is upgraded.
    await start(loop, { rows: ['a', 'b'] });
    expect((await newest(loop, 'error', 1)).error).toContain(UNKNOWN);
    await start(handled);
    expect((await newest(handled, 'error', 1)).error).toContain('stopped');
    expect(times('/busy/0', '/tells/', '/told', '/instead')).toEqual([1, 0, 0, 1]);
    await start(straight, { order: 'waits' });
    await newest(straight, 'waiting', 1);
    await start(calls, { order: 'waits' });
    await newest(calls, 'waiting', 1);
    await service.crash();

    service = await boot('this');
    const before = Object.keys(await marks());
    for (const workflow of [straight, calls]) {
      await decide(await newest(workflow, 'waiting', 1));
      expect((await newest(workflow, 'error', 1)).error).toContain(UNKNOWN);
    }
    expect(times('/charge/waits', '/after/waits', '/receipt/waits')).toEqual([1, 0, 0]);

    for (const workflow of [straight, loop, calls]) {
      await goOn((await runsOf(workflow))[0]!);
      expect(await newest(workflow, 'completed', 2)).toMatchObject({ again: true });
    }
    expect(times('/charge/waits', '/after/waits', '/receipt/waits')).toEqual([1, 1, 1]);
    expect(times('/sent/a', '/other/a', '/sent/b', '/told/b', '/told/a', '/end')).toEqual([1, 1, 1, 1, 0, 1]);

    // Its error way was gone, so the step that failed there isn't done now that it could be.
    await goOn((await runsOf(handled))[0]!);
    expect((await newest(handled, 'error', 2)).error).toContain('stopped');
    expect(times('/busy/0', '/tells/', '/told', '/instead')).toEqual([1, 0, 0, 1]);

    for (const workflow of [straight, calls]) {
      await start(workflow, { order: 'new' });
      await decide(await newest(workflow, 'waiting', 3));
      await newest(workflow, 'completed', 3);
    }
    expect(times('/charge/new', '/after/new', '/receipt/new', '/never')).toEqual([1, 1, 1, 0]);

    await start(straight, { order: 'back' });
    await newest(straight, 'waiting', 4);
    for (const workflow of [passed, plain]) {
      await start(workflow);
      await newest(workflow, 'waiting', 1);
    }
    const marked = Object.entries(await marks());
    expect(marked.filter(([, mark]) => !mark).map(([run]) => run)).toEqual(expect.arrayContaining(before));
    expect(marked.filter(([, mark]) => !mark)).toHaveLength(before.length);
    expect(marked.length).toBeGreaterThan(before.length + 6);
    await service.crash();

    // Back there: one that has passed such an If ends as it is taken up, one before it as it comes to it, one without it goes on.
    service = await boot('earlier');
    expect((await newest(passed, 'error', 1)).error).toContain(UNKNOWN);
    await decide((await runsOf(straight)).at(-1)!);
    expect((await newest(straight, 'error', 4)).error).toContain(UNKNOWN);
    await decide((await runsOf(plain)).at(-1)!);
    await newest(plain, 'completed', 1);
    expect(times('/charge/back', '/after/back', '/before', '/last')).toEqual([1, 0, 1, 0]);
    expect(times('/first', '/second')).toEqual([1, 1]);
    await service.crash();

    service = await boot('this');
    await goOn((await runsOf(straight)).at(-1)!);
    await newest(straight, 'completed', 5);
    // That release marked its open wait as one the run went on from, which its record denies: nobody is offered to do it twice.
    const [{ run_id }] = (await runsOf(passed)) as [Run];
    const offer = (await (await fetch(`${base}/api/runs/${run_id}/again`)).json()) as AgainOffer;
    expect(offer).toMatchObject({ versions: [], refusal: 'cannot_tell' });
    expect(times('/charge/back', '/after/back', '/before', '/last', '/never')).toEqual([1, 1, 1, 0, 0]);
    await service.crash();
  }, 300_000);

  it('finds a skipped step empty here whichever was added first: an If, a Switch, an action; a loop over it is told that it got nothing', async () => {
    const service = await boot('this');
    const isNot = { left: '{{skipped.status}}', op: 'ne', right: 100 };
    const readers = {
      if: reads,
      switch: irNode('reads', 'orchestr:switch', { cases: [isNot] }),
      action: irNode('reads', 'text.concat', { texts: ['got {{skipped.status}}'] }),
      loop: irNode('reads', 'orchestr:loop', { items: '{{skipped.body}}' }),
    };
    const ends: Record<string, string> = {};
    for (const [kind, reader] of Object.entries(readers)) {
      const skipped = send('skipped', '/never');
      const said = send('said', `/said/${kind}`);
      for (const [order, both] of [
        ['before', [skipped, reader]],
        ['after', [reader, skipped]],
      ] as const) {
        const run_id = `${kind}-${order}`;
        const drawn = ir(
          [hook, when('check', false, 'truthy'), ...both, said],
          [
            edgeOn('trigger', 'check'),
            edgeOn('check', 'skipped', 0),
            edgeOn('check', 'reads', 1),
            edgeOn('reads', 'said', 0),
          ],
        );
        expect((await post('/api/runs/async', { run_id, workflow_ir: drawn })).status).toBe(201);
        const run = await eventually(
          async () => (await release.runs())[run_id],
          (now) => now?.status === 'completed' || now?.status === 'error',
          `${run_id} ending`,
        );
        ends[run_id] = run!.error ?? run!.status;
      }
    }
    const nothing = expect.stringContaining(
      'The loop "reads" has no list to go through: its Items gave nothing.',
    );
    expect(ends).toEqual({
      ...{ 'if-before': 'completed', 'if-after': 'completed' },
      ...{ 'switch-before': 'completed', 'switch-after': 'completed' },
      ...{ 'action-before': 'completed', 'action-after': 'completed' },
      ...{ 'loop-before': nothing, 'loop-after': nothing },
    });
    expect(times('/said/if', '/said/switch', '/said/action', '/said/loop', '/never')).toEqual([
      2, 2, 2, 0, 0,
    ]);
    await service.crash();
  }, 120_000);
});
