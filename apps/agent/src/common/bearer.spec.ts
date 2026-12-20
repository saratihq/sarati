import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const bytesOf = (path: string) => readFileSync(join(__dirname, path), 'latin1');

describe('bearer.ts', () => {
  it("is workflow-service's parser byte for byte, so apps/service/src/auth/bearer.spec.ts covers it", () => {
    expect(bytesOf('bearer.ts')).toBe(bytesOf('../../../service/src/auth/bearer.ts'));
  });
});
