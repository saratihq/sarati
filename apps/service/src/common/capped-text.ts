import type { FetchLikeResponse } from '@sarati/actions-sdk';

/** The code a step fails with when an answer is too large to read: the same call would get the same answer again. */
export const ANSWER_TOO_LARGE = 'answer_too_large';

/** An answer's text, counted as it arrives and after decompression; past `maxBytes` the rest is left unread and `refusal` is thrown. */
export async function cappedText(
  res: FetchLikeResponse,
  maxBytes: number,
  refusal: () => Error,
): Promise<string> {
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text) > maxBytes) throw refusal();
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done || !value) return new TextDecoder().decode(Buffer.concat(chunks));
    size += value.byteLength;
    if (size > maxBytes) {
      reader.cancel().catch(() => undefined);
      throw refusal();
    }
    chunks.push(value);
  }
}
