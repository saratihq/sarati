import { MODULE_METADATA } from '@nestjs/common/constants';
import type { FetchLike } from '@sarati/actions-sdk';

import { ProvidersModule } from '../../src/providers/providers.module';
import { SDK_WEBHOOK_FETCH } from '../../src/providers/sdk-webhook.provider';

// Preloaded into a service under test: its app webhooks are registered at MADE_UP_GITHUB, whatever address they name.
const send: FetchLike = (url, init) => {
  const { pathname } = new URL(String(url));
  return fetch(`${process.env.MADE_UP_GITHUB}${pathname}`, init);
};
const providers = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, ProvidersModule) as Array<{
  provide?: unknown;
  useValue?: unknown;
}>;
providers.find(({ provide }) => provide === SDK_WEBHOOK_FETCH)!.useValue = send;
