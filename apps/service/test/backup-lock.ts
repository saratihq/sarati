import { BackupStorage } from '../src/backup/backup-storage';

// Asks the storage to delete every version in the bucket by its id, and prints what became of them; docker/check-backup-lock.sh reads the line.
async function main(): Promise<void> {
  const { BUCKET, KEY_ID, KEY } = process.env;
  const storage = new BackupStorage(BUCKET!, KEY_ID!, KEY!);
  const before = await storage.versions();
  const files = before.filter((v) => !v.deleteMarker);
  const { deleted, locked, refused, answers } = await storage.remove(files);
  if (refused.length > 0)
    process.stderr.write(
      `refused: ${refused.map((v) => v.key).join(' ')}\nthe storage answered: ${answers.join(', ')}\n`,
    );
  const left = (await storage.versions()).filter((v) => !v.deleteMarker);
  process.stdout.write(
    `files=${files.length} hidden=${before.length - files.length} deleted=${deleted.length} locked=${locked.length} refused=${refused.length} left=${left.length}\n`,
  );
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
