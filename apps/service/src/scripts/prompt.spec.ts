import { PassThrough } from 'node:stream';

type Prompt = typeof import('./prompt');

describe('a prompt', () => {
  const stdin = Object.getOwnPropertyDescriptor(process, 'stdin')!;
  let input: PassThrough;
  let output: PassThrough;
  let prompt: Prompt;

  const from = (isTTY: boolean): void => {
    input = Object.assign(new PassThrough(), { isTTY, setRawMode: () => input });
    Object.defineProperty(process, 'stdin', { value: input, configurable: true });
  };
  beforeEach(() => {
    output = new PassThrough();
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      prompt = require('./prompt') as Prompt;
    });
  });
  afterEach(() => Object.defineProperty(process, 'stdin', stdin));

  const typed = async (...chunks: Array<string | Buffer>): Promise<string> => {
    const answer = prompt.promptHidden('Password: ', output);
    for (const chunk of chunks) input.write(chunk);
    return answer;
  };

  describe('on a terminal', () => {
    beforeEach(() => from(true));

    it('takes letters of any alphabet as they were typed, and shows none', async () => {
      await expect(typed('grün-Käse €5 Žluťoučký 🧀\r')).resolves.toBe('grün-Käse €5 Žluťoučký 🧀');
      expect(String(output.read())).toBe('Password: \n');
    });

    it('takes a letter whose bytes come apart', async () => {
      const [first, ...rest] = Buffer.from('ü');
      await expect(typed('gr', Buffer.from([first!]), Buffer.from(rest), 'n\r')).resolves.toBe('grün');
    });

    it.each(['a', 'ü', '€', '🧀'])('takes off %s whole with one backspace', async (letter) => {
      await expect(typed(`Kä${letter}\x7fse\r`)).resolves.toBe('Käse');
      await expect(typed(`Kä${letter}\bse\r`)).resolves.toBe('Käse');
    });

    it('takes off nothing where there is nothing', async () => {
      await expect(typed('ü\x7f\x7f\x7fok\r')).resolves.toBe('ok');
    });
  });

  it('takes a piped letter whose bytes come apart', async () => {
    from(false);
    const [first, ...rest] = Buffer.from('ü');
    await expect(typed('gr', Buffer.from([first!]), Buffer.from(rest), 'n\n')).resolves.toBe('grün');
  });
});
