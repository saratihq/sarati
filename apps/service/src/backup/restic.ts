import { cutText } from '../common/whole-json';
import { regionOf } from './backup-storage';
import { type Ended, firstError, lastWords, type Program, runProgram, startProgram } from './program';
import type { BackupSettings } from './settings';

const WRONG_PASSPHRASE = 12;
const MAX_REASON = 300;
// restic can end before it has read the last words of the command it saves, so they come past it, on descriptor 3.
const PAST_RESTIC = ['sh', '-c', 'exec "$@" 2>&3', 'sh'];

/** restic ended badly; the message holds none of the settings' values. */
export class ResticFailed extends Error {
  constructor(
    message: string,
    readonly wrongPassphrase: boolean,
  ) {
    super(message);
    this.name = 'ResticFailed';
  }
}

/** One night's repository: every call opens it anew, and none leaves a cache behind. */
export class Restic {
  constructor(
    private readonly settings: BackupSettings,
    private readonly folder: string,
    private readonly limit?: AbortSignal,
  ) {}

  async init(): Promise<void> {
    await this.run('init', ['init']);
  }

  /** Save `content` as the file `name`, in a snapshot of its own. */
  async save(name: string, content: string): Promise<void> {
    await this.run(`save ${name}`, ['backup', '--stdin', '--stdin-filename', name], content);
  }

  /** Save what `command` prints as the file `name`; one that ends badly leaves no snapshot. It gets an empty environment but for PATH. */
  async saveOutputOf(name: string, command: string[]): Promise<void> {
    const clean = [...PAST_RESTIC, 'env', '-i', `PATH=${process.env.PATH ?? ''}`, ...command];
    await this.run(`save ${name}`, [
      'backup',
      '--stdin-from-command',
      '--stdin-filename',
      name,
      '--',
      ...clean,
    ]);
  }

  async check(): Promise<void> {
    await this.run('check', ['check', '--no-lock']);
  }

  /** The content of the file `name`. */
  async read(name: string): Promise<string> {
    return this.run(`read ${name}`, readArgs(name));
  }

  /** The file `name` as a stream: only once `whole` has resolved did all of it come through. */
  stream(name: string): { program: Program; whole: Promise<void> } {
    const program = startProgram('restic', this.argsOf(readArgs(name)), this.env(), this.limit);
    program.child.stdin.end();
    return { program, whole: program.ended.then((end) => this.assertWell(`read ${name}`, end)) };
  }

  private async run(what: string, args: string[], input?: string): Promise<string> {
    const end = await runProgram('restic', this.argsOf(args), { env: this.env(), input, limit: this.limit });
    this.assertWell(what, end);
    return end.stdout;
  }

  private argsOf(args: string[]): string[] {
    return ['--quiet', '--no-cache', ...args];
  }

  private env(): Record<string, string> {
    const { to, keyId, key, passphrase } = this.settings;
    return {
      PATH: process.env.PATH ?? '',
      TMPDIR: process.env.TMPDIR ?? '/tmp',
      RESTIC_REPOSITORY: `s3:${to}/${this.folder}`,
      RESTIC_PASSWORD: passphrase,
      RESTIC_HOST: 'sarati',
      AWS_ACCESS_KEY_ID: keyId,
      AWS_SECRET_ACCESS_KEY: key,
      AWS_DEFAULT_REGION: regionOf(new URL(to)),
    };
  }

  private assertWell(what: string, { code, stderr }: Ended): void {
    if (code === 0) return;
    this.limit?.throwIfAborted();
    const reason = cutText(withoutValues(reasonOf(stderr), this.settings), MAX_REASON);
    throw new ResticFailed(`restic could not ${what}: ${reason}`, code === WRONG_PASSPHRASE);
  }
}

const readArgs = (name: string): string[] => ['dump', '--no-lock', '--path', `/${name}`, 'latest', name];

// When the command whose output it saves fails, restic ends with no more than that command's exit code.
export function reasonOf(stderr: string): string {
  const last = lastWords(stderr);
  return (last.includes('command failed') && firstError(stderr)) || last;
}

// No storage takes a shorter key and no backup a shorter passphrase; blanking out one letter would garble the text and tell which it is.
const SHORTEST_SECRET = 8;

/** `text` with every value of the settings taken out that is long enough to be one. */
export function withoutValues(text: string, settings: BackupSettings): string {
  const { to, keyId, key, passphrase, email } = settings;
  return [passphrase, key, keyId, to, email]
    .filter((value) => value.length >= SHORTEST_SECRET)
    .reduce((said, value) => said.replaceAll(value, '[…]'), text);
}
