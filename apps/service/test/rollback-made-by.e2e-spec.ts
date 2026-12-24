import { unfinishedTombstone } from '../src/accounts/account-deletion.sql';
import { recordCredentialMade } from '../src/auth/credential-events';
import { TEAM_SCOPES } from '../src/auth/scopes';
import { sqlOverClient } from '../src/database/sql-port';
import { addMember, insertAccount, sessionFor, type Account } from './support/accounts';
import { insertApiKey } from './support/api-keys';
import { columnsHolding } from './support/columns-holding';
import { webhookDoc } from './support/deletion-harness';
import { lastReleaseWithout } from './support/earlier-build';
import { rollbackSuite } from './support/rollback';

const BEFORE_081 = lastReleaseWithout('apps/service/db/migrations/081_made_by.sql');
const SECRET_KEY = 'an-e2e-secret-key-for-makers-across-a-rollback';
const ENV = { MOCK_AUTH: 'false', LOCAL_AUTH_ENABLED: 'true', SECRET_KEY };
const USED = 'Used 6630';
const UNUSED = 'Unused 6631';
const CLOSED = 'Closed 6632';

/** A workflow a key may call, whose second step says `text`. */
const flow = (text: string): Record<string, unknown> => {
  const doc = webhookDoc('flow') as { nodes: { node_type: string; parameters: Record<string, unknown> }[] };
  doc.nodes[0]!.node_type = 'orchestr:tool_trigger';
  doc.nodes[0]!.parameters = { tool_name: 'flow', description: 'Runs the flow', inputs: [] };
  doc.nodes[1]!.parameters = { texts: [text] };
  return doc;
};

interface Answer {
  status: number;
  body: Record<string, unknown>;
}

/** The last release before 081, which knows no maker, reading what a key made here and deleting its person's account (child processes, password sign-in). */
describe(`what a key made, on going back to ${BEFORE_081.tag} (e2e)`, () => {
  const rollback = rollbackSuite(BEFORE_081.sha, () => undefined);
  let base = '';
  let team = '';

  const call = async (method: string, path: string, bearer: string, body?: unknown): Promise<Answer> => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${bearer}`,
        ...(team ? { 'x-org-id': team } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  };
  const ok = async (...request: Parameters<typeof call>): Promise<Record<string, unknown>> => {
    const { status, body } = await call(...request);
    if (status >= 300)
      throw new Error(`${request[0]} ${request[1]} answered ${status}: ${JSON.stringify(body)}`);
    return body;
  };

  it('is read there, and an account deleted there leaves no key’s name once this version is back', async () => {
    const db = rollback.db();
    await rollback.migrate('this');
    let service = await rollback.boot('this', ENV);
    base = service.base;
    const owner = await insertAccount(db, 'owner', SECRET_KEY);
    const priya = await insertAccount(db, 'priya', SECRET_KEY);
    const quiet = await insertAccount(db, 'quiet', SECRET_KEY);
    const outlives = await insertAccount(db, 'outlives', SECRET_KEY);
    const closed = (await ok('POST', '/api/orgs', owner.session, { name: 'Closed first' })).id as string;
    await addMember(db, closed, outlives.id, 'member');
    await insertApiKey(db, outlives.id, closed, { scopes: ['workflow:view'], name: CLOSED });
    await ok('DELETE', `/api/orgs/${closed}`, owner.session);
    expect(await columnsHolding(db, CLOSED)).toEqual(['domain_events.payload']);
    const shared = (await ok('POST', '/api/orgs', owner.session, { name: 'Team' })).id as string;
    team = shared;
    for (const { id } of [priya, quiet]) await addMember(db, team, id, 'member');
    const id = (await ok('POST', '/api/deploy', owner.session, { workflow_json: flow('ok') }))
      .workflow_id as string;

    const key = await insertApiKey(db, priya.id, team, { scopes: Object.keys(TEAM_SCOPES), name: USED });
    await insertApiKey(db, quiet.id, team, { scopes: ['workflow:view'], name: UNUSED });
    for (const [person, name] of [
      [priya, USED],
      [quiet, UNUSED],
    ] as const) {
      const { rows } = await db.query<{ id: string }>(`SELECT id FROM api_keys WHERE name = $1`, [name]);
      const made = { id: rows[0]!.id, user_id: person.id, org_id: team, name };
      await recordCredentialMade(sqlOverClient(db), 'api_key', made, ['workflow:view']);
    }
    await ok('POST', `/api/workflows/${id}/branches`, key, { name: 'lane' });
    const head = (await ok('GET', `/api/workflows/${id}/branches/lane/head`, key)).head as {
      version_id: string;
    };
    await ok('POST', `/api/workflows/${id}/commit`, key, {
      workflow_ir: flow('by a key'),
      branch: 'lane',
      base_version_id: head.version_id,
      commit_message: 'Said by a key',
    });
    const opened = await ok('POST', `/api/workflows/${id}/reviews`, key, {
      source_branch: 'lane',
      title: 'By a key',
    });
    const review = `/api/workflows/${id}/reviews/${opened.id as string}`;
    await ok('POST', `${review}/comments`, key, { body: 'Ready' });
    const run = (await ok('POST', `/api/workflows/${id}/invoke`, key, {})).run_id as string;
    expect(await columnsHolding(db, USED)).toEqual([
      'api_keys.name',
      'domain_events.payload',
      'review_comments.made_by_name',
      'runtime_runs.started_by_name',
      'workflow_reviews.made_by_name',
      'workflow_versions.made_by_name',
    ]);
    await service.crash();

    await rollback.migrate('earlier');
    service = await rollback.boot('earlier', ENV);
    base = service.base;
    const { versions } = await ok('GET', `/api/workflows/${id}/versions?branch=lane`, owner.session);
    expect(versions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ commit_message: 'Said by a key', author: priya.name }),
      ]),
    );
    expect(await ok('GET', review, owner.session)).toMatchObject({
      title: 'By a key',
      author_name: priya.name,
      comments: [{ body: 'Ready', author_name: priya.name }],
    });
    expect(await ok('GET', `/api/runs/${run}`, priya.session)).toMatchObject({ status: 'completed' });
    await ok('POST', `${review}/approve`, owner.session, { decision: 'approved' });

    const finished = async ({ id: gone }: Account): Promise<boolean> =>
      (
        await db.query(
          `SELECT 1 FROM users WHERE id = $1 AND email = 'deleted-' || id || '@deleted.invalid'`,
          [gone],
        )
      ).rows.length === 1;
    team = '';
    for (const person of [priya, quiet, outlives]) {
      await ok('POST', '/api/account/deletion', person.session, { confirm_email: person.email });
      await rollback.eventually(() => finished(person), Boolean, `${person.name}'s deletion finishing there`);
    }
    team = shared;
    for (const name of [USED, CLOSED]) expect(await columnsHolding(db, name)).not.toEqual([]);
    await service.crash();

    await rollback.migrate('this');
    base = (await rollback.boot('this', ENV)).base;
    for (const name of [USED, UNUSED, CLOSED]) {
      await rollback.eventually(
        () => columnsHolding(db, name),
        (columns) => columns.length === 0,
        `'${name}' gone from every column`,
      );
    }
    await rollback.eventually(
      async () => (await db.query(`SELECT u.name FROM users u WHERE ${unfinishedTombstone('u')}`)).rows,
      (open) => open.length === 0,
      'every deletion finished again',
    );
    expect(await ok('GET', review, await sessionFor(db, owner.id, SECRET_KEY))).toMatchObject({
      author_name: 'Deleted user',
      made_by: { kind: 'api_key', name: null },
      comments: [{ made_by: { kind: 'api_key', name: null } }],
      approvals: [{ reviewer_name: owner.name, decision: 'approved', nobody_else_could: false }],
    });
  }, 300_000);
});
