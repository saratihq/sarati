import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { backupHealth } from './health';
import {
  type BackupState,
  beginTrial,
  countDownload,
  countTry,
  countUnsettled,
  downloadIsFree,
  emailDue,
  loadState,
  newState,
  nextTry,
  nightJustBegan,
  outOfTries,
  raise,
  saveState,
  StateLost,
  trialDue,
} from './state';

const time = (text: string): Date => new Date(`2027-01-${text}Z`);
const report = { subject: 's', heading: 'h', paragraphs: [] };

describe('when the next try is due', () => {
  let state: BackupState;
  beforeEach(() => (state = newState()));

  it('is at once when there was never a backup, whatever the hour', () => {
    expect(nextTry(state, time('10T14:00:00'))).toEqual(time('10T14:00:00'));
  });

  it('is 03:00 UTC after a good night', () => {
    state.lastGood = { at: time('10T14:00:00').toISOString(), folder: 'f' };
    expect(nextTry(state, time('10T15:00:00'))).toEqual(time('11T03:00:00'));
    expect(nextTry(state, time('11T02:59:59'))).toEqual(time('11T03:00:00'));
    expect(nextTry(state, time('11T03:00:00'))).toEqual(time('11T03:00:00'));
  });

  it('is an hour after a try that failed, three times a night, and then the next night', () => {
    countTry(state, time('10T03:00:00'));
    expect(nextTry(state, time('10T03:10:00'))).toEqual(time('10T04:00:00'));
    countTry(state, time('10T04:00:00'));
    countTry(state, time('10T05:00:00'));
    expect(outOfTries(state)).toBe(true);
    expect(nextTry(state, time('10T07:00:00'))).toEqual(time('11T03:00:00'));
    countTry(state, time('11T03:00:00'));
    expect(state.tries).toMatchObject({ night: '2027-01-11', count: 1 });
    expect(nextTry(state, time('11T03:10:00'))).toEqual(time('11T04:00:00'));
  });

  it('is not out of tries when the third one worked', () => {
    for (const hour of ['03', '04', '05']) countTry(state, time(`10T${hour}:00:00`));
    state.lastGood = { at: time('10T05:00:00').toISOString(), folder: 'f' };
    expect(outOfTries(state)).toBe(false);
  });

  it('stays quiet when the clock was set back', () => {
    state.lastGood = { at: time('20T03:00:00').toISOString(), folder: 'f' };
    expect(nextTry(state, time('10T14:00:00')) > time('10T14:00:00')).toBe(true);
  });
});

describe('emails, trial restores and downloads', () => {
  it('emails a problem until one is taken, and again a week later', () => {
    const state = newState();
    raise(state, 'failing', report, time('10T05:00:00'));
    raise(state, 'failing', report, time('11T05:00:00'));
    const problem = state.problems.failing!;
    expect(problem.since).toBe(time('10T05:00:00').toISOString());
    expect(emailDue(problem, time('11T05:00:00'))).toBe(true);
    problem.mailedAt = time('11T05:00:00').toISOString();
    expect(emailDue(problem, time('18T04:59:59'))).toBe(false);
    expect(emailDue(problem, time('18T05:00:00'))).toBe(true);
  });

  it('tries a night out once, the first at once and then a week after the last that went well', () => {
    const state = newState();
    expect(trialDue(state, time('10T03:00:00'))).toBe(false);
    state.lastGood = { at: time('10T03:00:00').toISOString(), folder: 'one' };
    expect(trialDue(state, time('10T03:00:00'))).toBe(true);
    state.trial = { folder: 'one', wellAt: null, unsettled: 0 };
    expect(trialDue(state, time('10T04:00:00'))).toBe(false);
    state.lastGood.folder = 'two';
    expect(trialDue(state, time('11T03:00:00'))).toBe(true);
    state.trial = { folder: 'two', wellAt: time('11T03:00:00').toISOString(), unsettled: 0 };
    state.lastGood.folder = 'three';
    expect(trialDue(state, time('12T03:00:00'))).toBe(false);
    expect(trialDue(state, time('18T03:00:00'))).toBe(true);
  });

  it('tries a night again that nothing was found out about, three times in all', () => {
    const state = newState();
    state.lastGood = { at: time('10T03:00:00').toISOString(), folder: 'one' };
    beginTrial(state, 'one');
    expect(countUnsettled(state)).toBe(false);
    expect(trialDue(state, time('10T04:00:00'))).toBe(true);
    beginTrial(state, 'one');
    expect(countUnsettled(state)).toBe(false);
    beginTrial(state, 'one');
    expect(countUnsettled(state)).toBe(true);
    expect(trialDue(state, time('10T06:00:00'))).toBe(false);
    beginTrial(state, 'two');
    expect(countUnsettled(state)).toBe(false);
  });

  it('knows the first hour of a night', () => {
    expect(
      ['02:59:59', '03:00:00', '03:59:59', '04:00:00'].map((at) => nightJustBegan(time(`10T${at}`))),
    ).toEqual([false, true, true, false]);
  });

  it('counts a download for free up to three times what is stored, each month anew', () => {
    const state = newState();
    countDownload(state, 200, time('10T03:00:00'));
    expect(downloadIsFree(state, 100, 100, time('10T04:00:00'))).toBe(true);
    expect(downloadIsFree(state, 101, 100, time('10T04:00:00'))).toBe(false);
    expect(downloadIsFree(state, 300, 100, new Date('2027-02-01T00:00:00Z'))).toBe(true);
  });
});

describe('the files on the volume', () => {
  let dir = '';
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'sarati-backup-state-'));
    process.env.BACKUP_STATE_DIR = dir;
  });
  afterEach(async () => {
    delete process.env.BACKUP_STATE_DIR;
    await rm(dir, { recursive: true, force: true });
  });

  it('come back as they were written, the state for its owner alone', async () => {
    expect(await backupHealth()).toBe('off');
    const state = { ...(await loadState()), email: 'owner@example.com' };
    await saveState(state);
    expect(await loadState()).toEqual(state);
    expect((await stat(join(dir, 'state.json'))).mode & 0o777).toBe(0o600);
    expect((await stat(join(dir, 'status.json'))).mode & 0o777).toBe(0o644);
    expect(await readFile(join(dir, 'status.json'), 'utf8')).toBe('{"last_good":null,"opens":true}');
  });

  it('say so when they cannot be read or written', async () => {
    await mkdir(join(dir, 'state.json'));
    await expect(loadState()).rejects.toThrow(StateLost);
    await expect(saveState(newState())).rejects.toThrow(StateLost);
  });

  it('begin anew when the state is no longer whole', async () => {
    await writeFile(join(dir, 'state.json'), '{"install":');
    expect((await loadState()).tries).toBeNull();
  });

  it('tell the service whether the last good night is under 36 hours old and opens', async () => {
    const state = newState();
    await saveState(state);
    expect(await backupHealth()).toBe('failing');
    state.lastGood = { at: time('10T03:00:00').toISOString(), folder: 'f' };
    await saveState(state);
    expect(await backupHealth(time('11T14:59:59').getTime())).toBe('ok');
    expect(await backupHealth(time('11T15:00:00').getTime())).toBe('failing');
    raise(state, 'trial', report, time('10T03:10:00'));
    await saveState(state);
    expect(await backupHealth(time('10T04:00:00').getTime())).toBe('failing');
    await writeFile(join(dir, 'status.json'), 'null');
    expect(await backupHealth()).toBe('failing');
  });
});
