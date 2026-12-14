import { rmSync } from 'node:fs';

import { EGRESS_SPOOL_ENV, readSpool, spooledReport } from './no-egress';

/** Fails the run on egress no suite could report — a timer or poll that outlived the suite that started it — and on a worker still running as the run ended, in any of its processes. */
export default function reportStrayEgress(): void {
  const spool = process.env[EGRESS_SPOOL_ENV];
  if (!spool) throw new Error(`${EGRESS_SPOOL_ENV} is unset: the e2e global setup makes the run's spool`);
  try {
    const report = spooledReport(readSpool(spool));
    if (report !== null) throw new Error(report);
  } finally {
    rmSync(spool, { recursive: true, force: true });
  }
}
