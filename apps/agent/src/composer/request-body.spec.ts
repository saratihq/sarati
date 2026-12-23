import type { ValueProvider, ValidationPipe } from '@nestjs/common';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { APP_PIPE } from '@nestjs/core';
import { IsString } from 'class-validator';

import { ComposerModule } from './composer.module';

class Body {
  @IsString()
  message!: string;
}

describe('the pipe a composer request passes', () => {
  const providers = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, ComposerModule) as ValueProvider[];
  const pipe = providers.find((provider) => provider.provide === APP_PIPE)!.useValue as ValidationPipe;

  const keys = (from: number, count: number): Record<string, number> =>
    Object.fromEntries(Array.from({ length: count }, (_, i) => [`k${from + i}`, 0]));

  async function readIn(body: () => object): Promise<number> {
    const times: number[] = [];
    for (let round = 0; round < 3; round += 1) {
      const sent = { message: 'hi', ...body() };
      const start = performance.now();
      expect(await pipe.transform(sent, { type: 'body', metatype: Body })).toEqual({ message: 'hi' });
      times.push(performance.now() - start);
    }
    return Math.min(...times);
  }

  it('reads many keys in one object about as fast as the same keys in many objects', async () => {
    const spread = await readIn(() => ({
      parts: Array.from({ length: 70 }, (_, i) => keys(i * 1000, 1000)),
    }));
    expect(await readIn(() => keys(0, 70_000))).toBeLessThan(spread * 5);
  }, 60_000);
});
