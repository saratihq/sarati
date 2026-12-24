import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import { RequestMethod } from '@nestjs/common';
import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';

import { SMALL_BODY_PATHS } from '../bootstrap';
import { ANSWER_SHOWN_ONCE } from '../common/idempotency.interceptor';
import { loggedUrl } from '../common/request-log-redaction';
import { INBOUND_PATHS } from '../triggers/inbound-body';
import { AuthGuard } from './auth.guard';
import { SCOPE_METADATA } from './scope.decorator';

const SRC_ROOT = join(__dirname, '..');

/** Controllers deliberately reachable without a principal — each carries its own signature/verification suite. */
const PUBLIC_CONTROLLERS = [
  // Login and registration are how a caller GETS a session, so they cannot require one. Both are
  // rate-limited, and registration is bootstrap-or-invite only.
  'auth/local/local-auth.controller.ts',
  // A refresh, and a sign-out, are authenticated by the HttpOnly, SameSite=Strict cookie alone, answered
  // only for this site's own origin; a refresh is rate-limited, a reused secret ends the session, and a
  // sign-out without the cookie goes through AuthGuard as a session.
  'auth/sessions/session-refresh.controller.ts',
  // A sign-in's second step is authenticated by its step token alone, a secret only its first step's
  // answer carried: rate-limited, five codes a step, ten wrong codes an hour an account, five minutes long.
  'auth/sign-in/second-factor.controller.ts',
  // Each provider's start and completion are the same way in: rate-limited, and completing one
  // needs a live single-use state bound to the tab that started it.
  'auth/sign-in/sign-in.controller.ts',
  'health/health.controller.ts',
  // Discovery documents, public by RFC 8414 and RFC 9728; they name addresses and nothing else.
  'mcp-auth/oauth-metadata.controller.ts',
  // The authorization server's own endpoints are how an agent GETS a token: rate-limited, every code
  // single-use, PKCE-bound and five minutes long, every refresh token rotated with reuse ending the agent.
  'mcp-auth/oauth.controller.ts',
  // An invitee has no account yet on a self-hosted instance, so reading which org they were
  // invited to cannot require one; the token is the capability.
  'orgs/invite-preview.controller.ts',
  'triggers/chat.controller.ts',
  'triggers/hooks.controller.ts',
];

/** Routes whose path parameters are a credential, each marked `@CapabilityPath()` at its handler so the request log replaces them. */
const CAPABILITY_ROUTES = [
  '/api/catch/:catchId',
  '/api/chat/:workflowId/:env',
  '/api/chat/:workflowId/:env/events',
  '/api/hooks/:workflowId/:env',
  '/api/hooks/catch/:catchId',
  '/api/oauth/requests/:handle',
  '/api/oauth/requests/:handle/approve',
  '/api/oauth/requests/:handle/deny',
  '/api/orgs/invites/:token',
  '/api/orgs/invites/:token/accept',
  '/api/orgs/invites/:token/membership',
];

const PLACEHOLDER = 'path-credential';

const loggedRoute = (route: string): string => loggedUrl(route.replace(/:\w+/g, PLACEHOLDER));

type Ctor = new (...args: never[]) => object;

function controllerFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return controllerFiles(full);
    return entry.name.endsWith('.controller.ts') ? [full] : [];
  });
}

function exportedControllers(module: Record<string, unknown>): Ctor[] {
  return Object.values(module).filter(
    (value): value is Ctor =>
      typeof value === 'function' && Reflect.getMetadata(PATH_METADATA, value) !== undefined,
  );
}

function routeHandlers(controller: Ctor): { name: string; handler: object }[] {
  return Object.getOwnPropertyNames(controller.prototype).flatMap((name) => {
    const handler = Object.getOwnPropertyDescriptor(controller.prototype, name)?.value as unknown;
    if (typeof handler !== 'function') return [];
    return Reflect.getMetadata(METHOD_METADATA, handler) === undefined ? [] : [{ name, handler }];
  });
}

function guardedByAuth(controller: Ctor, handler: object): boolean {
  const guards = [
    ...((Reflect.getMetadata(GUARDS_METADATA, controller) as unknown[]) ?? []),
    ...((Reflect.getMetadata(GUARDS_METADATA, handler) as unknown[]) ?? []),
  ];
  return guards.includes(AuthGuard);
}

function routePaths(controller: Ctor, handler: object): string[] {
  const bases = [Reflect.getMetadata(PATH_METADATA, controller) as string | string[]].flat();
  return bases.map(
    (base) =>
      `/${[base, Reflect.getMetadata(PATH_METADATA, handler)]
        .map((part) => String(part).replace(/^\/+|\/+$/g, ''))
        .filter(Boolean)
        .join('/')}`,
  );
}

function declaredScope(controller: Ctor, handler: object): unknown {
  return Reflect.getMetadata(SCOPE_METADATA, handler) ?? Reflect.getMetadata(SCOPE_METADATA, controller);
}

/** The guard denies unannotated routes at runtime — this catches the omission at build time. */
describe('API-key scope coverage', () => {
  const files = controllerFiles(SRC_ROOT).sort();
  const authenticated: string[] = [];
  const unannotated: string[] = [];
  const publicControllers: string[] = [];
  const routes: string[] = [];
  const publicRoutes: string[] = [];
  const publicBodies: string[] = [];
  const shownOnce: string[] = [];

  beforeAll(() => {
    for (const file of files) {
      const relativePath = relative(SRC_ROOT, file);
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const module = require(file) as Record<string, unknown>;
      for (const controller of exportedControllers(module)) {
        const handlers = routeHandlers(controller);
        if (handlers.length === 0) continue;
        for (const { handler } of handlers) {
          const paths = routePaths(controller, handler);
          routes.push(...paths);
          if (!guardedByAuth(controller, handler)) {
            publicRoutes.push(...paths);
            if (Reflect.getMetadata(METHOD_METADATA, handler) !== RequestMethod.GET)
              publicBodies.push(...paths);
          }
          if (Reflect.getMetadata(ANSWER_SHOWN_ONCE, handler) === true) shownOnce.push(...paths);
        }
        if (!handlers.some((h) => guardedByAuth(controller, h.handler))) {
          publicControllers.push(relativePath);
          continue;
        }
        for (const { name, handler } of handlers) {
          const route = `${relativePath} → ${controller.name}.${name}`;
          authenticated.push(route);
          if (declaredScope(controller, handler) === undefined) unannotated.push(route);
        }
      }
    }
  });

  it('finds the controllers to check', () => {
    expect(files.length).toBeGreaterThan(15);
    expect(authenticated.length).toBeGreaterThan(80);
  });

  it('every authenticated route declares a required scope', () => {
    expect(unannotated).toEqual([]);
  });

  it('the controllers open to unauthenticated callers are exactly the reviewed set', () => {
    expect([...new Set(publicControllers)].sort()).toEqual(PUBLIC_CONTROLLERS);
  });

  it('a route open to unauthenticated callers takes a small body, unless it takes what an app or a chat sends', () => {
    const under = (paths: readonly string[], route: string) =>
      paths.some((path) => route.startsWith(`${path}/`));
    expect(publicBodies.filter((route) => under(SMALL_BODY_PATHS, route)).length).toBeGreaterThan(10);
    expect(publicBodies.filter((route) => !under([...SMALL_BODY_PATHS, ...INBOUND_PATHS], route))).toEqual(
      [],
    );
  });

  it('no path parameter of a route open to unauthenticated callers reaches the request log', () => {
    const parameterised = publicRoutes.filter((route) => route.includes('/:'));
    expect(parameterised.length).toBeGreaterThan(3);
    expect(parameterised.filter((route) => loggedRoute(route).includes(PLACEHOLDER))).toEqual([]);
  });

  it('the routes whose path parameters the request log replaces are exactly the reviewed set, each in full', () => {
    const replaced = [...new Set(routes.filter((route) => loggedRoute(route).includes('[REDACTED]')))];
    expect(replaced.sort()).toEqual(CAPABILITY_ROUTES);
    expect(CAPABILITY_ROUTES.filter((route) => loggedRoute(route).includes(PLACEHOLDER))).toEqual([]);
  });

  it('the routes whose answer is shown once are exactly those whose kept answers migration 060 turns into the refusal', () => {
    const migration = readFileSync(join(SRC_ROOT, '..', 'db', 'migrations', '060_two_step.sql'), 'utf8');
    const rewritten =
      /UPDATE public\.idempotency_keys[\s\S]*? IN \(([^)]*)\)/.exec(migration)?.[1]?.match(/'[^']+'/g) ?? [];
    expect(shownOnce.length).toBeGreaterThan(5);
    expect([...new Set(shownOnce)].sort()).toEqual(rewritten.map((path) => path.slice(1, -1)).sort());
    expect(rewritten.filter((path) => path !== path.toLowerCase())).toEqual([]);
  });
});
