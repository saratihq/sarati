import { TEAM_SCOPES } from '../src/auth/scopes';
import { addMember, insertAccount, sessionFor } from './support/accounts';
import { insertAgent, insertApiKey } from './support/api-keys';
import { webhookDoc } from './support/deletion-harness';
import { lastReleaseWithout } from './support/earlier-build';
import { rollbackSuite } from './support/rollback';

const BEFORE_080 = lastReleaseWithout('apps/service/db/migrations/080_team_credentials.sql');
const SECRET_KEY = 'an-e2e-secret-key-for-team-keys-across-a-rollback';
const ENV = {
  MOCK_AUTH: 'false',
  LOCAL_AUTH_ENABLED: 'true',
  SECRET_KEY,
  // Agent sign-in is on, and its tokens are for `/mcp` there: what `insertAgent` writes.
  PUBLIC_BASE_URL: 'http://127.0.0.1',
};
const HELD = Object.keys(TEAM_SCOPES);

interface Answer {
  status: number;
  body: Record<string, unknown>;
}

/** The last release before 080, booted over a shared workspace's key and agent that hold all one may: it finds neither, since both are stored in a form it doesn't know (child processes, password sign-in). */
describe(`a team workspace's keys and agents on going back to ${BEFORE_080.tag} (e2e)`, () => {
  const rollback = rollbackSuite(BEFORE_080.sha, () => undefined);
  let base = '';

  const call = async (
    method: string,
    path: string,
    bearer: string,
    body?: unknown,
    org?: string,
  ): Promise<Answer> => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${bearer}`,
        ...(org ? { 'x-org-id': org } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  };

  it('open nothing there, while a personal key does what it did, and one made there and its run are read here again', async () => {
    const db = rollback.db();
    await rollback.migrate('this');
    let service = await rollback.boot('this', ENV);
    base = service.base;
    const owner = await insertAccount(db, 'owner', SECRET_KEY);
    const member = await insertAccount(db, 'member', SECRET_KEY);
    const team = (await call('POST', '/api/orgs', owner.session, { name: 'Team' })).body.id as string;
    await addMember(db, team, member.id, 'member');
    const made = await call(
      'POST',
      '/api/deploy',
      owner.session,
      { workflow_json: webhookDoc('team flow') },
      team,
    );
    expect(made.status).toBe(201);
    const id = made.body.workflow_id as string;

    const teamKey = await insertApiKey(db, member.id, team, { scopes: HELD });
    const agent = (await insertAgent(db, member.id, team, { scopes: HELD })).token;
    const personalKey = await insertApiKey(db, member.id, member.personalOrg, { scopes: ['workflow:read'] });
    expect((await call('GET', `/api/workflows/${id}`, teamKey)).status).toBe(200);
    await service.crash();

    await rollback.migrate('earlier');
    service = await rollback.boot('earlier', ENV);
    base = service.base;
    const head = async (): Promise<string> =>
      (
        await db.query<{ id: string }>(
          `SELECT head_version_id AS id FROM workflow_branches WHERE workflow_id = $1 AND is_default`,
          [id],
        )
      ).rows[0]!.id;
    const before = await head();
    const changed = webhookDoc('team flow') as { nodes: { parameters: Record<string, unknown> }[] };
    changed.nodes[1]!.parameters = { texts: ['by a team key'] };
    const attempts: [string, string, unknown?][] = [
      ['POST', `/api/workflows/${id}/commit`, { workflow_json: changed, base_version_id: before }],
      ['POST', '/api/deploy', { workflow_json: webhookDoc('another') }],
      ['POST', `/api/workflows/${id}/branches`, { name: 'theirs' }],
      ['GET', `/api/workflows/${id}`],
      ['GET', '/api/runs'],
      ['GET', '/api/connections'],
      ['POST', '/api/runs/from-ir', { workflow_ir: webhookDoc('a run'), dry_run: true }],
      ['POST', `/api/workflows/${id}/invoke`, {}],
    ];
    const opened: string[] = [];
    for (const [method, path, body] of attempts) {
      const { status } = await call(method, path, teamKey, body);
      if (status !== 401) opened.push(`${method} ${path.replace(id, ':id')} ${status}`);
    }
    const initialize = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } },
    };
    for (const [who, bearer] of [
      ['key', teamKey],
      ['agent', agent],
    ] as const) {
      const { status } = await call('POST', '/mcp', bearer, initialize);
      if (status !== 401) opened.push(`${who} /mcp ${status}`);
    }
    expect(opened).toEqual([]);
    expect(await head()).toBe(before);
    expect((await db.query(`SELECT 1 FROM runtime_runs WHERE user_id = $1`, [member.id])).rows).toEqual([]);

    expect((await call('GET', '/api/workflows', personalKey)).status).toBe(200);
    expect(
      (
        await call(
          'GET',
          `/api/workflows/${id}`,
          await sessionFor(db, member.id, SECRET_KEY),
          undefined,
          team,
        )
      ).status,
    ).toBe(200);

    const session = await sessionFor(db, member.id, SECRET_KEY);
    const there = await call('POST', '/api/api-keys', session, {
      name: 'made there',
      scopes: ['workflow:read', 'run:execute'],
    });
    expect(there.status).toBe(201);
    const madeThere = there.body.key as string;
    const run = await call('POST', '/api/runs/from-ir', madeThere, {
      workflow_ir: webhookDoc('a run'),
      dry_run: true,
    });
    expect(run.status).toBe(201);
    const runId = run.body.run_id as string;
    await service.crash();

    await rollback.migrate('this');
    base = (await rollback.boot('this', ENV)).base;
    expect(await call('GET', `/api/runs/${runId}`, madeThere)).toMatchObject({
      status: 200,
      body: { dry_run: true, outputs: { shape: 'ok' } },
    });
    expect((await call('GET', `/api/workflows/${id}`, teamKey)).status).toBe(200);
    const { rows: started } = await db.query(
      `SELECT started_by_kind, started_by_id FROM runtime_runs WHERE user_id = $1`,
      [member.id],
    );
    expect(started).toEqual([{ started_by_kind: null, started_by_id: null }]);
  }, 300_000);
});
