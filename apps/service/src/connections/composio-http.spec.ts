import type { FetchLike, FetchLikeResponse } from '@sarati/actions-sdk';

import { composioAnswerLimit, composioFetch } from './composio-http';

describe('composioFetch', () => {
  it('follows a redirect without waiting for the rest of its answer', async () => {
    const never = (): Promise<never> => new Promise(() => undefined);
    const cancel = jest.fn(() => Promise.reject(new Error('already closed')));
    const redirect = {
      status: 307,
      headers: { forEach: (cb: (value: string, key: string) => void) => cb('/moved', 'location') },
      text: never,
      body: { getReader: () => ({ read: never, cancel }) },
    } as unknown as FetchLikeResponse;
    const arrived = { status: 200, headers: { forEach: () => undefined } } as unknown as FetchLikeResponse;
    const answers = [redirect, arrived];
    const urls: string[] = [];
    const fetchImpl: FetchLike = (url) => {
      urls.push(String(url));
      return Promise.resolve(answers.shift()!);
    };
    const request = { method: 'GET', headers: {}, signal: new AbortController().signal };
    await expect(composioFetch('key', 'https://composio.test/a', request, fetchImpl)).resolves.toBe(arrived);
    expect(urls).toEqual(['https://composio.test/a', 'https://composio.test/moved']);
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});

describe('composioAnswerLimit', () => {
  it('is four times what a step may return and 1 MB more, and none where that has no cap', () => {
    expect(composioAnswerLimit(4 * 1024 * 1024)).toBe(17 * 1024 * 1024);
    expect(composioAnswerLimit(0)).toBe(Infinity);
  });
});
