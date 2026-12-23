import { statSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';

const folder = (path: string): string | null => {
  const at = statSync(path, { throwIfNoEntry: false });
  return at ? `${at.dev}:${at.ino}` : null;
};

// The system's record of the account, which HOME doesn't change: tests write and delete under the home they get.
if (folder(homedir()) === folder(userInfo().homedir))
  throw new Error(
    'Run pnpm test: it gives the tests a home folder of their own, and this one is your real one.',
  );

// Runs before the modules under test are imported, which is the only point
// where this lands: LoggerModule reads LOG_LEVEL when app.module.ts is
// evaluated, so a spec setting it in beforeEach is already too late.
process.env.LOG_LEVEL = 'silent';
