import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const LOOP = readFileSync(join(__dirname, '../../../../docker/all-in-one/backup.sh'), 'utf8');

/** docker/all-in-one/backup.sh with its folders moved and every program it calls a function that notes the call. */
describe("the one-container image's loop of backups", () => {
  let dir = '';
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sarati-loop-'));
    for (const folder of ['run', 'data']) mkdirSync(join(dir, folder));
    writeFileSync(join(dir, 'run/settings'), '');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** Run the loop until its first sleep that isn't a minute; `turn` is what node does in one. */
  function run(turn: string, lockedFor: number): string[] {
    const script = LOOP.replaceAll('/run/sarati-backup', join(dir, 'run')).replaceAll(
      '/data/backup',
      join(dir, 'data'),
    );
    const calls = `
minutes=0
wget() { :; }
nice() { shift 2; "$@"; }
node() { shift; if [ "$*" = --locked-out ]; then echo "told after $((minutes / 60)) h"; else ${turn}; fi; }
flock() { [ "$1" = -u ] || [ "$minutes" -ge ${lockedFor} ]; }
sleep() { if [ "$1" = 60 ]; then minutes=$((minutes + 1)); else echo "sleeps $1"; exit 0; fi; }
`;
    const { stdout, stderr } = spawnSync('/bin/sh', ['-c', calls + script], { encoding: 'utf8' });
    return [...stdout.trim().split('\n'), ...stderr.split('\n').filter(Boolean)];
  }

  it('waits for a check without a word, and says so after three hours and then every day', () => {
    expect(run('echo 1200', 170)).toEqual(['sleeps 1200']);
    expect(run('echo 1200', 52 * 60)).toEqual([
      'told after 3 h',
      'told after 27 h',
      'told after 51 h',
      'sleeps 1200',
    ]);
  });

  it('ends what a killed turn left running, by the numbers it wrote down', async () => {
    const left = spawn('sleep', ['600'], { detached: true });
    const other = spawn('sleep', ['600'], { detached: true });
    const ended = once(left, 'exit');
    try {
      expect(run(`echo ${left.pid} > "$BACKUP_PROGRAMS"; false`, 0)).toEqual(['sleeps 3600']);
      expect(await ended).toEqual([null, 'SIGKILL']);
      expect(other.exitCode ?? other.signalCode).toBeNull();
    } finally {
      other.kill('SIGKILL');
    }
  });

  // A restarted container keeps /run, and its numbers begin again from the bottom.
  it('ends nothing by a number an earlier start wrote down, whoever has that number now', () => {
    const other = spawn('sleep', ['600'], { detached: true });
    const ended = once(other, 'exit');
    try {
      writeFileSync(join(dir, 'run/programs'), `${other.pid}\n`);
      expect(run('echo 1200', 0)).toEqual(['sleeps 1200']);
      expect(spawnSync('kill', ['-0', `${other.pid}`]).status).toBe(0);
    } finally {
      other.kill('SIGTERM');
    }
    return expect(ended).resolves.toEqual([null, 'SIGTERM']);
  });

  it('waits an hour when a turn does not say how long', () => {
    expect(run('echo 60x', 0)).toEqual(['sleeps 3600']);
  });
});
