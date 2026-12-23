import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { ShutdownDeadline } from '../common/shutdown-deadline';
import { isolatedSdk, transcriptsIn } from './sdk-home';
import { LAST_WORDS_MS } from './composer.service';
import { SessionStore } from './sessions';
import { ThreadStore } from './thread-store';
import { TranscriptSweeper } from './transcript-sweeper';

const run = promisify(execFile);

function fakeModel(seen: string[]): Server {
  return createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => {
      seen.push(JSON.stringify(req.headers), body);
      if (!req.url?.startsWith('/v1/messages')) {
        res.writeHead(404).end('{}');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const message = {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-5-5',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      };
      for (const event of [
        { type: 'message_start', message },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
        { type: 'content_block_stop', index: 0 },
        {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: { output_tokens: 1 },
        },
        { type: 'message_stop' },
      ])
        res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      res.end();
    });
  });
}

const jsonlUnder = (dir: string): string[] =>
  existsSync(dir)
    ? readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.jsonl'))
    : [];

function write(file: string, content: string): void {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, content);
}

const header = (marker: string): string =>
  JSON.stringify({ env: { ANTHROPIC_CUSTOM_HEADERS: `x-marker: ${marker}` } });

describe('the real Agent SDK, run as the composer runs it (a fake model on loopback)', () => {
  it("writes its transcript where the composer resumes and sweeps it, resumes it from any working directory, reads no user, project or local settings or CLAUDE.md, and leaves the user's ~/.claude alone", async () => {
    const root = mkdtempSync(join(tmpdir(), 'sdk-contract-'));
    const userHome = join(root, 'home');
    const sdkHome = join(userHome, '.sarati', 'composer', 'install');
    const startedIn = [join(root, 'first'), join(root, 'second')];
    const markers: Record<string, string> = {
      [join(sdkHome, 'CLAUDE.md')]: 'MARKER-SDK-HOME-CLAUDE-MD',
      [join(sdkHome, '.claude', 'CLAUDE.md')]: 'MARKER-PROJECT-CLAUDE-MD',
      [join(sdkHome, 'CLAUDE.local.md')]: 'MARKER-LOCAL-CLAUDE-MD',
      [join(userHome, '.claude', 'CLAUDE.md')]: 'MARKER-USERS-OWN-CLAUDE-MD',
      [join(userHome, 'CLAUDE.md')]: 'MARKER-HOME-FOLDER-CLAUDE-MD',
      [join(userHome, '.sarati', 'CLAUDE.md')]: 'MARKER-PARENT-FOLDER-CLAUDE-MD',
      [join(startedIn[0]!, 'CLAUDE.md')]: 'MARKER-STARTED-IN-CLAUDE-MD',
    };
    const settings: Record<string, string> = {
      [join(sdkHome, 'settings.json')]: 'MARKER-USER-SETTINGS',
      [join(sdkHome, '.claude', 'settings.json')]: 'MARKER-PROJECT-SETTINGS',
      [join(sdkHome, '.claude', 'settings.local.json')]: 'MARKER-LOCAL-SETTINGS',
      [join(userHome, '.claude', 'settings.json')]: 'MARKER-USERS-OWN-SETTINGS',
    };
    for (const [file, marker] of Object.entries(markers)) write(file, marker);
    for (const [file, marker] of Object.entries(settings)) write(file, header(marker));
    for (const dir of startedIn) mkdirSync(dir, { recursive: true });
    const seen: string[] = [];
    const model = fakeModel(seen);
    await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve));
    const sessions = new SessionStore();
    try {
      const isolation = isolatedSdk(sdkHome, 'sk-ant-contract-test-not-a-key');
      const turn = async (cwd: string, prompt: string, resume?: string) => {
        const options = {
          model: 'claude-sonnet-5-5',
          tools: [],
          maxTurns: 1,
          ...(resume ? { resume } : {}),
          ...isolation,
          env: {
            ...isolation.env,
            HOME: userHome,
            ANTHROPIC_BASE_URL: `http://127.0.0.1:${(model.address() as AddressInfo).port}`,
          },
        };
        const { stdout } = await run(
          process.execPath,
          [join(__dirname, '..', 'testing', 'sdk-turn.mjs'), JSON.stringify({ prompt, options })],
          { cwd, env: { PATH: process.env.PATH, HOME: userHome }, timeout: 60_000 },
        );
        return JSON.parse(stdout) as { sessionId: string; result: string; errors: string[] };
      };

      const first = await turn(startedIn[0]!, 'say ok');
      const second = await turn(startedIn[1]!, 'say ok again', first.sessionId);

      expect(first).toEqual({ sessionId: expect.any(String), result: 'success', errors: [] });
      expect(second).toEqual({ ...first });
      expect(new ThreadStore(null, sdkHome, new ShutdownDeadline()).transcriptExists(first.sessionId)).toBe(
        true,
      );
      expect(jsonlUnder(join(userHome, '.claude'))).toEqual([]);
      const sent = seen.join('\n');
      expect(sent).toContain('say ok again');
      for (const marker of [...Object.values(markers), ...Object.values(settings)]) {
        expect(sent).not.toContain(marker);
      }

      const [file, ...others] = jsonlUnder(transcriptsIn(sdkHome));
      expect(others).toEqual([]);
      const old = Date.now() / 1000 - 3600;
      utimesSync(join(transcriptsIn(sdkHome), file!), old, old);
      const memoryOnly = { enabled: false } as unknown as ThreadStore;
      expect(await new TranscriptSweeper(memoryOnly, sessions, sdkHome).sweep()).toEqual([first.sessionId]);
      expect(new ThreadStore(null, sdkHome, new ShutdownDeadline()).transcriptExists(first.sessionId)).toBe(
        false,
      );
    } finally {
      sessions.onApplicationShutdown();
      await new Promise((resolve) => model.close(resolve));
      rmSync(root, { recursive: true, force: true });
    }
  }, 90_000);

  it('ends a closed turn in the time a stop gives it, though the program behind it hears nothing', async () => {
    const home = mkdtempSync(join(tmpdir(), 'sdk-contract-'));
    const testing = join(__dirname, '..', 'testing');
    const options = {
      ...isolatedSdk(join(home, 'sdk'), 'sk-ant-contract-test-not-a-key'),
      pathToClaudeCodeExecutable: join(testing, 'deaf-claude.mjs'),
    };
    mkdirSync(join(home, 'sdk'));
    try {
      const { stdout } = await run(
        process.execPath,
        [join(testing, 'sdk-turn.mjs'), JSON.stringify({ prompt: 'hi', options, close: true })],
        { env: { PATH: process.env.PATH, HOME: home }, timeout: 30_000 },
      );
      const turn = JSON.parse(stdout) as { sessionId: string; closedInMs: number };
      expect(turn).toMatchObject({ sessionId: 'deaf', result: null, errors: [] });
      expect(turn.closedInMs).toBeLessThan(LAST_WORDS_MS - 500);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 40_000);
});
