import { render, type MailContent } from './letter';
import { moment } from './workflow-failed';

const GB = 1e9;
const MB = 1e6;
const GUIDE = { label: 'The guide to backups', url: 'https://docs.sarati.io/operate/backups/' };

/** What an email about the backups says, before it is rendered. */
export interface BackupReport {
  subject: string;
  heading: string;
  paragraphs: string[];
}

/** A size as these emails write it. */
export const sizeOf = (bytes: number): string =>
  bytes < GB ? `${Math.max(1, Math.round(bytes / MB))} MB` : `${(bytes / GB).toFixed(1)} GB`;

const newest = (lastGood: Date | null): string =>
  lastGood
    ? `The newest copy is from ${moment(lastGood)}. Anything newer is lost if the server is.`
    : 'There is no copy yet.';

export const failingReport = (lastGood: Date | null, reason: string | null): BackupReport => ({
  subject: 'Your Sarati backups are failing',
  heading: 'The nightly backup failed',
  paragraphs: [
    `Three tries in one night didn't work. The last one said: ${reason ?? 'nothing, it was cut off.'}`,
    newest(lastGood),
    'Sarati tries again every night after 03:00 UTC.',
  ],
});

export const settingsReport = (lastGood: Date | null, wrong: string[]): BackupReport => ({
  subject: 'Your Sarati backups have stopped',
  heading: 'A backup setting is missing or wrong',
  paragraphs: [...wrong, `No backup is made until that is fixed. ${newest(lastGood)}`],
});

export const stateReport = (reason: string): BackupReport => ({
  subject: 'Your Sarati backups have stopped',
  heading: "The backup can't use its disk",
  paragraphs: [
    `Sarati couldn't read or write the backup's own files: ${reason}`,
    'No backup is made until that works again. Most often the disk is full.',
    'This email comes every night until then.',
  ],
});

export const lockedOutReport = (lastGood: Date | null): BackupReport => ({
  subject: 'Your Sarati backups have stopped',
  heading: 'A check or a backup never ended',
  paragraphs: [
    'A check of a backup, or an earlier backup, has been running for more than three hours, and no new one can begin before it ends.',
    `Restart Sarati, which ends it. ${newest(lastGood)}`,
    'This email comes every day until then.',
  ],
});

export const smallReport = (night: { at: Date; bytes: number }, until: Date | null): BackupReport => ({
  subject: "Last night's Sarati backup is unusually small",
  heading: 'The newest backup is unusually small',
  paragraphs: [
    `The copy from ${moment(night.at)} takes up ${sizeOf(night.bytes)}, less than a tenth of the largest one kept. If a lot was deleted, that is fine. If not, please look whether everything is still there.`,
    until
      ? `The older, larger copies are kept until ${moment(until)}. After that, small ones count as normal and the larger ones are deleted.`
      : 'The older, larger copies are kept for now.',
  ],
});

export const otherInstallReport = (installs: string[]): BackupReport => ({
  subject: "Your Sarati backup bucket holds another install's copies",
  heading: "Somebody else's copies are in the bucket",
  paragraphs: [
    `The bucket also holds copies made by another Sarati: ${installs.join(', ')}.`,
    'This Sarati never deletes them, and they count toward the maximum. If you moved or reinstalled Sarati, they are the old ones: delete them at your storage provider once you no longer need them. If not, check who else has the storage key.',
  ],
});

export const notDeletedReport = (files: number): BackupReport => ({
  subject: "Old Sarati backups can't be deleted",
  heading: 'Old copies stay in the bucket',
  paragraphs: [
    `The storage refused to delete ${files === 1 ? 'one file' : `${files} files`} of copies that are no longer kept, although no lock of six days holds them any more.`,
    "New copies are still made. But what people deleted in Sarati stays in the old ones, and the bucket fills up. Check that the storage key may delete files, and that the bucket's default lock is six days.",
  ],
});

export const maximumReport = (total: number, max: number): BackupReport => ({
  subject: 'Your Sarati backups take up more than the maximum',
  heading: 'The bucket is over its maximum',
  paragraphs: [
    `It holds ${sizeOf(total)}, and SARATI_BACKUP_MAX_GB allows ${sizeOf(max)}. Raise it if your storage has more room, or the next nights may not be saved.`,
  ],
});

export const trialReport = (night: Date, reason: string): BackupReport => ({
  subject: 'A Sarati backup could not be opened',
  heading: "The newest backup can't be restored",
  paragraphs: [
    `Sarati tried to restore the copy from ${moment(night)} into a database of its own, and it failed: ${reason}`,
    "Don't rely on that copy. Sarati tries again with the next one.",
  ],
});

export const allClearReport = (night: Date): BackupReport => ({
  subject: 'Your Sarati backups work again',
  heading: 'Backups work again',
  paragraphs: [`The copy from ${moment(night)} is complete.`],
});

export const firstResultReport = (night: Date, bytes: number, tried: string | null): BackupReport => ({
  subject: 'Your first Sarati backup is done',
  heading: 'The first backup is done',
  paragraphs: [
    `The copy from ${moment(night)} is complete and takes up ${sizeOf(bytes)}. ${tried ?? 'It has not been tried out: there was no room on the server to restore it beside Sarati.'}`,
    'One step is left before you rely on it: run sarati-check-backup --ask where Sarati runs, and paste the passphrase from your password manager. That proves your own copy of the passphrase opens the backup. Without it nobody can.',
  ],
});

/** The email that brings `report` from the Sarati at `frontendUrl`; `repeats` when it comes again every week. */
export const backupMail = (report: BackupReport, repeats: boolean, frontendUrl: string): MailContent =>
  render(
    {
      ...report,
      note: repeats
        ? 'This email comes again every week for as long as this lasts.'
        : 'Sarati sends this to the address in SARATI_BACKUP_EMAIL.',
      noteLink: GUIDE,
    },
    frontendUrl,
  );
