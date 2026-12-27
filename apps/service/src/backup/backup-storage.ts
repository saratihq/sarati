import { S3mini } from 's3mini';

/** How long the lock that backups are made for keeps a file; the storage allows no delete before. */
export const LOCK_DAYS = 6;

const DAY_MS = 24 * 60 * 60_000;
/** Between this machine's clock and the storage's. */
const CLOCK_SLACK_MS = 60 * 60_000;
const REQUEST_TIMEOUT_MS = 60_000;

/** One stored version of a file, hidden ones and delete markers included. */
export interface StoredVersion {
  key: string;
  versionId: string | undefined;
  size: number;
  storedAt: Date;
  deleteMarker: boolean;
}

/** What became of a delete: gone, kept by a lock that may still run, or refused by the storage. */
export interface Removal {
  deleted: StoredVersion[];
  locked: StoredVersion[];
  refused: StoredVersion[];
}

// An S3 address names its region, and every storage without one there accepts us-east-1.
const regionOf = (endpoint: URL): string =>
  /^s3[.-]([a-z]+-[a-z0-9-]+)\./.exec(endpoint.hostname)?.[1] ?? 'us-east-1';

/** The bucket backups go to: lists every version in it and deletes by version id, where a plain delete only hides. */
export class BackupStorage {
  private readonly s3: S3mini;

  /** @param to the storage's S3 endpoint and the bucket, `https://<endpoint>/<bucket>` */
  constructor(to: string, keyId: string, key: string) {
    this.s3 = new S3mini({
      endpoint: to,
      accessKeyId: keyId,
      secretAccessKey: key,
      region: regionOf(new URL(to)),
      requestAbortTimeout: REQUEST_TIMEOUT_MS,
    });
  }

  async versions(prefix = ''): Promise<StoredVersion[]> {
    const listed = await this.s3.listObjects('/', prefix, undefined, { versions: true });
    if (!listed) throw new Error('the storage has no such bucket');
    return listed.map((entry) => ({
      key: entry.Key,
      versionId: entry.VersionId,
      size: entry.Size,
      storedAt: entry.LastModified,
      deleteMarker: entry.IsDeleteMarker === true,
    }));
  }

  /** Delete these versions for good. A version the storage keeps counts as locked while a lock of LOCK_DAYS can still run on it. */
  async remove(versions: StoredVersion[], now = new Date()): Promise<Removal> {
    const answers = await this.s3.deleteObjects(
      versions.map(({ key, versionId }) => ({ key, ...(versionId ? { versionId } : {}) })),
    );
    const lockedSince = now.getTime() - LOCK_DAYS * DAY_MS - CLOCK_SLACK_MS;
    const kept = versions.filter((_, i) => !answers[i]);
    return {
      deleted: versions.filter((_, i) => answers[i]),
      locked: kept.filter((v) => v.storedAt.getTime() > lockedSince),
      refused: kept.filter((v) => v.storedAt.getTime() <= lockedSince),
    };
  }
}
