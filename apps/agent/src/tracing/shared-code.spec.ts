import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const SERVICE = join(__dirname, '../../../service/src/tracing');
/** The one file each has its own of: it names the program and says what else tracing follows in it. */
const OWN = 'load.ts';

describe('tracing in the agent', () => {
  it('is the code of the service byte for byte, so that its tests there cover it, the filter first of all', () => {
    const shared = readdirSync(SERVICE, { recursive: true, encoding: 'utf8' }).filter(
      (file) => file.endsWith('.ts') && !file.endsWith('.spec.ts') && file !== OWN,
    );
    expect(shared).toEqual(expect.arrayContaining(['settings.ts', 'on/filter.ts', 'on/sql.ts']));
    for (const file of shared) {
      const [here, there] = [__dirname, SERVICE].map((dir) => readFileSync(join(dir, file), 'latin1'));
      expect([file, here === there]).toEqual([file, true]);
    }
  });
});
