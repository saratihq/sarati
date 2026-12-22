import { bootService, THIS_SERVICE, type ServiceProcess } from './support/service-process';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

/** Built-in steps answer within their limits (a child process, mock auth). */
describe('built-in step limits (e2e)', () => {
  let service: ServiceProcess;

  beforeAll(async () => {
    service = await bootService({ service: THIS_SERVICE, databaseUrl: await createE2eDatabase(ADMIN_URL) });
  }, 120_000);
  afterAll(() => service?.crash());

  async function testStep(nodeType: string, parameters: Record<string, unknown>): Promise<unknown> {
    const res = await fetch(`${service.base}/api/runs/test-step`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ node: { id: 'step', node_type: nodeType, parameters } }),
      signal: AbortSignal.timeout(40_000),
    });
    return { status: res.status, text: await res.text() };
  }

  /** What `work` answers, and the longest the service took over a health check meanwhile. */
  async function alongsideHealth<T>(work: Promise<T>): Promise<{ answer: T; slowestMs: number }> {
    let slowestMs = 0;
    let done = false;
    const answer = work.finally(() => (done = true));
    answer.catch(() => undefined); // the health check below may fail first
    while (!done) {
      const started = Date.now();
      const res = await fetch(`${service.base}/api/health`, { signal: AbortSignal.timeout(10_000) });
      expect(res.status).toBe(200);
      slowestMs = Math.max(slowestMs, Date.now() - started);
      await new Promise((r) => setTimeout(r, 50));
    }
    return { answer: await answer, slowestMs };
  }

  const pattern = { text: `${'a'.repeat(40)}!`, pattern: '^(a+)+$', useRegex: true };
  const tookTooLong = (what: string): string =>
    `This ${what} took too long. Make it simpler, or give it less data.`;

  it.each([
    [
      'date.next_day_of_week',
      { dayOfWeek: 'Monday' },
      'Day of week must be a whole number from 0 (Sunday) to 6 (Saturday)',
    ],
    ['text.replace', { ...pattern, find: pattern.pattern, replacement: '' }, tookTooLong('pattern')],
    ['text.find', pattern, tookTooLong('pattern')],
    ['text.find_all', pattern, tookTooLong('pattern')],
    [
      'json.run_jsonata_query',
      { data: {}, query: '( $f := function($x){ $f($x + 1) }; $f(1) )' },
      tookTooLong('query'),
    ],
    [
      'http.send_request',
      { url: 'https://example.com', method: 'GET', headers: { 'x-title': `a${' '.repeat(200_000)}\nb` } },
      'header \\"x-title\\" has a line break',
    ],
  ])('%s names its limit', async (nodeType, parameters, message) => {
    const { answer, slowestMs } = await alongsideHealth(testStep(nodeType, parameters));
    expect(answer).toMatchObject({ status: 422, text: expect.stringContaining(message) as string });
    expect(slowestMs).toBeLessThan(2_000);
  });

  it.each([
    [
      'text.slugify',
      { text: `Cafe${'\u0301'.repeat(100_000)}${'\u0323'.repeat(100_000)} noir` },
      'cafe-noir',
    ],
    ['http.parse_url', { url: `https://example.com/?${'a&'.repeat(400_000)}b=last` }, '"b":"last"'],
  ])('%s takes a large input', async (nodeType, parameters, result) => {
    const { answer, slowestMs } = await alongsideHealth(testStep(nodeType, parameters));
    expect(answer).toMatchObject({ status: 201, text: expect.stringContaining(result) as string });
    expect(slowestMs).toBeLessThan(2_000);
  });
});
