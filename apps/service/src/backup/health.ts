import { readFile } from 'node:fs/promises';

import { statusFile } from './state';

const LATE_AFTER_MS = 36 * 60 * 60_000;

/** Whether the last good backup is recent and opens as far as known (`ok`), or not (`failing`), or no backup was ever set up here (`off`). */
export async function backupHealth(now = Date.now()): Promise<'ok' | 'failing' | 'off'> {
  let status: string;
  try {
    status = await readFile(statusFile(), 'utf8');
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'off' : 'failing';
  }
  try {
    const { last_good: lastGood, opens } = JSON.parse(status) as { last_good?: string; opens?: boolean };
    return opens && now - Date.parse(lastGood ?? '') < LATE_AFTER_MS ? 'ok' : 'failing';
  } catch {
    return 'failing';
  }
}
