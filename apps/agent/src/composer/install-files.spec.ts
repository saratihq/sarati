import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (file: string): string => readFileSync(join(__dirname, '../../../..', file), 'utf8');

/** What stands under `heading`, up to the next one. */
function under(heading: string, next: RegExp, text: string): string {
  const from = text.indexOf(`\n${heading}\n`);
  if (from < 0) throw new Error(`no ${heading} in it`);
  return text.slice(from + heading.length + 2).split(next)[0]!;
}

describe('every way to install Sarati gives the composer the database it keeps chats in', () => {
  it('as five containers: the address the service has, once the database answers', () => {
    const compose = read('docker-compose.yaml');
    const [service, agent] = ['service', 'agent'].map((name) => under(`  ${name}:`, /\n {2}\S/, compose));
    const address = /^ {6}DATABASE_URL: .*$/m;
    expect(agent).toMatch(address);
    expect(address.exec(agent!)![0]).toBe(address.exec(service!)![0]);
    expect(agent).toMatch(/^ {4}depends_on:\n {6}db:\n {8}condition: service_healthy$/m);
  });

  it('as one container: the address its boot script settled on', () => {
    const boot = read('docker/all-in-one/boot.sh');
    expect(boot.indexOf('\nexport DATABASE_URL\n')).toBeGreaterThan(0);
    expect(boot.indexOf('\nexport DATABASE_URL\n')).toBeLessThan(boot.search(/^exec .*supervisord/m));
    const agent = under('[program:agent]', /\n\[/, read('docker/all-in-one/supervisord.conf'));
    expect(agent).not.toContain('DATABASE_URL');
  });
});
