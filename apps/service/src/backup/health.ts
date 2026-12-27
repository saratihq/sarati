import { readFile } from 'node:fs/promises';

import { statusFile } from './state';

const LATE_AFTER_MS = 36 * 60 * 60_000;

/** Whether the last good backup is recent enough (`ok`), isn't (`late`), or no backup was ever set up here (`off`). */
export async function backupHealth(now = Date.now()): Promise<'ok' | 'late' | 'off'> {
  let status: string;
  try {
    status = await readFile(statusFile(), 'utf8');
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'off' : 'late';
  }
  try {
    const { last_good: lastGood } = JSON.parse(status) as { last_good?: string };
    return now - Date.parse(lastGood ?? '') < LATE_AFTER_MS ? 'ok' : 'late';
  } catch {
    return 'late';
  }
}
