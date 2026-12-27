import type { ConfigService } from '@nestjs/config';
import { ActionError, type FetchLike, type FetchLikeResponse } from '@sarati/actions-sdk';
import type { DataSource } from 'typeorm';

import { DomainError } from '../common/domain-error';
import type { ConnectionsService, ManagedConnectionRef } from '../connections/connections.service';
import type { EnvConfig } from '../config/env.config';
import type { AgentModelAuth, AgentProvider } from '../runtime/agent';
import { AgentModelCallProvider } from './agent-model-call.provider';
import { ComposioProvider } from '../connections/composio.provider';
import { ComposioUsageService } from '../platform/composio-usage.service';
import { PlatformKeysService } from '../platform/platform-keys.service';

/** A fake `fetch` returning a canned JSON response and recording each call's url/headers/body. */
function fakeFetch(handler: (url: string) => { status: number; body: unknown }): {
  impl: FetchLike;
  calls: Array<{ url: string; headers: Record<string, string>; body: unknown }>;
} {
  const calls: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
  const impl: FetchLike = (input, init) => {
    const url = String(input);
    const rawHeaders = init?.headers ?? {};
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawHeaders)) headers[k.toLowerCase()] = String(v);
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : init?.body;
    calls.push({ url, headers, body });
    const { status, body: resBody } = handler(url);
    const res: FetchLikeResponse = {
      status,
      headers: { forEach: (cb) => cb('application/json', 'content-type') },
      text: () => Promise.resolve(JSON.stringify(resBody)),
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
    };
    return Promise.resolve(res);
  };
  return { impl, calls };
}

function config(): ConfigService<{ env: EnvConfig }, true> {
  const env = { composioBaseUrl: 'https://backend.composio.dev' };
  return { get: () => env } as unknown as ConfigService<{ env: EnvConfig }, true>;
}

/** The stored Composio key — the managed rail's only source now that it is not an env var. */
function platformKeys(apiKey = 'ak_test'): PlatformKeysService {
  return {
    scopeFor: (userId: string) => Promise.resolve({ kind: 'user' as const, userId }),
    composioApiKey: () => Promise.resolve(apiKey),
  } as unknown as PlatformKeysService;
}

/** The scope rule and the Composio client a managed connection opens its transport through, charging nothing. */
function managed(apiKey = 'ak_test'): [PlatformKeysService, ComposioProvider] {
  const keys = platformKeys(apiKey);
  const usage = { charge: () => Promise.resolve() } as unknown as ComposioUsageService;
  return [keys, new ComposioProvider({} as DataSource, config(), keys, usage)];
}

function connections(over: {
  ref?: ManagedConnectionRef | null;
  credential?: unknown;
  /** The runner's own accounts for the model's provider. */
  own?: string[];
  /** The app the chosen connection is for. */
  provider?: string;
}): ConnectionsService {
  const own = over.ref ? { provider: over.provider ?? 'openai', status: over.ref.status } : null;
  return {
    managedRef: jest.fn().mockResolvedValue(over.ref ?? null),
    getCredential: jest.fn().mockResolvedValue(over.credential ?? null),
    ownConnections: jest.fn((_userId: string, ids: string[]) =>
      Promise.resolve(new Map(own ? ids.map((id) => [id, own]) : [])),
    ),
    accountsServing: jest.fn((_userId: string, apps: readonly string[]) =>
      Promise.resolve((over.own ?? []).map((id) => ({ id, provider: apps[0], managed: false }))),
    ),
  } as unknown as ConnectionsService;
}

const byoRef: ManagedConnectionRef = {
  id: 'c1',
  authType: 'token',
  status: 'active',
  connectedAccountId: null,
  keyRevision: 0,
};
const managedRef: ManagedConnectionRef = {
  id: 'c1',
  authType: 'managed',
  status: 'active',
  connectedAccountId: 'ca__test',
  keyRevision: 0,
};

/** A one-turn request (system + a single user message, no tools). */
function req(provider: AgentProvider, model: string) {
  return { provider, model, system: 'hi', messages: [{ role: 'user' as const, content: 'go' }], tools: [] };
}

const authFor = (connection: unknown): AgentModelAuth => ({ connection, externalUserId: 'u', dryRun: false });

describe('AgentModelCallProvider', () => {
  it('routes an OpenAI model to chat-completions with a BYO bearer key in Authorization', async () => {
    const { impl, calls } = fakeFetch(() => ({
      status: 200,
      body: { choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 4, completion_tokens: 2 } },
    }));
    const provider = new AgentModelCallProvider(
      connections({ ref: byoRef, credential: { api_key: 'sk-openai' } }),
      impl,
    );

    const turn = await provider.call(req('openai', 'gpt-4o'), authFor({ connectionId: 'c1' }));

    expect(turn.text).toBe('ok');
    expect(turn.usage).toEqual({ inputTokens: 4, outputTokens: 2, totalTokens: 6 });
    expect(calls[0]!.url).toContain('api.openai.com');
    expect(calls[0]!.headers['authorization']).toBe('Bearer sk-openai');
  });

  it('routes a Gemini model with the BYO key as a `?key=` query param (its scheme)', async () => {
    const { impl, calls } = fakeFetch(() => ({
      status: 200,
      body: { candidates: [{ content: { parts: [{ text: 'ok' }] } }] },
    }));
    const provider = new AgentModelCallProvider(
      connections({ ref: byoRef, credential: { api_key: 'g-key' }, provider: 'gemini' }),
      impl,
    );

    const turn = await provider.call(req('gemini', 'gemini-2.0-flash'), authFor({ connectionId: 'c1' }));

    expect(turn.text).toBe('ok');
    expect(calls[0]!.url).toContain('generativelanguage.googleapis.com');
    expect(calls[0]!.url).toContain('key=g-key'); // in the query string, not a header
    expect(calls[0]!.headers['authorization']).toBeUndefined();
  });

  it('runs a MANAGED Claude connection through the Composio proxy transport (SDK holds no key)', async () => {
    const { impl, calls } = fakeFetch((url) => {
      expect(url).toContain('/api/v3/tools/execute/proxy');
      return {
        status: 200,
        body: { data: { content: [{ type: 'text', text: 'ok' }] }, status: 200, headers: {} },
      };
    });
    const provider = new AgentModelCallProvider(
      connections({ ref: managedRef, provider: 'claude' }),
      impl,
      ...managed(),
    );

    const turn = await provider.call(req('claude', 'claude-opus-4-8'), authFor({ connectionId: 'c1' }));

    expect(turn.text).toBe('ok');
    // The proxy carried the managed account id — never a raw token.
    expect(calls[0]!.body).toMatchObject({ connected_account_id: 'ca__test' });
  });

  it('runs a step with no account chosen as the runner’s only account for the provider', async () => {
    const { impl, calls } = fakeFetch(() => ({
      status: 200,
      body: { choices: [{ message: { content: 'ok' } }] },
    }));
    const store = connections({ ref: byoRef, credential: { api_key: 'sk-only' }, own: ['only-openai'] });
    const provider = new AgentModelCallProvider(store, impl);

    const turn = await provider.call(req('openai', 'gpt-4o'), authFor(undefined));

    expect(turn.text).toBe('ok');
    expect(calls[0]!.headers['authorization']).toBe('Bearer sk-only');
    expect(store.getCredential).toHaveBeenCalledWith('u', 'only-openai');
  });

  it('fails with NO account as a 422 naming the step, the provider AND where the credential goes', async () => {
    const provider = new AgentModelCallProvider(connections({ ref: null }));
    const err = await provider
      .call(req('claude', 'claude-opus-4-8'), { ...authFor(undefined), stepName: 'Think it over' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).status).toBe(422);
    const message = (err as DomainError).message;
    expect(message).toContain('Step "Think it over" has no Claude account to run as');
    // The reason the platform key does not cover this is part of the message, or it reads as a bug.
    expect(message).toContain('Integrations');
    expect(message).toContain('AI composer only');
  });

  it("names the right app for a provider whose platform key isn't ours to explain", async () => {
    const provider = new AgentModelCallProvider(connections({ ref: null }));
    const err = await provider.call(req('openai', 'gpt-5'), authFor(undefined)).catch((e: unknown) => e);
    const message = (err as DomainError).message;
    expect(message).toContain('no OpenAI account to run as');
    expect(message).not.toContain('AI composer');
  });

  // The run-as rule decided an active account, which went inactive before the model call asked for it.
  it.each([
    [
      'on Default',
      {},
      'Step "Think it over" runs as a Claude account that isn\'t active — pick another of your Claude accounts on the step',
    ],
    [
      'under an environment, by its current name',
      { environmentId: 'env-1', environment: 'staging-before-rename' },
      'The Claude account for staging no longer works, so "Think it over" can\'t run there. An owner or admin of the workspace connects Claude again and picks that account under Integrations → Environments.',
    ],
  ])(
    'an account lost after the decision is worded as the decision would (%s)',
    async (_name, where, expected) => {
      const lapsed: ManagedConnectionRef = { ...managedRef, status: 'pending' };
      const store = {
        ...connections({ ref: lapsed }),
        ownConnections: jest.fn((_userId: string, ids: string[]) =>
          Promise.resolve(
            new Map(ids.map((id) => [id, { provider: 'claude', status: 'active', managed: true }])),
          ),
        ),
        resolveSlotConnection: jest.fn().mockResolvedValue({
          id: 'c1',
          ownerUserId: 'owner',
          provider: 'claude',
          status: 'active',
          managed: true,
        }),
        environmentPlaceOf: jest.fn().mockResolvedValue({ name: 'staging', personal: false }),
      } as unknown as ConnectionsService;
      const provider = new AgentModelCallProvider(store, undefined, ...managed());

      const err = await provider
        .call(req('claude', 'claude-opus-4-8'), {
          ...authFor({ connectionId: 'c1' }),
          stepName: 'Think it over',
          ...where,
        })
        .catch((e: unknown) => e);

      expect(err).toBeInstanceOf(DomainError);
      expect((err as DomainError).message).toBe(expected);
    },
  );

  it.each([
    ['Default, with an only account', {}],
    ['an environment, with a slot', { environmentId: 'env-1' }],
  ])(
    'a credential handed inline calls the model as handed on %s — never swapped for an account',
    async (_label, where) => {
      const { impl, calls } = fakeFetch(() => ({
        status: 200,
        body: { choices: [{ message: { content: 'ok' } }] },
      }));
      const store = {
        ...connections({ ref: byoRef, credential: { api_key: 'sk-stored' }, own: ['only-openai'] }),
        resolveSlotConnection: jest.fn().mockResolvedValue({
          id: 'slot-openai',
          ownerUserId: 'owner',
          provider: 'openai',
          status: 'active',
          managed: false,
        }),
      } as unknown as ConnectionsService;
      const provider = new AgentModelCallProvider(store, impl);

      await provider.call(req('openai', 'gpt-4o'), { ...authFor({ api_key: 'sk-inline' }), ...where });

      expect(calls[0]!.headers['authorization']).toBe('Bearer sk-inline');
      expect(store.getCredential).not.toHaveBeenCalled();
      expect(store.resolveSlotConnection).not.toHaveBeenCalled();
      expect(store.accountsServing).not.toHaveBeenCalled();
    },
  );

  it('a dry run that may use no account calls no model, a key handed inline included', async () => {
    const { impl, calls } = fakeFetch(() => ({ status: 200, body: {} }));
    const provider = new AgentModelCallProvider(connections({ own: ['only-openai'] }), impl);
    for (const connection of [undefined, { connectionId: 'only-openai' }, { api_key: 'sk-inline' }]) {
      await expect(
        provider.call(req('openai', 'gpt-4o'), {
          ...authFor(connection),
          dryRun: { readsAccounts: false },
        }),
      ).rejects.toMatchObject({ status: 403 });
    }
    expect(calls).toEqual([]);
  });

  describe('which failures asking again can help', () => {
    const inline = authFor({ api_key: 'sk-inline' });
    const answered = async (fetchImpl: FetchLike): Promise<number | null> => {
      const provider = new AgentModelCallProvider(connections({}), fetchImpl);
      const err = await provider.call(req('claude', 'claude-opus-4-8'), inline).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      return provider.askAgainIn(err);
    };
    const status = (code: number): FetchLike =>
      fakeFetch(() => ({ status: code, body: { error: { message: 'no' } } })).impl;

    it.each([408, 429, 500, 502, 503, 504, 529])('an answer of %i', async (code) => {
      expect(await answered(status(code))).toBe(0);
    });

    it.each([400, 401, 403, 404, 413, 422, 501])('not an answer of %i', async (code) => {
      expect(await answered(status(code))).toBeNull();
    });

    it('a connection that broke once the call was out', async () => {
      const reset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET', syscall: 'read' });
      expect(await answered(() => Promise.reject(reset))).toBe(0);
    });

    it('a call that ran out of time', async () => {
      jest.useFakeTimers();
      try {
        const asked = answered(() => new Promise(() => undefined));
        await jest.advanceTimersByTimeAsync(60_000);
        expect(await asked).toBe(0);
      } finally {
        jest.useRealTimers();
      }
    });

    it('and in how long, when the vendor says so', () => {
      const busy = new ActionError({ message: 'slow down', code: 'http_error', status: 429 });
      const provider = new AgentModelCallProvider(connections({}));
      expect(provider.askAgainIn(Object.assign(busy, { retryAfterMs: 25_000 }))).toBe(25_000);
    });

    it('not an answer that makes no sense, a step with no account, or a fault of our own', async () => {
      expect(await answered(fakeFetch(() => ({ status: 200, body: {} })).impl)).toBeNull();
      const provider = new AgentModelCallProvider(connections({}));
      expect(provider.askAgainIn(new DomainError('pick an account', 422))).toBeNull();
      expect(provider.askAgainIn(new TypeError('x is undefined'))).toBeNull();
    });
  });

  it('throws on an unsupported provider', async () => {
    const provider = new AgentModelCallProvider(connections({ ref: byoRef, provider: 'grok' }));
    const err = await provider
      .call(req('grok' as AgentProvider, 'x'), authFor({ connectionId: 'c1' }))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain('unsupported provider');
  });
});
