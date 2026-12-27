import {
  DeleteObjectCommand,
  ListObjectVersionsCommand,
  type ListObjectVersionsCommandOutput,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';

/** How long the lock that backups are made for keeps a file; the storage allows no delete before. */
export const LOCK_DAYS = 6;

const DAY_MS = 24 * 60 * 60_000;
/** Between this machine's clock and the storage's. */
const CLOCK_SLACK_MS = 60 * 60_000;
const CONNECT_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 60_000;

/** One stored version of a file, hidden ones and delete markers included. */
export interface StoredVersion {
  key: string;
  versionId: string | undefined;
  size: number;
  storedAt: Date;
  /** Whether this is what a plain read of the key meets. */
  latest: boolean;
  deleteMarker: boolean;
}

/** What became of a delete: gone, kept by a lock that may still run, or refused for another reason. */
export interface Removal {
  deleted: StoredVersion[];
  locked: StoredVersion[];
  refused: StoredVersion[];
}

/** The region in an S3 address; every storage without one there accepts us-east-1. */
export const regionOf = (endpoint: URL): string =>
  /^s3[.-]([a-z]+-[a-z0-9-]+)\./.exec(endpoint.hostname)?.[1] ?? 'us-east-1';

const statusOf = (err: unknown): number =>
  err instanceof S3ServiceException ? (err.$metadata.httpStatusCode ?? 0) : 0;

// The library's own message can repeat what was sent, so an error here names the storage's status and code alone.
function plainError(err: unknown): Error {
  const status = statusOf(err);
  const { name, code } = (err ?? {}) as { name?: string; code?: string };
  if (name === 'NoSuchBucket') return new Error('the storage has no such bucket');
  if (status > 0) return new Error(`the storage answered ${status} ${name}`);
  return new Error(`the storage could not be reached (${code ?? name ?? 'no reason given'})`);
}

/** The bucket backups go to: lists every version in it and deletes by version id, where a plain delete only hides. */
export class BackupStorage {
  private readonly s3: S3Client;
  private readonly bucket: string;

  /** @param to the storage's S3 endpoint and the bucket, `https://<endpoint>/<bucket>` */
  constructor(to: string, keyId: string, key: string) {
    const { origin, pathname } = new URL(to);
    this.bucket = pathname.slice(1);
    this.s3 = new S3Client({
      endpoint: origin,
      region: regionOf(new URL(to)),
      forcePathStyle: true,
      credentials: { accessKeyId: keyId, secretAccessKey: key },
      // Storages other than Amazon's refuse checksums they were not told about.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      requestHandler: {
        connectionTimeout: CONNECT_TIMEOUT_MS,
        requestTimeout: REQUEST_TIMEOUT_MS,
        throwOnRequestTimeout: true,
      },
    });
  }

  async versions(prefix = ''): Promise<StoredVersion[]> {
    const found: StoredVersion[] = [];
    let page: ListObjectVersionsCommandOutput | undefined;
    do {
      page = await this.listAfter(prefix, page);
      for (const version of page.Versions ?? []) found.push(asVersion(version, false));
      for (const marker of page.DeleteMarkers ?? []) found.push(asVersion(marker, true));
      if (page.IsTruncated && !page.NextKeyMarker) throw new Error('the list of files breaks off');
    } while (page.IsTruncated);
    return found;
  }

  private async listAfter(
    prefix: string,
    page: ListObjectVersionsCommandOutput | undefined,
  ): Promise<ListObjectVersionsCommandOutput> {
    try {
      return await this.s3.send(
        new ListObjectVersionsCommand({
          Bucket: this.bucket,
          Prefix: prefix,
          KeyMarker: page?.NextKeyMarker,
          VersionIdMarker: page?.NextVersionIdMarker,
        }),
      );
    } catch (err) {
      throw plainError(err);
    }
  }

  /** Delete these versions for good, one after the other. Only the lock's own answer counts as locked, and only while a lock of LOCK_DAYS can still run on the version. */
  async remove(versions: StoredVersion[], now = new Date()): Promise<Removal> {
    const lockedSince = now.getTime() - LOCK_DAYS * DAY_MS - CLOCK_SLACK_MS;
    const removal: Removal = { deleted: [], locked: [], refused: [] };
    for (const version of versions) {
      const answer = await this.removeOne(version);
      if (answer === 'denied' && version.storedAt.getTime() > lockedSince) removal.locked.push(version);
      else removal[answer === 'deleted' ? 'deleted' : 'refused'].push(version);
    }
    return removal;
  }

  private async removeOne({ key, versionId }: StoredVersion): Promise<'deleted' | 'denied' | 'refused'> {
    try {
      await this.s3.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key, VersionId: versionId }));
      return 'deleted';
    } catch (err) {
      const status = statusOf(err);
      if (status === 404) return 'deleted';
      if (status === 403) return 'denied';
      if (status >= 400 && status < 500) return 'refused';
      throw plainError(err);
    }
  }
}

function asVersion(
  entry: { Key?: string; VersionId?: string; Size?: number; LastModified?: Date; IsLatest?: boolean },
  deleteMarker: boolean,
): StoredVersion {
  if (!entry.Key || !entry.LastModified) throw new Error('a file in the list has no name or no time');
  return {
    key: entry.Key,
    versionId: entry.VersionId,
    size: entry.Size ?? 0,
    storedAt: entry.LastModified,
    latest: entry.IsLatest !== false,
    deleteMarker,
  };
}
