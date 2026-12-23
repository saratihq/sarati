import { Client } from 'pg';

import { ADMIN_URL, createE2eDatabase } from '../../../service/test/support/test-db';
import { AgentProcess, readToEnd, ServiceStub } from '../testing/composer-harness';
import { mintLocalSession } from '../testing/local-session';

const SECRET = 'shared-secret-off-the-data-volume';

describe('an agent started before the service has made its tables (e2e, throwaway Postgres database)', () => {
  const stub = new ServiceStub();
  let url: string;
  let agent: AgentProcess | undefined;
  let db: Client;

  const boot = (): Promise<AgentProcess> =>
    AgentProcess.start({ SECRET_KEY: SECRET, WORKFLOW_SERVICE_URL: stub.url, DATABASE_URL: url });

  beforeAll(async () => {
    url = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: url });
    await db.connect();
    await stub.listen();
  }, 30_000);

  afterAll(async () => {
    await agent?.stop();
    await stub.close();
    await db.end();
    const admin = new Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${new URL(url).pathname.slice(1)} WITH (FORCE)`);
    await admin.end();
  });

  it('answers all the same, and keeps the chat from the first message after they are there', async () => {
    const token = await mintLocalSession(SECRET, 'early');
    await db.query('ALTER TABLE composer_threads RENAME TO not_there_yet');
    agent = await boot();
    const early = await readToEnd(agent.turn(token, { message: 'too early to keep' }));
    expect(early.end).toBe('complete');
    expect(early.events.map((e) => e.event)).toContain('assistant_text');

    await db.query('ALTER TABLE not_there_yet RENAME TO composer_threads');
    const { session_id } = early.events.find((e) => e.event === 'session')!.data;
    await readToEnd(agent.turn(token, { message: 'kept from here on', session_id }));

    await agent.stop();
    agent = await boot();
    const attach = await fetch(`${agent.base}/api/composer/attach`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ scratch: true }),
    });
    expect(await attach.text()).toContain('kept from here on');
  }, 60_000);
});
