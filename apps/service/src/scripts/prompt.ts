import { StringDecoder } from 'node:string_decoder';

/**
 * Read one line. On a terminal the input is not echoed, so the password never lands in scrollback;
 * piped input (`docker compose exec -T`) is read plainly, because there is nothing to hide from.
 */
export function promptHidden(
  prompt: string,
  output: NodeJS.WritableStream = process.stdout,
): Promise<string> {
  const input = process.stdin;
  output.write(prompt);
  if (!input.isTTY) return readLine(input);

  input.setRawMode(true);
  input.resume();
  return new Promise((resolve) => {
    const typed: number[] = [];
    const onData = (chunk: Buffer): void => {
      for (const byte of chunk) {
        if (byte === 0x03) process.exit(130); // Ctrl-C
        if (byte === 0x0d || byte === 0x0a) {
          input.setRawMode(false);
          input.pause();
          input.removeListener('data', onData);
          output.write('\n');
          resolve(Buffer.from(typed).toString('utf8'));
          return;
        }
        if (byte === 0x7f || byte === 0x08) takeOffLetter(typed);
        else typed.push(byte);
      }
    };
    input.on('data', onData);
  });
}

/** Take off the last letter of UTF-8 `bytes`: the bytes that carry it on, and the one it begins with. */
function takeOffLetter(bytes: number[]): void {
  while (((bytes.pop() ?? 0) & 0xc0) === 0x80);
}

/** Piped input arrives in chunks, not lines — what one read does not consume, the next one needs. */
let pending = '';
let ended = false;
const decoder = new StringDecoder('utf8');

// Input that ends without a newline answers its last line, and then empty lines: a closed stdin never hangs a prompt.
function readLine(input: NodeJS.ReadStream): Promise<string> {
  const take = (): string | null => {
    const newline = pending.indexOf('\n');
    if (newline < 0 && !ended) return null;
    const end = newline < 0 ? pending.length : newline;
    const line = pending.slice(0, end).replace(/\r$/, '');
    pending = pending.slice(end + 1);
    return line;
  };

  const buffered = take();
  if (buffered !== null) return Promise.resolve(buffered);

  return new Promise((resolve) => {
    const settle = (): void => {
      const line = take();
      if (line === null) return;
      input.removeListener('data', onData);
      input.removeListener('end', onEnd);
      input.pause();
      resolve(line);
    };
    const onData = (chunk: Buffer): void => {
      pending += decoder.write(chunk);
      settle();
    };
    const onEnd = (): void => {
      pending += decoder.end();
      ended = true;
      settle();
    };
    input.on('data', onData);
    input.on('end', onEnd);
    input.resume();
  });
}

/** Read one line, echoed: what an operator types to confirm, which is no secret. */
export function promptLine(prompt: string): Promise<string> {
  process.stdout.write(prompt);
  return readLine(process.stdin);
}
