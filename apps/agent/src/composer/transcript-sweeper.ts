import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, type Dirent } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';

import { INSTALL_MARKER, installMarker, SDK_HOME, sdkHomesIn, transcriptsIn } from './sdk-home';
import { SESSION_TTL_MS, SessionStore } from './sessions';
import { ThreadStore } from './thread-store';

const SWEEP_EVERY_MS = 10 * 60_000;
const UNUSED_HOME_MS = 30 * 24 * 60 * 60_000 + SWEEP_EVERY_MS;
/** How long the conversation about a workflow never saved is kept after its last message: its browser may be gone, and nothing else asks for it. */
export const UNSAVED_CHAT_DAYS = 30;
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const SESSION_FILE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const INSTALL_HOME = /^[0-9a-f]{16}$/;
const running = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
};

/** Deletes the threads about workflows never saved once unused for {@link UNSAVED_CHAT_DAYS}, and the SDK transcripts no thread or live session holds any more — after Clear, a workflow delete or an account deletion — once each is older than a session's TTL, so a turn writing its first lines is never touched. */
@Injectable()
export class TranscriptSweeper implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(TranscriptSweeper.name);
  private readonly root: string;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly threads: ThreadStore,
    private readonly sessions: SessionStore,
    @Inject(SDK_HOME) private readonly sdkHome: string,
  ) {
    this.root = transcriptsIn(sdkHome);
  }

  onApplicationBootstrap(): void {
    this.mark();
    this.dropAbandonedHomes();
    void this.sweep();
    this.timer = setInterval(() => {
      this.mark();
      void this.sweep();
    }, SWEEP_EVERY_MS);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    clearInterval(this.timer);
  }

  /** One sweep; the session ids whose transcripts it deleted. */
  async sweep(now = Date.now()): Promise<string[]> {
    try {
      if (this.threads.enabled) {
        const unused = await this.threads.deleteUnsavedUnused(UNSAVED_CHAT_DAYS);
        if (unused > 0)
          this.logger.log(
            `deleted ${unused} conversation(s) about workflows never saved, unused for ${UNSAVED_CHAT_DAYS} days`,
          );
        const checked = this.sessions.boundThreadIds();
        this.sessions.dropUnbound(checked, await this.threads.existingThreads(checked));
      }
      const files = this.idleTranscripts(now - SESSION_TTL_MS);
      const live = this.sessions.liveSdkSessionIds();
      const held = this.threads.enabled
        ? await this.threads.heldSdkSessions(files.map((f) => f.id))
        : new Set<string>();
      const deleted: string[] = [];
      for (const file of files) {
        if (!live.has(file.id) && !held.has(file.id) && this.remove(file.dir, file.id)) deleted.push(file.id);
      }
      if (deleted.length > 0)
        this.logger.log(`deleted ${deleted.length} composer transcript(s) no thread holds`);
      return deleted;
    } catch (err) {
      this.logger.warn(`transcript sweep failed: ${messageOf(err)}`);
      return [];
    }
  }

  private remove(dir: string, id: string): boolean {
    try {
      rmSync(join(dir, `${id}.jsonl`), { force: true });
      rmSync(join(dir, id), { recursive: true, force: true });
      return true;
    } catch (err) {
      this.logger.warn(`transcript sweep cannot delete ${join(dir, id)}: ${messageOf(err)}`);
      return false;
    }
  }

  private idleTranscripts(before: number): Array<{ dir: string; id: string }> {
    const found: Array<{ dir: string; id: string }> = [];
    for (const project of this.entries(this.root)) {
      if (!project.isDirectory()) continue;
      const dir = join(this.root, project.name);
      for (const entry of this.entries(dir)) {
        const id = SESSION_FILE.exec(entry.name)?.[1];
        const modified = id ? this.modified(join(dir, entry.name)) : undefined;
        if (id && modified !== undefined && modified < before) found.push({ dir, id });
      }
    }
    return found;
  }

  private modified(file: string): number | undefined {
    try {
      return statSync(file, { throwIfNoEntry: false })?.mtimeMs;
    } catch (err) {
      this.logger.warn(`transcript sweep cannot read ${file}: ${messageOf(err)}`);
      return undefined;
    }
  }

  // Sorted, so a sweep goes the same way every time; a directory it cannot read is warned of, since a transcript in it is never swept.
  private entries(dir: string): Dirent[] {
    try {
      return readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.logger.warn(`transcript sweep cannot read ${dir}: ${messageOf(err)}`);
      }
      return [];
    }
  }

  private mark(): void {
    try {
      mkdirSync(this.sdkHome, { recursive: true });
      writeFileSync(join(this.sdkHome, INSTALL_MARKER), installMarker());
    } catch (err) {
      this.logger.warn(`composer home ${this.sdkHome} cannot be marked: ${messageOf(err)}`);
    }
  }

  // Only beside the default home, never beside one a test gave it.
  private dropAbandonedHomes(): void {
    const homes = dirname(this.sdkHome);
    if (homes !== sdkHomesIn(homedir())) return;
    for (const entry of this.entries(homes)) {
      const home = join(homes, entry.name);
      if (entry.isDirectory() && INSTALL_HOME.test(entry.name) && home !== this.sdkHome)
        this.dropIfAbandoned(home);
    }
  }

  // Fail-closed: kept unless its agent no longer runs and has not marked it for 30 days.
  private dropIfAbandoned(home: string): void {
    try {
      const file = join(home, INSTALL_MARKER);
      const marked = statSync(file, { throwIfNoEntry: false });
      if (!marked || marked.mtimeMs > Date.now() - UNUSED_HOME_MS) return;
      const { install, pid } = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
      if (typeof pid !== 'number' || running(pid)) return;
      rmSync(home, { recursive: true, force: true });
      this.logger.log(
        `deleted the composer files of an agent installed at ${String(install)}, unused for 30 days`,
      );
    } catch (err) {
      this.logger.warn(`composer files at ${home} are kept: ${messageOf(err)}`);
    }
  }
}
