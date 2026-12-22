import type { FetchLikeResponse } from '@sarati/actions-sdk';

import { cappedText } from './capped-text';

/** An answer whose body arrives in `chunks`, and never ends when it runs out of them unless `ends`. */
function answering(chunks: Uint8Array[], ends = true) {
  const cancel = jest.fn(() => Promise.reject(new Error('already closed')));
  const read = jest.fn(() => {
    const value = chunks.shift();
    if (value) return Promise.resolve({ done: false, value });
    return ends ? Promise.resolve({ done: true }) : new Promise<{ done: boolean }>(() => undefined);
  });
  const res = {
    status: 200,
    headers: { forEach: () => undefined },
    text: () => Promise.reject(new Error('read whole')),
    arrayBuffer: () => Promise.reject(new Error('read whole')),
    body: { getReader: () => ({ read, cancel }) },
  } as unknown as FetchLikeResponse;
  return { res, read, cancel };
}
const refusal = () => new Error('too large');
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

describe('cappedText', () => {
  it('reads an answer of exactly the most it may hold, a character split over two chunks included', async () => {
    const whole = bytes('añb');
    const { res } = answering([whole.slice(0, 2), whole.slice(2)]);
    await expect(cappedText(res, 4, refusal)).resolves.toBe('añb');
  });

  it('one byte more is refused, and the rest of the answer is let go of unread', async () => {
    const { res, read, cancel } = answering([bytes('abcd'), bytes('e'), bytes('f')], false);
    await expect(cappedText(res, 4, refusal)).rejects.toThrow('too large');
    expect(read).toHaveBeenCalledTimes(2);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('a fetch that hands its answer over whole is held to the same size', async () => {
    const whole = {
      status: 200,
      text: () => Promise.resolve('añb'),
      body: null,
    } as unknown as FetchLikeResponse;
    await expect(cappedText(whole, 4, refusal)).resolves.toBe('añb');
    await expect(cappedText(whole, 3, refusal)).rejects.toThrow('too large');
  });
});
