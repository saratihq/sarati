import {
  backupMail,
  failingReport,
  firstResultReport,
  lockedOutReport,
  settingsReport,
  sizeOf,
  smallReport,
} from './backup';

const NIGHT = new Date('2027-01-10T03:00:00Z');
const text = (...args: Parameters<typeof backupMail>): string => backupMail(...args).text;

describe('emails about the backups', () => {
  it('say what failed, how old the newest copy is, and that they come again', () => {
    const mail = text(
      failingReport(NIGHT, 'the storage answered 403 AccessDenied.'),
      true,
      'https://sarati.example.com',
    );
    expect(mail).toContain('The last one said: the storage answered 403 AccessDenied.');
    expect(mail).toContain('The newest copy is from Sunday 10 January, 03:00 UTC.');
    expect(mail).toContain('again every week');
    expect(mail).toContain('Sent by Sarati at sarati.example.com');
  });

  it('say so when there is no copy yet', () => {
    expect(settingsReport(null, ['SARATI_BACKUP_KEY is missing.']).paragraphs).toEqual([
      'SARATI_BACKUP_KEY is missing.',
      'No backup is made until that is fixed. There is no copy yet.',
    ]);
  });

  it('say what to do about a check that never ended', () => {
    expect(lockedOutReport(NIGHT).paragraphs[0]).toBe(
      'A check of a backup, or an earlier backup, has been running for more than three hours, and no new one can begin before it ends.',
    );
    expect(lockedOutReport(NIGHT).paragraphs[1]).toBe(
      'Restart Sarati, which ends it. The newest copy is from Sunday 10 January, 03:00 UTC. Anything newer is lost if the server is.',
    );
  });

  it('name the date from which small copies count as normal', () => {
    const report = smallReport({ at: NIGHT, bytes: 2e6 }, new Date('2027-02-08T03:00:00Z'));
    expect(report.paragraphs[1]).toContain('until Monday 8 February, 03:00 UTC');
  });

  it('ask for the owner’s own try after the first copy, tried out or not', () => {
    expect(firstResultReport(NIGHT, 61e6, 'It opened.').paragraphs[0]).toContain('61 MB. It opened.');
    const untried = firstResultReport(NIGHT, 61e6, null).paragraphs;
    expect(untried[0]).toContain('has not been tried out');
    expect(untried[1]).toContain('sarati-check-backup --ask');
  });

  it('write sizes in MB below a gigabyte', () => {
    expect([sizeOf(400), sizeOf(61.4e6), sizeOf(8.96e9)]).toEqual(['1 MB', '61 MB', '9.0 GB']);
  });
});
