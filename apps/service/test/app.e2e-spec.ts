import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { listenOnLoopback } from './support/listen';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';
import { TestSupportModule } from './support/test-support.module';

describe('app frame (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    // Its own database like every other suite: reading DATABASE_URL directly made the result depend
    // on whatever the shell happened to point at, and an unset one silently hit a stale database.
    process.env.DATABASE_URL = await createE2eDatabase(ADMIN_URL);
    process.env.PGBOSS_ENABLED = 'false';
    process.env.THROTTLE_LIMIT = '10000'; // global bucket out of the way; per-route limit tested below
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule, TestSupportModule],
    }).compile();

    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await listenOnLoopback(app);
  }, 30_000);

  afterAll(async () => {
    await app.close();
    process.env.DATABASE_URL = ADMIN_URL;
  });

  it('GET /api/health — liveness parity', async () => {
    const res = await request(app.getHttpServer()).get('/api/health').expect(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('GET /api/health/backup — whether the last nightly backup is recent and opens, and nothing else', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sarati-backup-health-'));
    process.env.BACKUP_STATE_DIR = dir;
    const ask = () => request(app.getHttpServer()).get('/api/health/backup');
    const lastGood = (hoursAgo: number, opens = true): void =>
      writeFileSync(
        join(dir, 'status.json'),
        JSON.stringify({ last_good: new Date(Date.now() - hoursAgo * 3_600_000).toISOString(), opens }),
      );
    try {
      expect((await ask().expect(404)).body).toEqual({ status: 'off' });
      lastGood(35);
      expect((await ask().expect(200)).body).toEqual({ status: 'ok' });
      lastGood(37);
      expect((await ask().expect(503)).body).toEqual({ status: 'failing' });
      lastGood(1, false);
      expect((await ask().expect(503)).body).toEqual({ status: 'failing' });
    } finally {
      delete process.env.BACKUP_STATE_DIR;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('GET /api/ready — DB gates readiness', async () => {
    const res = await request(app.getHttpServer()).get('/api/ready');
    expect([200, 503]).toContain(res.status);
    expect(res.body).toEqual({
      status: expect.stringMatching(/^(ready|degraded)$/) as string,
      database: expect.any(Boolean) as boolean,
    });
    if (res.status === 200) expect(res.body.database).toBe(true);
  });

  it('echoes an incoming X-Request-ID and generates one otherwise', async () => {
    const echoed = await request(app.getHttpServer()).get('/api/health').set('X-Request-ID', 'my-id-123');
    expect(echoed.headers['x-request-id']).toBe('my-id-123');

    const generated = await request(app.getHttpServer()).get('/api/health');
    expect(generated.headers['x-request-id']).toMatch(/^[0-9a-f]{12}$/);
  });

  it('500 contract: {detail: "Internal server error (ref …)", error_id}', async () => {
    const res = await request(app.getHttpServer()).get('/api/_test/boom').expect(500);
    expect(res.body.error_id).toMatch(/^[0-9a-f]{8}$/);
    expect(res.body.detail).toBe(`Internal server error (ref ${res.body.error_id})`);
  });

  it('DomainError → 400 with the message as detail', async () => {
    const res = await request(app.getHttpServer()).get('/api/_test/domain-error').expect(400);
    expect(res.body.detail).toBe('nope');
  });

  it('unmatched route → clean 404 {detail: "Not Found"} (no leaked Nest body)', async () => {
    const res = await request(app.getHttpServer()).get('/api/does-not-exist').expect(404);
    expect(res.body).toEqual({ detail: 'Not Found' });
  });

  it('validation errors → detail as array of {msg} (FastAPI shape)', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/_test/validated')
      .send({ name: 42 })
      .expect(400);
    expect(Array.isArray(res.body.detail)).toBe(true);
    const detail = res.body.detail as Array<{ msg: string }>;
    expect(detail[0]?.msg).toMatch(/name/);
  });

  it('413 contract on oversized native bodies', async () => {
    const big = { blob: 'x'.repeat(2_200_000) };
    const res = await request(app.getHttpServer()).post('/api/_test/echo').send(big).expect(413);
    expect(res.body).toEqual({ detail: 'Request body too large' });
  });

  it('reads many keys in one object about as fast as the same keys in many objects', async () => {
    const keys = (from: number, count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, i) => [`k${from + i}`, 0]));
    // In CPU time, the cheapest of three: what a busy machine adds to a request doesn't count.
    const readIn = async (more: object): Promise<number> => {
      const costs: number[] = [];
      for (let round = 0; round < 3; round += 1) {
        const before = process.cpuUsage();
        const res = await request(app.getHttpServer())
          .post('/api/_test/validated')
          .send({ name: 'x', ...more })
          .expect(201);
        const { user, system } = process.cpuUsage(before);
        costs.push(user + system);
        expect(res.body).toEqual({ name: 'x' });
      }
      return Math.min(...costs);
    };
    const spread = await readIn({ parts: Array.from({ length: 70 }, (_, i) => keys(i * 1000, 1000)) });
    expect(await readIn(keys(0, 70_000))).toBeLessThan(spread * 5);
  }, 60_000);

  it('429 contract, naming the wait', async () => {
    const server = app.getHttpServer();
    await request(server).get('/api/_test/limited').expect(200);
    await request(server).get('/api/_test/limited').expect(200);
    const res = await request(server).get('/api/_test/limited').expect(429);
    expect(res.body).toEqual({ detail: 'Too many requests. Try again in 60 seconds.', retry_after_s: 60 });
    expect(res.headers['retry-after']).toBe('60');
  });
});
