import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { BackupStorage, regionOf } from './backup-storage';

const NOW = new Date('2027-01-20T03:00:00Z');
const YOUNG = '2027-01-14T03:00:00Z';
const OLD = '2027-01-14T01:59:00Z';

describe('BackupStorage', () => {
  let server: Server;
  let asked: string[];
  let signedAt: string[];
  let serverDate: Date | null;
  let answers: Record<string, { status: number; body?: string; unfinished?: boolean }>;
  let storage: BackupStorage;

  beforeEach(async () => {
    asked = [];
    signedAt = [];
    serverDate = null;
    answers = {};
    server = createServer((req, res) => {
      const { pathname, searchParams } = new URL(req.url!, 'http://storage');
      const query = searchParams.get('versionId') ?? searchParams.get('key-marker') ?? 'first';
      asked.push(`${req.method} ${pathname} ${query}`);
      signedAt.push(String(req.headers['x-amz-date']).slice(0, 8));
      if (serverDate) res.setHeader('date', serverDate.toUTCString());
      const { status, body, unfinished } = answers[`${req.method} ${query}`] ?? { status: 204 };
      res.writeHead(status, { 'content-type': 'application/xml' });
      if (unfinished) res.write(body);
      else res.end(body);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    storage = storageWith();
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const storageWith = (limit?: AbortSignal, quietMs?: number): BackupStorage => {
    const { port } = server.address() as AddressInfo;
    return new BackupStorage(`http://127.0.0.1:${port}/copies`, 'id', 'secret-key', limit, quietMs);
  };
  const page = (inside: string): { status: number; body: string } => ({
    status: 200,
    body: `<?xml version="1.0"?><ListVersionsResult>${inside}</ListVersionsResult>`,
  });
  const entry = (tag: string, key: string, id: string, latest: boolean): string =>
    `<${tag}><Key>${key}</Key><VersionId>${id}</VersionId><IsLatest>${latest}</IsLatest><LastModified>${YOUNG}</LastModified>${tag === 'Version' ? '<Size>5</Size>' : ''}</${tag}>`;
  const error = (status: number, code: string): { status: number; body: string } => ({
    status,
    body: `<?xml version="1.0"?><Error><Code>${code}</Code><Message>secret-key and more</Message></Error>`,
  });
  const stored = (versionId: string, storedAt = YOUNG) => ({
    key: `f/${versionId}`,
    versionId,
    size: 1,
    storedAt: new Date(storedAt),
    latest: true,
    deleteMarker: false,
  });

  it('lists every version on every page, hidden ones and delete markers too', async () => {
    answers['GET first'] = page(
      `<IsTruncated>true</IsTruncated><NextKeyMarker>b</NextKeyMarker><NextVersionIdMarker>2</NextVersionIdMarker>${entry('Version', 'a', '1', false)}${entry('DeleteMarker', 'a', '2', true)}`,
    );
    answers['GET b'] = page(`<IsTruncated>false</IsTruncated>${entry('Version', 'b', '3', true)}`);
    expect(await storage.versions()).toEqual([
      { key: 'a', versionId: '1', size: 5, storedAt: new Date(YOUNG), latest: false, deleteMarker: false },
      { key: 'a', versionId: '2', size: 0, storedAt: new Date(YOUNG), latest: true, deleteMarker: true },
      { key: 'b', versionId: '3', size: 5, storedAt: new Date(YOUNG), latest: true, deleteMarker: false },
    ]);
  });

  it('refuses a list that breaks off or names no file, rather than take it for the whole', async () => {
    answers['GET first'] = page('<IsTruncated>true</IsTruncated>');
    await expect(storage.versions()).rejects.toThrow('breaks off');
    answers['GET first'] = page('<Version><VersionId>1</VersionId></Version>');
    await expect(storage.versions()).rejects.toThrow('no name');
  });

  it('counts only "access denied" within the lock’s six days as locked', async () => {
    answers = {
      'DELETE young': error(403, 'AccessDenied'),
      'DELETE old': error(403, 'AccessDenied'),
      'DELETE odd': error(400, 'InvalidRequest'),
      'DELETE skewed': error(403, 'RequestTimeTooSkewed'),
      'DELETE gone': error(404, 'NoSuchVersion'),
    };
    const [ok, young, old, odd, skewed, gone] = [
      stored('ok'),
      stored('young'),
      stored('old', OLD),
      stored('odd'),
      stored('skewed'),
      stored('gone'),
    ];
    expect(await storage.remove([ok, young, old, odd, skewed, gone], NOW)).toEqual({
      deleted: [ok, gone],
      locked: [young],
      refused: [old, odd, skewed],
      answers: ['403 AccessDenied', '400 InvalidRequest', '403 RequestTimeTooSkewed'],
    });
    expect(asked[0]).toBe('DELETE /copies/f/ok ok');
  });

  it('says what the storage answered, without the words that may repeat a value', async () => {
    answers['GET first'] = error(403, 'InvalidAccessKeyId');
    await expect(storage.versions()).rejects.toThrow(/^the storage answered 403 InvalidAccessKeyId$/);
    answers['GET first'] = error(404, 'NoSuchBucket');
    await expect(storage.versions()).rejects.toThrow(/^the storage has no such bucket$/);
  });

  it('signs with this machine’s clock, as restic does, whatever time an answer names', async () => {
    serverDate = new Date(Date.now() - 24 * 60 * 60_000);
    answers['GET first'] = page('<IsTruncated>false</IsTruncated>');
    const today = new Date().toISOString().slice(0, 10).replaceAll('-', '');
    await storage.versions();
    await storage.versions();
    expect(signedAt).toEqual([today, today]);
  });

  it('gives up on a storage that goes quiet in the middle of its answer', async () => {
    answers['GET first'] = { ...page('<IsTruncated>false</IsTruncated>'), unfinished: true };
    await expect(storageWith(undefined, 100).versions()).rejects.toThrow('could not be reached');
  });

  it('ends with its limit, and names that as the reason', async () => {
    const half = { ...page(''), unfinished: true };
    answers = { 'GET first': half, 'DELETE young': half };
    for (const ask of [
      (s: BackupStorage) => s.versions(),
      (s: BackupStorage) => s.remove([stored('young')], NOW),
    ]) {
      const limit = new AbortController();
      const asking = ask(storageWith(limit.signal));
      setTimeout(() => limit.abort(new Error('time is over')), 100);
      await expect(asking).rejects.toThrow('time is over');
    }
  });

  it('takes the region from the address, where it has one', () => {
    expect(regionOf(new URL('https://s3.us-east-005.backblazeb2.com/b'))).toBe('us-east-005');
    expect(regionOf(new URL('https://s3.eu-central-1.amazonaws.com/b'))).toBe('eu-central-1');
    expect(regionOf(new URL('https://abc.r2.cloudflarestorage.com/b'))).toBe('us-east-1');
  });
});
