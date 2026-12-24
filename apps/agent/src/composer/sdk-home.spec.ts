import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AgentProcess, ServiceStub } from '../testing/composer-harness';
import { exitedPid, markHome, plantTranscript } from '../testing/transcripts';
import {
  AGENT_INSTALL,
  INSTALL_MARKER,
  isolatedSdk,
  sdkHomeIn,
  sdkHomesIn,
  threadStoreOf,
  transcriptsIn,
} from './sdk-home';

const homeIn = (userHome: string, url: string | null): string => sdkHomeIn(userHome, threadStoreOf(url));
const transcriptsAt = (dir: string): string[] =>
  existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.jsonl')) : [];

describe("the composer's SDK home", () => {
  it('is a directory of its own for each install and each database pg would reach, named without the password', () => {
    for (const fallback of ['PGHOST', 'PGPORT', 'PGDATABASE', 'PGUSER', 'PGOPTIONS'])
      delete process.env[fallback];
    const forms: Array<[string, string, boolean]> = [
      ['postgres://app:secret@db:5432/sarati', 'postgres://app:rotated@db/sarati', true],
      ['postgres://u:secret@/sarati?host=/tmp', 'postgresql://u:rotated@/sarati?host=/tmp', true],
      [
        'postgres://postgres.proj-a:p@pooler:5432/postgres',
        'postgres://postgres.proj-b:p@pooler:5432/postgres',
        false,
      ],
      [
        'postgres://u:p@db/sarati?options=endpoint%3Dep-a',
        'postgres://u:p@db/sarati?options=endpoint%3Dep-b',
        false,
      ],
      ['postgres://u:p@db-a:5432/sarati', 'postgres://u:p@db-b:5432/sarati', false],
      ['postgres://app:secret@db:5432/sarati', 'postgres://app:secret@db:5432/verify', false],
      ['postgres://u:p@db/sarati?port=5433', 'postgres://u:p@db/sarati?port=5434', false],
      ['socket:/var/run/pg?db=a', 'socket:/var/run/pg?db=b', false],
    ];
    for (const [one, other, same] of forms) {
      expect([one, other, homeIn('/home/someone', one) === homeIn('/home/someone', other)]).toEqual([
        one,
        other,
        same,
      ]);
      for (const url of [one, other]) expect(threadStoreOf(url)).not.toMatch(/secret|rotated/);
    }
    expect(homeIn('/home/someone', null)).not.toBe(homeIn('/home/someone', 'postgres://app:p@db/sarati'));
    expect(sdkHomeIn('/home/someone', 'memory')).not.toBe(sdkHomeIn('/home/someone', 'memory', '/srv/other'));
    expect(homeIn('/home/someone', null).startsWith(`${sdkHomesIn('/home/someone')}/`)).toBe(true);
  });

  it("hands on the address the agent's environment names for Claude, and none for an empty one", () => {
    const before = process.env.ANTHROPIC_BASE_URL;
    const handedOn = (address: string): string | undefined => {
      process.env.ANTHROPIC_BASE_URL = address;
      return isolatedSdk('/home', 'sk-test').env?.ANTHROPIC_BASE_URL;
    };
    try {
      expect(['https://gateway.example.com', ''].map(handedOn)).toEqual([
        'https://gateway.example.com',
        undefined,
      ]);
    } finally {
      if (before === undefined) delete process.env.ANTHROPIC_BASE_URL;
      else process.env.ANTHROPIC_BASE_URL = before;
    }
  });

  it("as a real agent boots: sweeps its own idle transcripts and deletes another home only when its agent no longer runs and has not marked it for 30 days, never a running agent's or one it cannot signal, a recently marked one's, an unreadable or malformed one's, an unmarked one's or the Claude Code history beside them", async () => {
    const userHome = mkdtempSync(join(tmpdir(), 'agent-home-'));
    const homes = sdkHomesIn(userHome);
    const stub = new ServiceStub();
    let agent: AgentProcess | undefined;
    try {
      const claudeCodes = join(userHome, '.claude', 'projects', '-Users-someone-project');
      plantTranscript(claudeCodes);
      const ours = join(transcriptsIn(homeIn(userHome, null)), '-app');
      plantTranscript(ours);
      const stopped = exitedPid();
      const home = (name: string, pid: number, daysAgo: number): string => {
        markHome(join(homes, name), { install: join(userHome, 'an-install'), pid, daysAgo });
        plantTranscript(join(transcriptsIn(join(homes, name)), '-app'));
        return join(homes, name);
      };
      const dropped = [home('aaaaaaaaaaaaaaaa', stopped, 30 + 20 / 1440)];
      const kept = [
        home('dddddddddddddddd', process.pid, 31),
        home('ffffffffffffffff', 1, 31),
        home('1111111111111111', stopped, 30 + 5 / 1440),
        home('eeeeeeeeeeeeeeee', stopped, 31),
        home('bbbbbbbbbbbbbbbb', stopped, 31),
        home('not-an-install', stopped, 31),
        join(homes, 'cccccccccccccccc'),
      ];
      chmodSync(join(homes, 'eeeeeeeeeeeeeeee', INSTALL_MARKER), 0o000);
      const malformed = join(homes, 'bbbbbbbbbbbbbbbb', INSTALL_MARKER);
      const markedAt = statSync(malformed).mtime;
      writeFileSync(
        malformed,
        JSON.stringify({ install: join(userHome, 'an-install'), pid: String(stopped) }),
      );
      utimesSync(malformed, markedAt, markedAt);
      plantTranscript(join(transcriptsIn(join(homes, 'cccccccccccccccc')), '-app'));
      await stub.listen();

      agent = await AgentProcess.start({ HOME: userHome, WORKFLOW_SERVICE_URL: stub.url });

      expect(transcriptsAt(ours)).toEqual([]);
      expect(dropped.filter((h) => existsSync(h))).toEqual([]);
      expect(kept.filter((h) => !existsSync(h))).toEqual([]);
      expect(transcriptsAt(claudeCodes)).toHaveLength(1);
      const marker = JSON.parse(readFileSync(join(homeIn(userHome, null), INSTALL_MARKER), 'utf8')) as {
        install: string;
      };
      expect(marker.install).toBe(AGENT_INSTALL);
    } finally {
      try {
        await agent?.stop();
      } finally {
        await stub.close();
        rmSync(userHome, { recursive: true, force: true });
      }
    }
  }, 60_000);
});
