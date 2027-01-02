import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Logger } from '@nestjs/common';
import { Client, Pool } from 'pg';

import { ShutdownDeadline } from '../common/shutdown-deadline';
import { ADMIN_URL, createE2eDatabase } from '../../../service/test/support/test-db';
import { AgentProcess, ServiceStub } from '../testing/composer-harness';
import { mintLocalSession } from '../testing/local-session';
import { plantTranscript } from '../testing/transcripts';
import { transcriptsIn } from './sdk-home';
import { SessionStore } from './sessions';
import { ThreadStore } from './thread-store';
import { TranscriptSweeper } from './transcript-sweeper';

const SECRET = 'shared-secret-off-the-data-volume';

describe('the composer and a deleted account (e2e, throwaway Postgres database)', () => {
  let url: string;
  let db: Client;

  beforeAll(async () => {
    url = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: url });
    await db.connect();
  }, 30_000);

  afterAll(async () => {
    await db.end();
    const admin = new Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${new URL(url).pathname.slice(1)} WITH (FORCE)`);
    await admin.end();
  });

  it("23: refuses a deleted person's still-valid session before it reads or writes a thread", async () => {
    const stub = new ServiceStub();
    let agent: AgentProcess | undefined;
    try {
      await stub.listen();
      agent = await AgentProcess.start({
        SECRET_KEY: SECRET,
        WORKFLOW_SERVICE_URL: stub.url,
        DATABASE_URL: url,
      });
      const base = agent.base;
      const sub = randomUUID();
      stub.deleted.add(sub);
      const token = await mintLocalSession(SECRET, sub);
      const post = (path: string, body: Record<string, unknown>): Promise<Response> =>
        fetch(`${base}/api/composer/${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          body: JSON.stringify(body),
        });

      expect((await post('stream', { message: 'build me a workflow' })).status).toBe(401);
      expect((await post('attach', { scratch: true })).status).toBe(401);
      expect((await post('clear', { scratch: true })).status).toBe(401);
      const { rows } = await db.query(`SELECT 1 FROM composer_threads WHERE user_key = $1`, [sub]);
      expect(rows).toEqual([]);
    } finally {
      try {
        await agent?.stop();
      } finally {
        await stub.close();
      }
    }
  }, 60_000);

  it("24: the sweep deletes a transcript whose thread is gone after Clear, after a workflow delete and after an account deletion, and keeps a live session's, a held thread's and a young one's", async () => {
    const home = mkdtempSync(join(tmpdir(), 'sarati-composer-'));
    const pool = new Pool({ connectionString: url });
    const threads = new ThreadStore(pool, home, new ShutdownDeadline());
    const sessions = new SessionStore();
    try {
      const dir = join(transcriptsIn(home), '-app');
      const transcript = (young = false): string => {
        const id = plantTranscript(dir, young);
        mkdirSync(join(dir, id));
        return id;
      };
      const workflowId = randomUUID();
      await db.query(`INSERT INTO workflows (id, name) VALUES ($1, 'swept')`, [workflowId]);
      const thread = async (userKey: string, wf: string | null, sdk: string): Promise<string> =>
        (
          await db.query<{ id: string }>(
            `INSERT INTO composer_threads (user_key, workflow_id, sdk_session_id) VALUES ($1, $2, $3) RETURNING id`,
            [userKey, wf, sdk],
          )
        ).rows[0]!.id;

      const cleared = transcript();
      await thread('clearer', null, cleared);
      await threads.deleteThread('clearer', { workflowId: null, draftId: null });
      const ofDeletedWorkflow = transcript();
      await thread('builder', workflowId, ofDeletedWorkflow);
      await db.query(`DELETE FROM workflows WHERE id = $1`, [workflowId]);
      const ofDeletedAccount = transcript();
      const deletedUser = randomUUID();
      await thread(deletedUser, null, ofDeletedAccount);
      await db.query(`DELETE FROM composer_threads WHERE user_key = $1`, [deletedUser]);
      const held = transcript();
      await thread('keeper', null, held);
      const live = transcript();
      sessions.create(null, null).sdkSessionId = live;
      const young = transcript(true);

      const deleted = await threads
        .flush()
        .then(() => new TranscriptSweeper(threads, sessions, home).sweep());

      expect(deleted.sort()).toEqual([cleared, ofDeletedAccount, ofDeletedWorkflow].sort());
      for (const id of [cleared, ofDeletedWorkflow, ofDeletedAccount]) {
        expect(existsSync(join(dir, `${id}.jsonl`))).toBe(false);
        expect(existsSync(join(dir, id))).toBe(false);
      }
      for (const id of [held, live, young]) expect(existsSync(join(dir, `${id}.jsonl`))).toBe(true);
    } finally {
      sessions.onApplicationShutdown();
      await pool.end();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('24b: drops a live session whose thread is gone and sweeps its transcript in the same pass', async () => {
    const home = mkdtempSync(join(tmpdir(), 'sarati-composer-'));
    const pool = new Pool({ connectionString: url });
    const threads = new ThreadStore(pool, home, new ShutdownDeadline());
    const sessions = new SessionStore();
    try {
      const dir = join(transcriptsIn(home), '-app');
      const transcript = (): string => plantTranscript(dir);
      const gone = sessions.create(null, null);
      gone.threadId = randomUUID();
      gone.sdkSessionId = transcript();
      const kept = sessions.create(null, null);
      kept.threadId = (
        await db.query<{ id: string }>(
          `INSERT INTO composer_threads (user_key) VALUES ('alive') RETURNING id`,
        )
      ).rows[0]!.id;
      kept.sdkSessionId = transcript();

      const deleted = await new TranscriptSweeper(threads, sessions, home).sweep();

      expect(sessions.get(gone.id)).toBeUndefined();
      expect(sessions.get(kept.id)).toBe(kept);
      expect(deleted).toEqual([gone.sdkSessionId]);
      expect(existsSync(join(dir, `${kept.sdkSessionId}.jsonl`))).toBe(true);
    } finally {
      sessions.onApplicationShutdown();
      await pool.end();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('24d: warns of a project directory it cannot read, and still sweeps the rest past a transcript gone while it looks', async () => {
    const home = mkdtempSync(join(tmpdir(), 'sarati-composer-'));
    const root = transcriptsIn(home);
    mkdirSync(root);
    const pool = new Pool({ connectionString: url });
    const threads = new ThreadStore(pool, home, new ShutdownDeadline());
    const sessions = new SessionStore();
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const locked = join(root, '-locked');
    try {
      const open = join(root, '-open');
      const swept = plantTranscript(open);
      plantTranscript(locked);
      symlinkSync(join(open, 'never-there'), join(open, `${randomUUID()}.jsonl`));
      writeFileSync(join(root, 'stray.txt'), '');
      chmodSync(locked, 0o000);

      const deleted = await new TranscriptSweeper(threads, sessions, home).sweep();

      expect(deleted).toEqual([swept]);
      expect(warn.mock.calls.map(([line]) => String(line))).toEqual([
        expect.stringContaining(`transcript sweep cannot read ${locked}`),
      ]);
    } finally {
      chmodSync(locked, 0o700);
      warn.mockRestore();
      sessions.onApplicationShutdown();
      await pool.end();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("24c: sweeps once as it boots, so a restart never puts a deleted account's transcript off to the next interval", async () => {
    const home = mkdtempSync(join(tmpdir(), 'sarati-composer-'));
    const pool = new Pool({ connectionString: url });
    const threads = new ThreadStore(pool, home, new ShutdownDeadline());
    const sessions = new SessionStore();
    const sweeper = new TranscriptSweeper(threads, sessions, home);
    try {
      const dir = join(transcriptsIn(home), '-app');
      const id = plantTranscript(dir);

      sweeper.onApplicationBootstrap();

      for (let i = 0; i < 100 && existsSync(join(dir, `${id}.jsonl`)); i++)
        await new Promise((resolve) => setTimeout(resolve, 20));
      expect(existsSync(join(dir, `${id}.jsonl`))).toBe(false);
    } finally {
      sweeper.onApplicationShutdown();
      sessions.onApplicationShutdown();
      await pool.end();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
