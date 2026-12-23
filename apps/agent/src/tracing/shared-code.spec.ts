import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { cutText as ofService } from '../../../service/src/common/whole-json';
import { cutText } from '../common/whole-json';

const SERVICE = join(__dirname, '../../../service/src/tracing');
/** What the two don't share: the file that names the program and says what else tracing follows in it, and what only one of them does. */
const OWN = ['load.ts', 'on/runs.ts'];

describe('tracing in the agent', () => {
  it('is the code of the service byte for byte, so that its tests there cover it, the filter first of all', () => {
    const shared = readdirSync(SERVICE, { recursive: true, encoding: 'utf8' }).filter(
      (file) => file.endsWith('.ts') && !file.endsWith('.spec.ts') && !OWN.includes(file),
    );
    expect(shared).toEqual(expect.arrayContaining(['settings.ts', 'on/filter.ts', 'on/sql.ts']));
    for (const file of shared) {
      const [here, there] = [__dirname, SERVICE].map((dir) => readFileSync(join(dir, file), 'latin1'));
      expect([file, here === there]).toEqual([file, true]);
    }
  });

  it('cuts a statement with the service’s own cut', () => {
    expect(cutText.toString()).toBe(ofService.toString());
    expect(cutText('ab😀', 3)).toBe('ab');
  });
});
