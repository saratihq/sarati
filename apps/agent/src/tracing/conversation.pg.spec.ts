import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

import { Client } from 'pg';

import { Collector, type SentEntry } from '../../../service/test/support/collector';
import { ADMIN_URL, createE2eDatabase } from '../../../service/test/support/test-db';
import { AgentProcess, readToEnd, ServiceStub, type SseEvent } from '../testing/composer-harness';
import { mintLocalSession } from '../testing/local-session';

/** In everything a person writes and the model answers; no byte that leaves may hold it. */
const MARK = 'key-7';
/** A name like the words our own routes are made of, so that only where a route comes from can keep it back. */
const NAME = 'annabellina';
const SECRET = `${MARK}-secret-the-service-shares`;
const COMPOSER = 'claude-sonnet-5-5';
const FILLER = 'claude-haiku-5-5';

/** What the stand-in counts for a text. */
const tokensOf = (text: string): number => Math.ceil(text.length / 4);

/** Anthropic's API on this machine, which counts tokens by the words it is given and says: an answer has the composer fill step n1 and then speaks. */
class Model {
  /** What it says and fills in. */
  words = MARK;
  /** `refuses`: the key that fills in is wrong, and the answer stops against its rules. `hangs`: the answer never ends. */
  mood: 'answers' | 'refuses' | 'hangs' = 'answers';
  private answered = 0;
  private readonly server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => {
      if (req.method === 'POST')
        this.answer(JSON.parse(body) as { stream?: boolean; messages: unknown[] }, res);
      else res.writeHead(404).end();
    });
  });

  async listen(): Promise<string> {
    await once(this.server.listen(0, '127.0.0.1'), 'listening');
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  /** Resolves once an answer hangs. */
  async hanging(): Promise<void> {
    await once(this.server, 'hanging');
  }

  close(): void {
    this.server.close();
    this.server.closeAllConnections();
  }

  private answer({ stream, messages }: { stream?: boolean; messages: unknown[] }, res: ServerResponse): void {
    const asked = JSON.stringify(messages.at(-1));
    const message = {
      id: `msg_${MARK}_${++this.answered}`,
      type: 'message',
      role: 'assistant',
      stop_sequence: null,
    };
    if (!stream && this.mood === 'refuses') {
      const error = { type: 'authentication_error', message: `${this.words} is no key` };
      res
        .writeHead(401, { 'content-type': 'application/json' })
        .end(JSON.stringify({ type: 'error', error }));
      return;
    }
    if (!stream) {
      const content = [{ type: 'text', text: JSON.stringify({ text: this.words }) }];
      const usage = { input_tokens: tokensOf(this.words), output_tokens: tokensOf(this.words) };
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ ...message, model: FILLER, content, stop_reason: 'end_turn', usage }));
      return;
    }
    const filled = asked.includes('tool_result');
    const [content_block, deltas] = filled
      ? [{ type: 'text', text: '' }, this.pieces().map((text) => ({ type: 'text_delta', text }))]
      : [
          {
            type: 'tool_use',
            id: `toolu_${MARK}_${this.answered}`,
            name: 'mcp__composer__fill_params',
            input: {},
          },
          [
            {
              type: 'input_json_delta',
              partial_json: JSON.stringify({ node_id: 'n1', intent: this.words.slice(0, 200) }),
            },
          ],
        ];
    const usage = {
      input_tokens: tokensOf(this.words),
      cache_read_input_tokens: 200,
      cache_creation_input_tokens: 3_000,
    };
    const ending = [
      { type: 'content_block_stop', index: 0 },
      {
        type: 'message_delta',
        delta: { stop_reason: filled ? (this.mood === 'refuses' ? 'refusal' : 'end_turn') : 'tool_use' },
        usage: { output_tokens: tokensOf(this.words) },
      },
      { type: 'message_stop' },
    ];
    const events = [
      {
        type: 'message_start',
        message: {
          ...message,
          model: COMPOSER,
          content: [],
          stop_reason: null,
          usage: { ...usage, output_tokens: 1 },
        },
      },
      { type: 'content_block_start', index: 0, content_block },
      ...deltas.map((delta) => ({ type: 'content_block_delta', index: 0, delta })),
      ...(filled && this.mood === 'hangs' ? [] : ending),
    ];
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    if (events.at(-1) === ending.at(-1)) res.end();
    else this.server.emit('hanging');
  }

  /** What it says, a thousand letters at a time. */
  private pieces(): string[] {
    return this.words.match(/.{1,1000}/gs) ?? [];
  }
}

describe('what tracing sends of a conversation with the composer (e2e, the real Agent SDK, a model and a collector on this machine)', () => {
  const stub = new ServiceStub();
  const model = new Model();
  let url: string;
  let collector: Collector;
  let agent: AgentProcess | undefined;

  const canvas = (words: string) => ({
    version: '1.0',
    name: words,
    nodes: [{ id: 'n1', name: words, node_type: 'text.trim', type_version: 1, parameters: { text: words } }],
    edges: [],
  });

  beforeAll(async () => {
    url = await createE2eDatabase(ADMIN_URL);
    await stub.listen();
  }, 30_000);

  afterAll(async () => {
    await stub.close();
    model.close();
    const admin = new Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${new URL(url).pathname.slice(1)} WITH (FORCE)`);
    await admin.end();
  });

  beforeEach(async () => {
    model.mood = 'answers';
    collector = new Collector(200);
    const slowClock = join(__dirname, '../../../service/test/support/slow-clock.ts');
    agent = await AgentProcess.start(
      {
        SECRET_KEY: SECRET,
        WORKFLOW_SERVICE_URL: stub.url,
        DATABASE_URL: url,
        COMPOSER_MODEL: COMPOSER,
        PARAM_MODEL: FILLER,
        ANTHROPIC_BASE_URL: (modelUrl ??= await model.listen()),
        OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${await collector.listen()}`,
        // Claude Code's own, which would send every prompt to the same address.
        CLAUDE_CODE_ENABLE_TELEMETRY: '1',
        OTEL_LOGS_EXPORTER: 'otlp',
        OTEL_METRICS_EXPORTER: 'otlp',
        OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
        OTEL_LOG_USER_PROMPTS: '1',
        OTEL_LOGS_EXPORT_INTERVAL: '50',
        OTEL_METRIC_EXPORT_INTERVAL: '50',
      },
      [slowClock],
    );
  }, 60_000);
  let modelUrl: string | undefined;

  afterEach(async () => {
    await agent?.terminate();
    agent = undefined;
    collector.close();
  });

  /** One message of a person's and its whole answer, with `words` in every text of both. */
  async function say(
    token: string,
    words: string,
    message: string,
    session_id?: unknown,
  ): Promise<SseEvent[]> {
    model.words = words;
    stub.replies.set('/api/compose/catalog', {
      entry: { type: 'text.trim', name: words, parameters: { text: { type: 'STRING', description: words } } },
    });
    stub.replies.set('/api/compose/apply-ops', { ir: canvas(words), applied: [`updated "${words}"`] });
    const body = { message, ir: canvas(words), branch: words, ...(session_id ? { session_id } : {}) };
    const { events, end } = await readToEnd(agent!.turn(token, body, AbortSignal.timeout(40_000)));
    expect(end).toBe('complete');
    return events;
  }

  async function ask(
    status: number,
    method: string,
    path: string,
    token: string,
    body?: unknown,
  ): Promise<void> {
    const res = await fetch(`${agent!.base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        'user-agent': `${MARK}-program`,
        'x-forwarded-for': `203.0.113.7, ${MARK}`,
        'content-type': 'application/json',
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    expect([path, res.status, text]).toEqual([path, status, text]);
  }

  /** Stops the agent and gives what it sent: the requests it answered, and its calls to a model. */
  async function sent(): Promise<{ requests: SentEntry[]; calls: SentEntry[]; bytes: string }> {
    await agent!.terminate();
    agent = undefined;
    expect(new Set(collector.deliveries.map((delivery) => delivery.url))).toEqual(new Set(['/v1/traces']));
    const entries = collector.entries();
    return {
      requests: entries.filter(({ kind }) => kind === 2),
      calls: entries.filter(({ attributes }) => 'gen_ai.operation.name' in attributes),
      bytes: Buffer.concat(collector.deliveries.map(({ body }) => body)).toString('latin1'),
    };
  }

  it('of each answer which model, how long, its tokens and whether it failed, and not one word of either side', async () => {
    const person = `${MARK}-person`;
    const token = await mintLocalSession(SECRET, person, { claims: { email: `${MARK}@example.test` } });
    const words = `${MARK} ${NAME}`;
    const first = await say(token, words, `Please, ${words}`);
    const session_id = String(first[0]!.data.session_id);
    // The conversation did take place: the step was filled in, and the model's words arrived.
    expect(first.map(({ event }) => event)).toEqual(
      expect.arrayContaining(['op_applied', 'assistant_text', 'done']),
    );
    expect(JSON.stringify(first)).toContain(NAME);
    model.mood = 'refuses';
    const second = await say(token, words, words, session_id);
    model.mood = 'answers';
    expect(second.map(({ event }) => event)).toContain('error');

    const question_id = 'a3c1f1de-6d0e-4c0f-9a55-0c8f6f1f7a11';
    await ask(404, 'POST', '/api/composer/answer', token, { session_id, question_id, answer: words });
    await ask(200, 'POST', '/api/composer/token', token, { session_id });
    await ask(200, 'POST', '/api/composer/attach', token, { scratch: true });
    await ask(200, 'GET', `/api/composer/status?who=${MARK}`, token);
    await ask(201, 'POST', '/api/composer/clear', token, { scratch: true });
    await ask(404, 'GET', `/api/composer/${NAME}`, token);
    await ask(200, 'GET', '/api/health', token);

    const { requests, calls, bytes } = await sent();
    expect(requests.map(({ name, attributes }) => [name, attributes['http.response.status_code']])).toEqual([
      ['POST /api/composer/stream', 200],
      ['POST /api/composer/stream', 200],
      ['POST /api/composer/answer', 404],
      ['POST /api/composer/token', 200],
      ['POST /api/composer/attach', 200],
      ['GET /api/composer/status', 200],
      ['POST /api/composer/clear', 201],
      ['GET', 404],
    ]);
    const [stream, refused] = requests as [SentEntry, SentEntry];
    const of = (operation: string, asked: string) => ({
      'gen_ai.operation.name': operation,
      'gen_ai.provider.name': 'anthropic',
      'gen_ai.request.model': asked,
    });
    expect(calls).toEqual([
      expect.objectContaining({
        name: `invoke_agent ${COMPOSER}`,
        parent: stream.id,
        failed: false,
        // Both calls of the answer, the cached tokens within the input.
        attributes: {
          ...of('invoke_agent', COMPOSER),
          'gen_ai.usage.input_tokens': 6_400 + 2 * tokensOf(words),
          'gen_ai.usage.cache_read.input_tokens': 400,
          'gen_ai.usage.cache_creation.input_tokens': 6_000,
          'gen_ai.usage.output_tokens': 2 * tokensOf(words),
        },
      }),
      expect.objectContaining({
        name: `chat ${FILLER}`,
        parent: stream.id,
        failed: false,
        attributes: {
          ...of('chat', FILLER),
          'gen_ai.usage.input_tokens': tokensOf(words),
          'gen_ai.usage.output_tokens': tokensOf(words),
        },
      }),
      expect.objectContaining({ name: `invoke_agent ${COMPOSER}`, parent: refused.id, failed: true }),
      expect.objectContaining({ name: `chat ${FILLER}`, parent: refused.id, failed: true }),
    ]);
    expect(calls.slice(2).map(({ attributes }) => attributes['error.type'])).toEqual([
      'refusal',
      'authentication_failed',
    ]);
    expect(bytes).toContain('composer_thread_events');
    const counted = requests.filter(({ attributes }) => 'sarati.queries.count' in attributes);
    expect(counted.map(({ name }) => name)).toEqual([
      'POST /api/composer/attach',
      'POST /api/composer/clear',
    ]);

    for (const [what, secret] of Object.entries({
      MARK,
      NAME,
      token,
      session_id,
      key: 'sk-test',
      address: '203.0.113.7',
    })) {
      expect([what, bytes.includes(secret)]).toEqual([what, false]);
    }
  }, 120_000);

  it('the same of a short and a long one, all but the tokens as the vendor counts them: no number of characters or pieces', async () => {
    for (const [person, words] of [
      ['short', 'a'],
      ['long', 'a'.repeat(15_000)],
    ] as const) {
      const token = await mintLocalSession(SECRET, person);
      const events = await say(token, words, words);
      expect(JSON.stringify(events)).toContain(words);
    }
    const { requests, calls } = await sent();
    const told = ({ name, attributes }: SentEntry) => [
      name,
      Object.fromEntries(Object.entries(attributes).filter(([field]) => !field.startsWith('gen_ai.usage.'))),
    ];
    expect(calls).toHaveLength(4);
    expect(calls.slice(2).map(told)).toEqual(calls.slice(0, 2).map(told));
    expect(calls.map(({ attributes }) => attributes['gen_ai.usage.output_tokens'])).toEqual([
      2, 1, 7_500, 3_750,
    ]);
    expect(requests.map(told)).toEqual(
      Array(2).fill([
        'POST /api/composer/stream',
        {
          'http.request.method': 'POST',
          'http.route': '/api/composer/stream',
          'http.response.status_code': 200,
        },
      ]),
    );
  }, 120_000);

  it('of an answer a stop cuts off, that it was interrupted', async () => {
    model.mood = 'hangs';
    const token = await mintLocalSession(SECRET, 'cut-off');
    const hangs = model.hanging();
    const said = say(token, MARK, MARK);
    await hangs;
    const { requests, calls, bytes } = await sent();
    await said;
    expect(calls.map(({ name, failed, attributes }) => [name, failed, attributes['error.type']])).toEqual([
      [`invoke_agent ${COMPOSER}`, true, 'interrupted'],
      [`chat ${FILLER}`, false, undefined],
    ]);
    expect(requests).toHaveLength(1);
    expect(bytes).not.toContain(MARK);
  }, 60_000);
});
