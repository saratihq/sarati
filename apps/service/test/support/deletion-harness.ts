import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage } from '@nestjs/throttler';
import request from 'supertest';

import { AppModule } from '../../src/app.module';
import { TEAM_AGENTS, TEAM_AGENTS_OPEN } from '../../src/auth/team-agents';
import { configureApp } from '../../src/bootstrap';
import { ComposioProvider } from '../../src/connections/composio.provider';
import { listenOnLoopback } from './listen';
import type { HeldPort } from './service-process';

/** The service as the deletion suites boot it: every throttle open, and each Composio account revoke recorded in `revoked` instead of sent; `teamAgents` opens or shuts shared workspaces to agents, which is as released otherwise, and it listens at `held` when given one. */
export async function bootDeletionApp(
  revoked: string[],
  { teamAgents = TEAM_AGENTS_OPEN, held }: { teamAgents?: boolean; held?: HeldPort } = {},
): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(TEAM_AGENTS)
    .useValue(teamAgents)
    .overrideProvider(ThrottlerStorage)
    .useValue({
      increment: () =>
        Promise.resolve({ totalHits: 1, timeToExpire: 60, isBlocked: false, timeToBlockExpire: 0 }),
    })
    .compile();
  const app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
  configureApp(app);
  jest.spyOn(app.get(ComposioProvider), 'accountDeleter').mockResolvedValue((id: string) => {
    revoked.push(id);
    return Promise.resolve();
  });
  await app.init();
  await (held ? held.handTo(app.getHttpServer()) : listenOnLoopback(app));
  return app;
}

/** A webhook-triggered workflow of two steps. */
export const webhookDoc = (name: string): Record<string, unknown> => ({
  version: '1.0',
  name,
  description: '',
  nodes: [
    {
      id: 'trigger',
      name: 'trigger',
      node_type: 'orchestr:webhook',
      type_version: 1,
      parameters: {},
      position: { x: 0, y: 0 },
      metadata: {},
    },
    {
      id: 'shape',
      name: 'shape',
      node_type: 'text.concat',
      type_version: 1,
      parameters: { texts: ['ok'] },
      position: { x: 300, y: 0 },
      metadata: {},
    },
  ],
  edges: [
    {
      id: 'e',
      source_node_id: 'trigger',
      source_port: 0,
      target_node_id: 'shape',
      target_port: 0,
      port_type: 'main',
    },
  ],
  settings: { execution_order: 'v1', extra: {} },
  metadata: {},
});

/** Deploys {@link webhookDoc} into `orgId` as the bearer of `session`; the workflow's id. */
export async function deployAs(
  app: INestApplication,
  session: string,
  orgId: string,
  name: string,
): Promise<string> {
  const res = await request(app.getHttpServer())
    .post('/api/deploy')
    .set('Authorization', `Bearer ${session}`)
    .set('X-Org-Id', orgId)
    .send({ workflow_json: webhookDoc(name) })
    .expect(201);
  return res.body.workflow_id as string;
}
