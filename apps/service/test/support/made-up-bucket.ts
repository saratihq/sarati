import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

interface StoredFile {
  key: string;
  size: number;
  storedAt: Date;
}

/** A bucket behind the two S3 calls the nightly backup makes by itself, listing and deleting, whose files need not be there to have a size. */
export class MadeUpBucket {
  files: StoredFile[] = [];
  /** Hangs up on every request. */
  down = false;
  /** The files a lock still keeps. */
  locked: (file: StoredFile) => boolean = () => false;
  private readonly server: Server;

  constructor() {
    this.server = createServer((req, res) => {
      if (this.down) return void req.socket.destroy();
      res.setHeader('content-type', 'application/xml');
      if (req.method === 'GET') return void res.end(this.list());
      const key = decodeURIComponent(new URL(req.url!, 'http://bucket').pathname).replace('/copies/', '');
      const file = this.files.find((one) => one.key === key);
      if (file && this.locked(file)) {
        return void res.writeHead(403).end('<Error><Code>AccessDenied</Code></Error>');
      }
      this.files = this.files.filter((one) => one !== file);
      res.writeHead(204).end();
    });
  }

  /** Start it; answers its address, bucket included. */
  async listen(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/copies`;
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  private list(): string {
    const versions = this.files.map(
      ({ key, size, storedAt }) =>
        `<Version><Key>${key}</Key><VersionId>1</VersionId><IsLatest>true</IsLatest><LastModified>${storedAt.toISOString()}</LastModified><Size>${size}</Size></Version>`,
    );
    return `<ListVersionsResult><IsTruncated>false</IsTruncated>${versions.join('')}</ListVersionsResult>`;
  }
}
