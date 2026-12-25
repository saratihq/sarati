import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runDir } from './run-dir';

const REPO = join(__dirname, '..', '..', '..', '..');

/** A release, by its tag and the full sha of the commit the tag names. */
export interface Release {
  tag: string;
  sha: string;
}

const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));

const git = (...args: string[]): string =>
  execFileSync('git', ['-C', REPO, ...args], { encoding: 'utf8', env: gitEnv }).trim();

function newestRelease(fits: (tag: string) => boolean): Release {
  const onHead = new Set(git('tag', '--points-at', 'HEAD').split('\n'));
  const tag = git('tag', '--merged', 'HEAD', '--list', 'v*', '--sort=-v:refname')
    .split('\n')
    .find((name) => name !== '' && !onHead.has(name) && fits(name));
  if (!tag)
    throw new Error('No v* release tag before this build in this clone: fetch the tags (git fetch --tags)');
  return releaseTagged(tag);
}

/** The release going back from this build lands on: the newest `v*` tag in this clone's history, one on this build itself left out. */
export function lastRelease(): Release {
  return newestRelease(() => true);
}

/** The newest release before this build without `path` (from the repo root): the last one before the change that added it. */
export function lastReleaseWithout(path: string): Release {
  return newestRelease((tag) => git('ls-tree', '--name-only', tag, '--', path) === '');
}

/** The release `tag` names. */
export function releaseTagged(tag: string): Release {
  return { tag, sha: git('rev-parse', `${tag}^{commit}`) };
}

/** An earlier build of the service, unpacked beside this one. */
export interface EarlierBuild {
  /** Its `apps/service`. */
  service: string;
  remove(): void;
}

/** The file `path` (from the repo root) as `release` has it. */
export function fileIn(release: Release, path: string): string {
  return git('show', `${release.sha}:${path}`);
}

// The store this checkout was installed from, so an earlier build installs from it whatever HOME the run is given.
function installedStore(): string {
  const modules = readFileSync(join(REPO, 'node_modules', '.modules.yaml'), 'utf8');
  const store = /^storeDir: ['"]?(.+?)['"]?$/m.exec(modules)?.[1];
  if (!store)
    throw new Error(`no storeDir in ${join(REPO, 'node_modules', '.modules.yaml')}: run pnpm install`);
  return store;
}

function unpackInto(dir: string, sha: string): void {
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`"${sha}" is not a full commit sha`);
  const tar = join(dir, 'build.tar');
  git('archive', '--format=tar', '-o', tar, sha);
  execFileSync('tar', ['-x', '-f', tar, '-C', dir]);
  execFileSync(
    'pnpm',
    [
      'install',
      '--frozen-lockfile',
      '--prefer-offline',
      '--store-dir',
      installedStore(),
      '--filter',
      '@sarati/service...',
    ],
    { cwd: dir, stdio: 'ignore' },
  );
}

/** Unpack the build at `sha` from this clone's history and install its service, from the local store when it can be. */
export function unpackBuild(sha: string): EarlierBuild {
  const dir = mkdtempSync(join(tmpdir(), 'sarati-earlier-'));
  try {
    unpackInto(dir, sha);
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
  return {
    service: join(dir, 'apps', 'service'),
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** The `apps/service` of the build at `sha`, unpacked once for this e2e run into its directory: the first suite to ask unpacks it, the rest wait for it. */
export async function runBuild(sha: string): Promise<string> {
  const builds = join(runDir(), 'builds');
  mkdirSync(builds, { recursive: true });
  const dir = join(builds, sha);
  const [ready, failed] = [`${dir}.ready`, `${dir}.failed`];
  if (claimed(`${dir}.lock`)) {
    try {
      mkdirSync(dir);
      unpackInto(dir, sha);
    } catch (err) {
      writeFileSync(`${failed}.part`, String(err));
      renameSync(`${failed}.part`, failed);
      throw err;
    }
    writeFileSync(ready, '');
  }
  while (!existsSync(ready)) {
    if (existsSync(failed)) throw new Error(`unpacking ${sha} failed: ${readFileSync(failed, 'utf8')}`);
    await new Promise((r) => setTimeout(r, 250));
  }
  return join(dir, 'apps', 'service');
}

// Only one process of the run makes the lock directory.
function claimed(lock: string): boolean {
  try {
    mkdirSync(lock);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
}
