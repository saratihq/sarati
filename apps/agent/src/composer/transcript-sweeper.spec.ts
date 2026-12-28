import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Logger } from '@nestjs/common';

import { AN_HOUR_AGO, exitedPid, markHome, plantTranscript } from '../testing/transcripts';
import { INSTALL_MARKER, transcriptsIn } from './sdk-home';
import { SESSION_TTL_MS, SessionStore } from './sessions';
import type { ThreadStore } from './thread-store';
import { TranscriptSweeper } from './transcript-sweeper';

const memoryOnly = { enabled: false } as unknown as ThreadStore;

describe('TranscriptSweeper', () => {
  let root: string;
  let sessions: SessionStore;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'sweeper-'));
    sessions = new SessionStore();
  });

  afterEach(() => {
    sessions.onApplicationShutdown();
    rmSync(root, { recursive: true, force: true });
  });

  it('keeps a session that binds a thread while the sweep asks the database which threads remain', async () => {
    const cleared = sessions.create(null, null);
    cleared.threadId = randomUUID();
    const binding = sessions.create(null, null);
    const threads = {
      enabled: true,
      deleteUnsavedUnused: (): Promise<number> => Promise.resolve(0),
      existingThreads: (): Promise<Set<string>> => {
        binding.threadId = randomUUID();
        return Promise.resolve(new Set<string>());
      },
      heldSdkSessions: (): Promise<Set<string>> => Promise.resolve(new Set<string>()),
    } as unknown as ThreadStore;

    await new TranscriptSweeper(threads, sessions, join(root, 'home')).sweep();

    expect(sessions.get(cleared.id)).toBeUndefined();
    expect(sessions.get(binding.id)).toBe(binding);
  });

  it("deletes a transcript once it has been idle for longer than a session's TTL, and not before", async () => {
    const home = join(root, 'home');
    const dir = join(transcriptsIn(home), '-app');
    const id = plantTranscript(dir);
    const idleSince = AN_HOUR_AGO * 1000;
    const sweeper = new TranscriptSweeper(memoryOnly, sessions, home);

    expect(await sweeper.sweep(idleSince + SESSION_TTL_MS - 1_000)).toEqual([]);
    expect(await sweeper.sweep(idleSince + SESSION_TTL_MS + 1_000)).toEqual([id]);
    expect(existsSync(join(dir, `${id}.jsonl`))).toBe(false);
  });

  it('warns of a transcript it cannot delete and still deletes the rest', async () => {
    const home = join(root, 'home');
    const locked = join(transcriptsIn(home), '-a-locked');
    const stuck = plantTranscript(locked);
    const swept = plantTranscript(join(transcriptsIn(home), '-b-open'));
    chmodSync(locked, 0o500);
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const deleted = await new TranscriptSweeper(memoryOnly, sessions, home).sweep();

      expect(deleted).toEqual([swept]);
      expect(existsSync(join(locked, `${stuck}.jsonl`))).toBe(true);
      expect(warn.mock.calls.map(([line]) => String(line))).toEqual([
        expect.stringContaining(`transcript sweep cannot delete ${join(locked, stuck)}`),
      ]);
    } finally {
      chmodSync(locked, 0o700);
      warn.mockRestore();
    }
  });

  it('marks a home it was given as its own and leaves alone every directory beside it, even one whose agent stopped and whose install is gone', () => {
    const home = join(root, 'given');
    const beside = join(root, 'aaaaaaaaaaaaaaaa');
    markHome(beside, { install: join(root, 'an-install'), pid: exitedPid(), daysAgo: 31 });
    const sweeper = new TranscriptSweeper(memoryOnly, sessions, home);

    sweeper.onApplicationBootstrap();
    sweeper.onApplicationShutdown();

    expect(existsSync(join(home, INSTALL_MARKER))).toBe(true);
    expect(existsSync(beside)).toBe(true);
  });
});
