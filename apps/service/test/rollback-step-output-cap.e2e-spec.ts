import { ir, irNode } from './support/golden-docs';
import { lastReleaseWithout } from './support/earlier-build';
import { edgeOn } from './support/limits-fixture';
import { MOCK_USER_ID, rollbackSuite } from './support/rollback';

const BEFORE_CAP = lastReleaseWithout('apps/service/src/runtime/step-output-cap.ts');
const TOO_LARGE =
  'Step returned too much data: more than 64 KB, the most one step may return (STEP_OUTPUT_MAX_BYTES).';

/** A step this build refused for its size, across a rollback to the last release before the cap and back (child processes, DBOS on, mock auth). */
describe(`a step refused for its size across a rollback to ${BEFORE_CAP.tag} and back (e2e)`, () => {
  const hits = new Map<string, number>();
  const rollback = rollbackSuite(BEFORE_CAP.sha, (req, res) => {
    const path = req.url ?? '';
    hits.set(path, (hits.get(path) ?? 0) + 1);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(path === '/big' ? { data: 'x'.repeat(100_000) } : { ok: true }));
  });
  const scoped = `${MOCK_USER_ID}:refused`;
  const run = async () =>
    (await rollback.db().query<{ status: string }>(`SELECT status FROM runtime_runs WHERE id = $1`, [scoped]))
      .rows[0];
  const steps = async () =>
    (
      await rollback
        .db()
        .query<{ node_id: string; status: string; error: string | null }>(
          `SELECT node_id, status, error FROM runtime_run_steps WHERE run_id = $1 ORDER BY started_at, node_id`,
          [scoped],
        )
    ).rows;

  it('a step this build refused for its size stays refused under the release before the cap, and back here', async () => {
    let service = await rollback.boot('this', { STEP_OUTPUT_MAX_BYTES: '65536' });
    const started = await rollback.post('/api/runs/async', {
      run_id: 'refused',
      workflow_ir: ir(
        [
          irNode('big', 'http.send_request', {
            method: 'GET',
            url: rollback.fixtureUrl('/big'),
            onError: 'continue',
          }),
          irNode('next', 'text.concat', { texts: ['next'], separator: '' }),
          irNode('gate', 'orchestr:wait_for_event', { topic: 'gate', timeout_ms: 600_000 }),
          irNode('after', 'text.concat', { texts: ['after'], separator: '' }),
        ],
        [edgeOn('big', 'next'), edgeOn('next', 'gate'), edgeOn('gate', 'after')],
      ),
    });
    expect(started.status).toBe(201);
    await rollback.eventually(run, (r) => r?.status === 'waiting', 'the run parked after the refused step');
    const refused = await steps();
    expect(refused.find((s) => s.node_id === 'big')).toMatchObject({
      status: 'error',
      error: expect.stringContaining(TOO_LARGE),
    });
    await service.crash();

    service = await rollback.boot('earlier');
    await service.logged('Recovering 1 workflows');
    expect((await rollback.workflows()).refused).toBe('PENDING');
    expect(await run()).toMatchObject({ status: 'waiting' });
    // Its replay writes the rows again: running, then as they ended.
    await rollback.eventually(
      steps,
      (now) => JSON.stringify(now) === JSON.stringify(refused),
      'every step as it was under this build',
    );
    await service.crash();

    service = await rollback.boot('this', { STEP_OUTPUT_MAX_BYTES: '65536' });
    const sent = await rollback.post('/api/runs/refused/events', { topic: 'gate', payload: {} });
    expect(sent.status).toBe(200);
    await rollback.eventually(run, (r) => r?.status === 'completed', 'the run completing back on this build');

    expect(hits.get('/big')).toBe(1);
    const done = await steps();
    expect(done.find((s) => s.node_id === 'big')).toEqual(refused.find((s) => s.node_id === 'big'));
    expect(done.map((s) => [s.node_id, s.status])).toEqual(
      expect.arrayContaining([
        ['next', 'completed'],
        ['after', 'completed'],
      ]),
    );
    await service.crash();
  }, 300_000);
});
