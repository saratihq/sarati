import type { INestApplication } from '@nestjs/common';
import { ThrottlerStorage } from '@nestjs/throttler';

/** Makes the rate limits' minute pass in `app` at each call of what it returns: whoever had spent theirs is let through again. */
export function rateMinute(app: INestApplication): () => void {
  let minute = 0;
  const requests = app.get<ThrottlerStorage>(ThrottlerStorage);
  const count = requests.increment.bind(requests);
  jest.spyOn(requests, 'increment').mockImplementation((key, ...rest) => count(`${minute}:${key}`, ...rest));
  return () => void (minute += 1);
}
