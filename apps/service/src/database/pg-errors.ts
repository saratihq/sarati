const PG_UNIQUE_VIOLATION = '23505';
const PG_LOCK_NOT_AVAILABLE = '55P03';

function hasPgCode(err: unknown, code: string): boolean {
  const e = (err ?? {}) as { driverError?: { code?: string }; code?: string };
  return e.driverError?.code === code || e.code === code;
}

/** Whether `err` is Postgres refusing a write that would break a unique constraint. */
export function isUniqueViolation(err: unknown): boolean {
  return hasPgCode(err, PG_UNIQUE_VIOLATION);
}

/** Whether `err` is Postgres refusing a lock another transaction holds: a `NOWAIT`, or a wait past `lock_timeout`. */
export function isLockNotAvailable(err: unknown): boolean {
  return hasPgCode(err, PG_LOCK_NOT_AVAILABLE);
}
