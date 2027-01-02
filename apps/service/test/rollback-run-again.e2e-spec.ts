import type { AgainOffer } from '../src/run-again/offer';
import { lastReleaseWithout } from './support/earlier-build';
import { ir, irNode } from './support/golden-docs';
import { chain } from './support/limits-fixture';
import { rollbackSuite } from './support/rollback';

const BEFORE_091 = lastReleaseWithout('apps/service/db/migrations/091_run_again.sql');

/** What an app was asked at each path: the order it was asked for, and the request's key. */
type Asked = Map<string, Array<{ order: string; key: unknown }>>;

/** A run that runs a failed one again: killed with a step in flight, then taken to the release before and back (child processes, DBOS on, mock auth). */
describe(`a failed run run again, across a kill and a rollback to ${BEFORE_091.tag} (e2e)`, () => {
  const asked: Asked = new Map();
  let mail: 'refuses' | 'hangs' | 'works' = 'refuses';
  const rollback = rollbackSuite(BEFORE_091.sha, (req, res) => {
    const [, path, order] = req.url!.split('/');
    asked.set(path!, [...(asked.get(path!) ?? []), { order: order!, key: req.headers['idempotency-key'] }]);
    if (path === 'mail' && mail === 'hangs') return;
    res.statusCode = path === 'mail' && mail === 'refuses' ? 422 : 200;
    res.setHeader('content-type', 'application/json').end('{"ok":true}');
  });
  const { post, eventually } = rollback;
  const timesOf = (path: string, order: string): number =>
    (asked.get(path) ?? []).filter((one) => one.order === order).length;

  interface Run {
    run_id: string;
    status: string;
    again: boolean;
  }
  const runs = async (): Promise<Run[]> =>
    (
      await rollback
        .db()
        .query<Run>(
          `SELECT run_id, status, again_of IS NOT NULL AS again FROM runtime_runs ORDER BY started_at`,
        )
    ).rows;
  const statuses = async (again: boolean): Promise<string[]> =>
    (await runs()).filter((run) => run.again === again).map(({ status }) => status);

  it('does nothing twice that was done, sends the request that was cut off with its key, stands still there and goes on back here', async () => {
    const send = (id: string) =>
      irNode(id, 'http.send_request', {
        method: 'POST',
        url: rollback.fixtureUrl(`/${id}/{{trigger.body.order}}`),
      });
    const wait = irNode('ok', 'orchestr:wait_for_event', { topic: 'ok', timeout_minutes: 10 });
    const drawn = ir(
      [irNode('trigger', 'orchestr:webhook', {}), send('charge'), send('mail'), wait, send('after')],
      chain(['trigger', 'charge', 'mail', 'ok', 'after']),
    );
    let service = await rollback.boot('this');
    const made = await post('/api/deploy', { workflow_json: { ...drawn, name: 'New order' } });
    const { workflow_id: workflow } = (await made.json()) as { workflow_id: string };
    for (const order of ['there', 'back']) {
      expect((await post(`/api/hooks/${workflow}/production`, { order })).status).toBe(202);
    }
    await eventually(
      () => statuses(false),
      (now) => now.join() === 'error,error',
      'both runs failing',
    );
    mail = 'hangs';
    const failed = await runs();
    for (const { run_id } of failed) {
      const at = `/api/runs/${run_id}/again`;
      const { versions } = (await (await fetch(`${service.base}${at}`)).json()) as AgainOffer;
      const { version_id, variables } = versions[0]!;
      expect((await post(at, { version_id, from: 'failure', variables })).status).toBe(201);
    }
    await eventually(
      () => Promise.resolve(asked.get('mail')!.length),
      (calls) => calls === 4,
      'the mail of both new runs in flight',
    );
    await service.crash();

    mail = 'works';
    service = await rollback.boot('this');
    await eventually(
      () => statuses(true),
      (now) => now.join() === 'waiting,waiting',
      'both new runs waiting',
    );
    for (const order of ['there', 'back']) {
      expect(timesOf('charge', order)).toBe(1);
      const keys = asked
        .get('mail')!
        .filter((one) => one.order === order)
        .map(({ key }) => key);
      expect(keys).toHaveLength(3);
      expect(keys[2]).toBe(keys[1]);
      expect(keys[1]).not.toBe(keys[0]);
    }
    await service.crash();

    service = await rollback.boot('earlier');
    await service.logged('DBOS launched (');
    const news = (await runs()).filter(({ again }) => again).map(({ run_id }) => run_id);
    const shown = (await (await fetch(`${service.base}/api/runs/${news[0]}`)).json()) as { status: string };
    expect(shown.status).toBe('waiting');
    const decide = (run: string): Promise<Response> =>
      post(`/api/runs/${run}/events`, { topic: 'ok', step_key: 'ok', payload: { approved: true } });
    expect((await decide(news[0]!)).status).toBe(200);
    await new Promise((later) => setTimeout(later, 3_000));
    expect(await statuses(true)).toEqual(['waiting', 'waiting']);
    expect(asked.get('after')).toBeUndefined();
    await service.crash();

    await rollback.boot('this');
    await eventually(
      async () => (await decide(news[1]!)).status,
      (status) => status === 200,
      'the other decision taken',
    );
    await eventually(
      () => statuses(true),
      (now) => now.join() === 'completed,completed',
      'both new runs completing',
    );
    for (const order of ['there', 'back']) {
      expect(['charge', 'mail', 'after'].map((path) => timesOf(path, order))).toEqual([1, 3, 1]);
    }
  }, 300_000);
});
