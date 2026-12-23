import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { appName, SPELLED_OTHERWISE } from './app-name';

const CLIENT_LIST = join(__dirname, '../../../client/src/lib/connections.ts');

describe('an app by its name', () => {
  it.each([
    ['slack', 'Slack'],
    ['google-sheets', 'Google Sheets'],
    ['google_drive', 'Google Drive'],
    ['github', 'GitHub'],
    ['hackernews', 'Hacker News'],
  ])('writes %s as %s', (slug, name) => {
    expect(appName(slug)).toBe(name);
  });

  it('spells the same apps otherwise as the client, so a message and the page around it agree', () => {
    const source = readFileSync(CLIENT_LIST, 'utf8');
    const list = /const SPELLED_OTHERWISE = new Map\(\[([\s\S]*?)\]\);/.exec(source)?.[1] ?? '';
    const pairs = [...list.matchAll(/\["([^"]+)", "([^"]+)"\]/g)].map(([, slug, name]) => [slug, name]);
    expect(pairs.length).toBeGreaterThan(10);
    expect(pairs).toEqual([...SPELLED_OTHERWISE]);
  });
});
