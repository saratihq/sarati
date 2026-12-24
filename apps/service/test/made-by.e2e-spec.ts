import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

import type { INestApplication } from '@nestjs/common';
import { Client } from 'pg';
import request from 'supertest';

import { AccountDeletionService } from '../src/accounts/account-deletion.service';
import { deletionFinished, NAMES_LEFT } from '../src/accounts/account-deletion.sql';
import { recordCredentialMade, recordCredentialsEnded } from '../src/auth/credential-events';
import { TEAM_SCOPES } from '../src/auth/scopes';
import { sqlOverClient } from '../src/database/sql-port';
import { deriveDbosSystemDatabaseUrl } from '../src/dbos/system-db-url';
import { addMember, insertAccount, type Account } from './support/accounts';
import { insertAgent, insertApiKey, keyHash } from './support/api-keys';
import { columnsHolding } from './support/columns-holding';
import { bootDeletionApp, deployAs, webhookDoc } from './support/deletion-harness';
import { callWithKey } from './support/mcp-key';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const SECRET_KEY = 'made-by-e2e-secret-key-long-enough-for-hs256';
const PERSONAL_SCOPES = ['workflow:read', 'workflow:write', 'workflow:deploy', 'workflow:invoke', 'run:dry'];
const BY_A_PERSON = { kind: 'person', name: null, client_id: null };

const docSaying = (name: string, text: string): Record<string, unknown> => {
  const doc = webhookDoc(name) as { nodes: { parameters: Record<string, unknown> }[] };
  doc.nodes[1]!.parameters = { texts: [text] };
  return doc;
};

/** A key or an agent of one person: how it signs in, and how what it makes and the events about it name it. */
interface Acting {
  token: string;
  id: string;
  madeBy: { kind: string; name: string | null; client_id: string | null };
}

/** Who made a version, a review and a comment stays on it, whatever becomes of the key or agent that did. */
describe('history says which key or agent acted for a person (e2e, real MCP client, isolated DB)', () => {
  let app: INestApplication;
  let db: Client;
  let baseUrl = '';
  let owner: Account;
  let team = '';

  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const as = (bearer: string, r: request.Test, org = team): request.Test =>
    r.set('X-Org-Id', org).set('Authorization', `Bearer ${bearer}`);
  const deletion = (): AccountDeletionService => app.get(AccountDeletionService);

  const keyOf = async (who: Account, org: string, name = ' Nightly \u202eCI\u0007'): Promise<Acting> => {
    const scopes = org === who.personalOrg ? PERSONAL_SCOPES : Object.keys(TEAM_SCOPES);
    const token = await insertApiKey(db, who.id, org, { scopes, name });
    const { rows } = await db.query<{ id: string }>(`SELECT id FROM api_keys WHERE key_hash = $1`, [
      keyHash(token),
    ]);
    return { token, id: rows[0]!.id, madeBy: { kind: 'api_key', name: 'Nightly CI', client_id: null } };
  };
  const agentOf = async (
    who: Account,
    org: string,
    name = 'Cursor',
    clientId = 'e2e-client',
  ): Promise<Acting> => {
    const scopes = org === who.personalOrg ? PERSONAL_SCOPES : Object.keys(TEAM_SCOPES);
    const { id, token } = await insertAgent(db, who.id, org, { scopes, name, clientId });
    return { token, id, madeBy: { kind: 'agent', name, client_id: clientId } };
  };
  const member = async (label: string): Promise<Account> => {
    const who = await insertAccount(db, label, SECRET_KEY);
    await addMember(db, team, who.id, 'member');
    return who;
  };

  /** A branch, a commit on it and its review, over MCP. */
  const proposeByTool = async (token: string, id: string, branch: string, title: string): Promise<string> => {
    const tool = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const answer = await callWithKey(baseUrl, token, name, { workflow_id: id, ...args });
      expect([name, answer.isError, answer.content[0]?.text]).toEqual([name, undefined, expect.any(String)]);
      return answer.structuredContent!;
    };
    const made = await tool('orchestr_create_branch', { name: branch });
    await tool('orchestr_commit', {
      workflow_ir: docSaying('shared', branch),
      branch,
      base_version_id: (made.fork_point as { version_id: string }).version_id,
    });
    const review = await tool('orchestr_open_review', {
      source_branch: branch,
      target_branch: 'main',
      title,
    });
    return review.review_id as string;
  };
  const headOf = async (bearer: string, id: string, branch: string, org = team): Promise<string> =>
    (await as(bearer, http().get(`/api/workflows/${id}/branches/${branch}/head`), org).expect(200)).body.head
      .version_id as string;
  /** The same by REST. */
  const propose = async (bearer: string, id: string, branch: string, org = team): Promise<string> => {
    const at = `/api/workflows/${id}`;
    await as(bearer, http().post(`${at}/branches`), org)
      .send({ name: branch })
      .expect(201);
    await as(bearer, http().post(`${at}/commit`), org)
      .send({
        workflow_ir: docSaying('shared', branch),
        branch,
        base_version_id: await headOf(bearer, id, branch, org),
      })
      .expect(201);
    const review = await as(bearer, http().post(`${at}/reviews`), org)
      .send({ source_branch: branch, title: branch })
      .expect(201);
    return review.body.id as string;
  };

  const versionsOn = async (id: string, branch: string, org = team): Promise<Record<string, unknown>[]> =>
    (await as(owner.session, http().get(`/api/workflows/${id}/versions`).query({ branch }), org).expect(200))
      .body.versions as Record<string, unknown>[];
  const reviewOf = async (id: string, review: string): Promise<Record<string, unknown>> =>
    (await as(owner.session, http().get(`/api/workflows/${id}/reviews/${review}`)).expect(200)).body;
  /** What the events since `after` say was done, by whom, and by which key or agent. */
  const eventsSince = async (after: Date): Promise<unknown[][]> =>
    (
      await db.query<{ type: string; actor_type: string; actor: string; credential: string | null }>(
        `SELECT type, actor_type, actor_user_id AS actor, payload ->> 'credential_id' AS credential
           FROM domain_events WHERE created_at > $1 ORDER BY created_at, type`,
        [after],
      )
    ).rows.map((e) => [e.type, e.actor_type, e.actor, e.credential]);
  const now = async (): Promise<Date> =>
    (await db.query<{ now: Date }>(`SELECT clock_timestamp() AS now`)).rows[0]!.now;

  beforeAll(async () => {
    process.env.DATABASE_URL = await createE2eDatabase(ADMIN_URL);
    process.env.PGBOSS_ENABLED = 'false';
    process.env.DBOS_ENABLED = 'true';
    delete process.env.DBOS_SYSTEM_DATABASE_URL;
    process.env.MOCK_AUTH = 'false';
    process.env.LOCAL_AUTH_ENABLED = 'true';
    process.env.SECRET_KEY = SECRET_KEY;
    process.env.PUBLIC_BASE_URL = 'http://127.0.0.1';
    db = new Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    owner = await insertAccount(db, 'owner', SECRET_KEY);
    app = await bootDeletionApp([]);
    baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    const made = await as(owner.session, http().post('/api/orgs'), owner.personalOrg)
      .send({ name: 'Team' })
      .expect(201);
    team = made.body.id as string;
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db.end();
    process.env.DATABASE_URL = ADMIN_URL;
    process.env.DBOS_ENABLED = 'false';
    delete process.env.PUBLIC_BASE_URL;
  }, 60_000);

  it('a version, a review and a comment name the key or agent beside its person, and its events name it by id', async () => {
    const id = await deployAs(app, owner.session, team, 'shared');
    const priya = await member('priya');
    const [key, agent] = [await keyOf(priya, team), await agentOf(priya, team)];

    const from = await now();
    const reviews = {
      person: await propose(priya.session, id, 'by-person'),
      key: await propose(key.token, id, 'by-key'),
      agent: await proposeByTool(agent.token, id, 'by-agent', 'by-agent'),
    };
    const said = await as(key.token, http().post(`/api/workflows/${id}/reviews/${reviews.agent}/comments`))
      .send({ body: 'Looks right' })
      .expect(201);
    expect(said.body).toMatchObject({ author_name: priya.name, made_by: key.madeBy });
    await as(owner.session, http().post(`/api/workflows/${id}/reviews/${reviews.agent}/comments`))
      .send({ body: 'Thanks' })
      .expect(201);

    for (const [branch, review, madeBy] of [
      ['by-person', reviews.person, BY_A_PERSON],
      ['by-key', reviews.key, key.madeBy],
      ['by-agent', reviews.agent, agent.madeBy],
    ] as const) {
      const [version] = await versionsOn(id, branch);
      expect([branch, version]).toEqual([
        branch,
        expect.objectContaining({ author: priya.name, made_by: madeBy }),
      ]);
      expect(await reviewOf(id, review)).toMatchObject({ author_name: priya.name, made_by: madeBy });
    }
    expect((await reviewOf(id, reviews.agent)).comments).toEqual([
      expect.objectContaining({ author_name: priya.name, made_by: key.madeBy, body: 'Looks right' }),
      expect.objectContaining({ author_name: owner.name, made_by: BY_A_PERSON, body: 'Thanks' }),
    ]);
    const { reviews: listed } = (
      await as(owner.session, http().get(`/api/workflows/${id}/reviews`)).expect(200)
    ).body as { reviews: { id: string; made_by: unknown }[] };
    expect(Object.fromEntries(listed.map((r) => [r.id, r.made_by]))).toEqual({
      [reviews.person]: BY_A_PERSON,
      [reviews.key]: key.madeBy,
      [reviews.agent]: agent.madeBy,
    });

    const did = ['branch.created', 'workflow.committed', 'review.created'];
    expect(await eventsSince(from)).toEqual([
      ...did.map((type) => [type, 'user', priya.id, null]),
      ...did.map((type) => [type, 'api_key', priya.id, key.id]),
      ...did.map((type) => [type, 'agent', priya.id, agent.id]),
    ]);
  });

  it('a workflow made, merged, restored, promoted and deleted by a personal key says so too', async () => {
    const org = owner.personalOrg;
    const key = await keyOf(owner, org);
    const from = await now();
    const id = await deployAs(app, key.token, org, 'shared');
    const at = `/api/workflows/${id}`;
    const review = await propose(key.token, id, 'change', org);
    const shown = {
      source_version_id: await headOf(key.token, id, 'change', org),
      target_version_id: await headOf(key.token, id, 'main', org),
    };
    await as(key.token, http().post(`${at}/reviews/${review}/merge`), org)
      .send(shown)
      .expect(201);
    await as(key.token, http().post(`${at}/versions/1/rollback`).query({ branch: 'main' }), org).expect(201);
    await as(key.token, http().post(`${at}/publish`), org)
      .send({})
      .expect(201);
    await as(key.token, http().patch(`${at}/branches/change/protection`), org)
      .send({ is_protected: true })
      .expect(200);
    await as(key.token, http().patch(`${at}/branches/change/protection`), org)
      .send({ is_protected: false })
      .expect(200);

    expect(await versionsOn(id, 'main', org)).toEqual(
      [3, 2, 1].map((version_number) =>
        expect.objectContaining({ version_number, author: owner.name, made_by: key.madeBy }),
      ),
    );
    await as(key.token, http().delete(`${at}/branches/change`), org).expect(200);
    await as(key.token, http().delete(at), org).expect(200);
    expect(await eventsSince(from)).toEqual(
      [
        'workflow.created',
        'branch.created',
        'workflow.committed',
        'review.created',
        'workflow.merged',
        'review.merged',
        'workflow.rolled_back',
        'workflow.published',
        'branch.protected',
        'branch.unprotected',
        'branch.deleted',
        'workflow.unpromoted',
        'workflow.deleted',
      ].map((type) => [type, 'api_key', owner.id, key.id]),
    );
  });

  it('an environment made, renamed and deleted by a personal key, and a variable’s value, say so too', async () => {
    const org = owner.personalOrg;
    const key = await keyOf(owner, org);
    const from = await now();
    const made = await as(key.token, http().post('/api/environments'), org)
      .send({ name: 'trial' })
      .expect(201);
    const at = `/api/environments/${made.body.id as string}`;
    await as(key.token, http().patch(at), org).send({ name: 'trials' }).expect(200);
    await as(key.token, http().post('/api/variables'), org)
      .send({ name: 'desk', type: 'text', default_value: 'a' })
      .expect(201);
    await as(key.token, http().delete('/api/variables/desk'), org).expect(200);
    await as(key.token, http().delete(at), org).expect(200);
    expect(await eventsSince(from)).toEqual(
      [
        'environment.created',
        'environment.renamed',
        'environment.value_changed',
        'environment.value_changed',
        'environment.deleted',
      ].map((type) => [type, 'api_key', owner.id, key.id]),
    );
  });

  it('a version restored or merged by a person names them, and a commit no longer takes a name to show', async () => {
    const id = await deployAs(app, owner.session, team, 'shared');
    const at = `/api/workflows/${id}`;
    for (const author of ['Someone else', 42]) {
      const saved = await as(owner.session, http().post(`${at}/commit`))
        .send({ workflow_ir: docSaying('shared', String(author)), author })
        .expect(201);
      expect(saved.body).toMatchObject({ author: owner.name, made_by: BY_A_PERSON });
    }
    await as(owner.session, http().post(`${at}/versions/1/rollback`)).expect(201);
    expect((await versionsOn(id, 'main')).map((v) => [v.version_number, v.author, v.made_by])).toEqual(
      [4, 3, 2, 1].map((n) => [n, owner.name, BY_A_PERSON]),
    );
  });

  it('one from before makers were recorded says nothing, not that a person made it', async () => {
    const id = await deployAs(app, owner.session, team, 'shared');
    const review = await propose(owner.session, id, 'older');
    await db.query(`UPDATE workflow_versions SET made_by_kind = NULL WHERE workflow_id = $1`, [id]);
    await db.query(`UPDATE workflow_reviews SET made_by_kind = NULL WHERE id = $1`, [review]);
    expect((await versionsOn(id, 'older'))[0]).toMatchObject({ author: owner.name, made_by: null });
    expect(await reviewOf(id, review)).toMatchObject({ author_name: owner.name, made_by: null });
  });

  it('the name stays when the key is revoked or the agent disconnected; when their person’s account goes, no record says more than which of the two it was', async () => {
    const id = await deployAs(app, owner.session, team, 'shared');
    const gone = await member('gone');
    const stays = await member('stays');
    const [key, agent] = [
      await keyOf(gone, team, `Key of ${gone.name}`),
      await agentOf(gone, team, `Agent of ${gone.name}`, 'client-of-its-own-7731'),
    ];
    const other = await keyOf(stays, team);
    const recorded = async (who: Account, by: Acting, kind: 'api_key' | 'agent'): Promise<void> => {
      const { name, client_id } = by.madeBy;
      const made = { id: by.id, user_id: who.id, org_id: team, name, client_id: client_id ?? undefined };
      await db.query('BEGIN');
      await recordCredentialMade(sqlOverClient(db), kind, made, ['workflow:view']);
      await recordCredentialsEnded(sqlOverClient(db), kind, [made], 'operator');
      await db.query('COMMIT');
    };
    await recorded(gone, key, 'api_key');
    await recorded(gone, agent, 'agent');
    await recorded(stays, other, 'api_key');
    const eventsOf = async (who: Account): Promise<unknown[][]> =>
      (
        await db.query<{ type: string; actor_type: string; subject_id: string | null; payload: object }>(
          `SELECT type, actor_type, subject_id, payload FROM domain_events
            WHERE org_id = $1 AND (actor_type <> 'user' OR subject_type IN ('agent', 'api_key'))
              AND (actor_user_id = $2 OR payload ->> 'user_id' = $2::text) ORDER BY created_at, type`,
          [team, who.id],
        )
      ).rows.map((e) => [e.type, e.actor_type, e.subject_id, e.payload]);
    const reviews = [
      await propose(key.token, id, 'gone-key'),
      await proposeByTool(agent.token, id, 'gone-agent', 'Change it'),
      await propose(other.token, id, 'stays'),
    ];
    for (const by of [key, other]) {
      await as(by.token, http().post(`/api/workflows/${id}/reviews/${reviews[2]}/comments`))
        .send({ body: 'Seen' })
        .expect(201);
    }
    const dry = await callWithKey(baseUrl, agent.token, 'orchestr_test_workflow', { workflow_id: id });
    expect(dry.isError).toBeUndefined();
    const runNames = async (): Promise<unknown[]> =>
      (
        (await as(owner.session, http().get('/api/runs').query({ workflow_id: id })).expect(200)).body as {
          runs: { triggered_by: { name: string }; started_by: unknown }[];
        }
      ).runs.map((run) => [run.triggered_by.name, run.started_by]);
    const agentName = `Agent of ${gone.name}`;
    expect(await runNames()).toEqual([[gone.name, { kind: 'agent', name: agentName }]]);

    await db.query(`UPDATE api_keys SET revoked_at = now() WHERE id = $1`, [key.id]);
    await db.query(`DELETE FROM agent_grants WHERE id = $1`, [agent.id]);
    expect((await versionsOn(id, 'gone-agent'))[0]).toMatchObject({ made_by: { name: agentName } });
    expect(await runNames()).toEqual([[gone.name, { kind: 'agent', name: agentName }]]);

    const before = await eventsOf(gone);
    const untouched = await eventsOf(stays);
    expect(before.map(([type]) => type)).toEqual(
      expect.arrayContaining(['agent.disconnected', 'api_key.revoked', 'branch.created', 'review.created']),
    );
    await deletion().mark(gone.id);
    expect(await deletion().finish(gone.id)).toBe(true);
    for (const trace of [gone.name, key.id, agent.id, agent.madeBy.client_id!]) {
      expect([trace, await columnsHolding(db, trace)]).toEqual([trace, []]);
    }
    const after = await eventsOf(gone);
    expect(after).toEqual(
      before.map(([type, actor, subject, payload]) => {
        const rest = { ...(payload as Record<string, unknown>) };
        delete rest.credential_id;
        return /^(agent|api_key)\./.test(type as string)
          ? [type, actor, null, { ...rest, name: null, ...('client_id' in rest ? { client_id: null } : {}) }]
          : [type, actor, subject, rest];
      }),
    );
    expect(await eventsOf(stays)).toEqual(untouched);
    const unnamed = {
      key: { kind: 'api_key', name: null, client_id: null },
      agent: { kind: 'agent', name: null, client_id: null },
    };
    expect((await versionsOn(id, 'gone-key'))[0]).toMatchObject({
      author: 'Deleted user',
      made_by: unnamed.key,
    });
    expect(await reviewOf(id, reviews[1]!)).toMatchObject({
      author_name: 'Deleted user',
      made_by: unnamed.agent,
    });
    expect(await runNames()).toEqual([['Deleted user', { kind: 'agent', name: null }]]);
    expect(await reviewOf(id, reviews[2]!)).toMatchObject({
      author_name: stays.name,
      made_by: other.madeBy,
      comments: [
        expect.objectContaining({ author_name: 'Deleted user', made_by: unnamed.key }),
        expect.objectContaining({ author_name: stays.name, made_by: other.madeBy }),
      ],
    });
  });

  it.each([
    ['made_by_name', 'workflow_versions', 'author_id', `'late-5521'`],
    ['made_by_client_id', 'workflow_versions', 'author_id', `'late-5521'`],
    ['made_by_name', 'workflow_reviews', 'author_id', `'late-5521'`],
    ['made_by_client_id', 'workflow_reviews', 'author_id', `'late-5521'`],
    ['made_by_name', 'review_comments', 'author_id', `'late-5521'`],
    ['made_by_client_id', 'review_comments', 'author_id', `'late-5521'`],
    ['started_by_id', 'runtime_runs', 'user_id', `'10000000-0000-4000-8000-000000005521'`],
    ['payload', 'domain_events', `actor_type = 'agent' AND actor_user_id`, `'{"credential_id":"late-5521"}'`],
  ])(
    'what a late request leaves in the %s of %s reopens the finished deletion, which takes it off',
    async (column, table, whose, left) => {
      const id = await deployAs(app, owner.session, team, 'shared');
      const gone = await member('late');
      const agent = await agentOf(gone, team);
      const review = await proposeByTool(agent.token, id, 'late', 'Late');
      await as(
        (await keyOf(gone, team)).token,
        http().post(`/api/workflows/${id}/reviews/${review}/comments`),
      )
        .send({ body: 'Seen' })
        .expect(201);
      await callWithKey(baseUrl, agent.token, 'orchestr_test_workflow', { workflow_id: id });
      await deletion().mark(gone.id);
      expect(await deletion().finish(gone.id)).toBe(true);

      const { rowCount } = await db.query(
        `UPDATE ${table} SET ${column} = ${left} WHERE ctid = (SELECT ctid FROM ${table} WHERE ${whose} = $1 LIMIT 1)`,
        [gone.id],
      );
      expect(rowCount).toBe(1);
      expect(await deletionFinished(sqlOverClient(db), gone.id)).toBe(false);
      expect(await deletion().finish(gone.id)).toBe(true);
      for (const trace of ['late-5521', '-000000005521']) expect(await columnsHolding(db, trace)).toEqual([]);
      expect(await deletionFinished(sqlOverClient(db), gone.id)).toBe(true);
    },
  );

  it('a key of a membership taken past the mark is ended with it, and its record doesn’t name it either', async () => {
    const gone = await member('slipped');
    await deletion().mark(gone.id);
    await addMember(db, team, gone.id, 'member');
    const key = await keyOf(gone, team, 'Slipped in 7742');
    expect(await deletion().finish(gone.id)).toBe(true);
    const { rows } = await db.query(
      `SELECT type, subject_id, payload -> 'name' AS name, payload ->> 'reason' AS reason FROM domain_events
        WHERE org_id = $1 AND payload ->> 'user_id' = $2`,
      [team, gone.id],
    );
    expect(rows).toEqual([
      { type: 'api_key.revoked', subject_id: null, name: null, reason: 'membership_ended' },
    ]);
    for (const trace of ['Slipped in 7742', key.id]) expect(await columnsHolding(db, trace)).toEqual([]);
  });

  it('a deletion finishes after the workspace of its key and agent was deleted first, and neither is named any more', async () => {
    const other = await as(owner.session, http().post('/api/orgs'), owner.personalOrg)
      .send({ name: 'Closed first' })
      .expect(201);
    const org = other.body.id as string;
    const gone = await insertAccount(db, 'outlives', SECRET_KEY);
    await addMember(db, org, gone.id, 'member');
    const [key, agent] = [
      await keyOf(gone, org, 'Outlived 8813'),
      await agentOf(gone, org, 'Outlived 8813', 'c-8813'),
    ];
    await as(owner.session, http().delete(`/api/orgs/${org}`), owner.personalOrg).expect(200);
    const ended = async (): Promise<unknown[]> =>
      (
        await db.query(
          `SELECT type, org_id, subject_id FROM domain_events WHERE payload ->> 'user_id' = $1 ORDER BY type`,
          [gone.id],
        )
      ).rows;
    expect(await ended()).toEqual([
      { type: 'agent.disconnected', org_id: null, subject_id: agent.id },
      { type: 'api_key.revoked', org_id: null, subject_id: key.id },
    ]);

    await deletion().mark(gone.id);
    expect(await deletion().finish(gone.id)).toBe(true);
    expect(await ended()).toEqual([
      { type: 'agent.disconnected', org_id: null, subject_id: null },
      { type: 'api_key.revoked', org_id: null, subject_id: null },
    ]);
    for (const trace of ['Outlived 8813', 'c-8813', key.id, agent.id]) {
      expect([trace, await columnsHolding(db, trace)]).toEqual([trace, []]);
    }
  });

  it('the question every pass asks of the events goes by their two indexes, never by reading them all', async () => {
    await db.query('BEGIN');
    try {
      await db.query('SET LOCAL enable_seqscan = off');
      const { rows } = await db.query<Record<'QUERY PLAN', string>>(
        `EXPLAIN SELECT 1 FROM users u WHERE ${NAMES_LEFT.events('u.id')}`,
      );
      const plan = rows.map((row) => row['QUERY PLAN']).join('\n');
      expect(plan).toContain('ix_domain_events_named_actor');
      expect(plan).toContain('ix_domain_events_named_credential');
    } finally {
      await db.query('ROLLBACK');
    }
  });

  it('a deletion doesn’t wait for a run that is busy: it is unfinished until the next pass takes the name off it', async () => {
    const id = await deployAs(app, owner.session, team, 'shared');
    const gone = await member('busy');
    const agent = await agentOf(gone, team, 'Claude');
    await callWithKey(baseUrl, agent.token, 'orchestr_test_workflow', { workflow_id: id });
    const names = async (): Promise<unknown[]> =>
      (await db.query(`SELECT started_by_name AS name FROM runtime_runs WHERE user_id = $1`, [gone.id])).rows;
    await deletion().mark(gone.id);
    const busy = new Client({ connectionString: process.env.DATABASE_URL });
    await busy.connect();
    try {
      await busy.query('BEGIN');
      await busy.query(`SELECT 1 FROM runtime_runs WHERE user_id = $1 FOR UPDATE`, [gone.id]);
      expect(await deletion().finish(gone.id)).toBe(false);
      expect(await deletionFinished(sqlOverClient(db), gone.id)).toBe(false);
      expect(await names()).toEqual([{ name: 'Claude' }]);
    } finally {
      await busy.query('ROLLBACK');
      await busy.end();
    }
    expect(await deletion().finish(gone.id)).toBe(true);
    expect(await names()).toEqual([{ name: null }]);
  });

  it('a deletion takes no notice of a run that waits for an answer: it finishes, and the run goes on without saying whose agent started it', async () => {
    const gone = await member('parked');
    const agent = await agentOf(gone, team, 'Claude of parked', 'client-of-its-own-8842');
    const doc = webhookDoc('ask_first') as { nodes: Record<string, unknown>[]; edges: unknown[] };
    const [trigger, shape] = doc.nodes;
    trigger!.node_type = 'orchestr:tool_trigger';
    trigger!.parameters = { tool_name: 'ask_first', description: 'Asks first', inputs: [] };
    shape!.node_type = 'orchestr:wait_for_event';
    shape!.parameters = { topic: 'ok' };
    const id = (
      await as(owner.session, http().post('/api/deploy'), team).send({ workflow_json: doc }).expect(201)
    ).body.workflow_id as string;
    const runIs = async (status: string): Promise<Record<string, unknown>> => {
      for (const until = Date.now() + 15_000; Date.now() < until; await sleep(25)) {
        const { rows } = await db.query<Record<string, unknown>>(
          `SELECT id, status, started_by_kind, started_by_id, started_by_name FROM runtime_runs WHERE workflow_id = $1`,
          [id],
        );
        if (rows[0]?.status === status) return rows[0];
      }
      throw new Error(`the run is not ${status}`);
    };
    const called = await callWithKey(baseUrl, agent.token, 'ask_first', {});
    expect(called.isError).toBeUndefined();
    const parked = await runIs('waiting');
    expect(parked).toMatchObject({ started_by_id: agent.id, started_by_name: 'Claude of parked' });

    await deletion().mark(gone.id);
    expect(await deletion().finish(gone.id)).toBe(true);
    const unnamed = { started_by_kind: 'agent', started_by_id: gone.id, started_by_name: null };
    expect(await runIs('waiting')).toMatchObject(unnamed);

    await as(owner.session, http().post(`/api/runs/${encodeURIComponent(parked.id as string)}/events`), team)
      .send({ topic: 'ok', payload: {} })
      .expect(200);
    expect(await runIs('completed')).toMatchObject(unnamed);
    expect(await columnsHolding(db, agent.id)).toEqual([]);

    // Nothing takes a name out of the durable engine's own records, so none may get there.
    const engine = new Client({ connectionString: deriveDbosSystemDatabaseUrl(process.env.DATABASE_URL!) });
    await engine.connect();
    try {
      const { rows } = await engine.query<{ kept: string }>(
        `SELECT concat(w::text, (SELECT string_agg(o::text, '') FROM dbos.operation_outputs o
                                  WHERE o.workflow_uuid = w.workflow_uuid)) AS kept
           FROM dbos.workflow_status w WHERE w.workflow_uuid = $1`,
        [parked.id],
      );
      expect(rows).toEqual([{ kept: expect.stringContaining('wait|') }]);
      expect(rows[0]!.kept).not.toMatch(new RegExp(`Claude of parked|${agent.id}|client-of-its-own`));
    } finally {
      await engine.end();
    }
    expect(await deletionFinished(sqlOverClient(db), gone.id)).toBe(true);
  });
});
