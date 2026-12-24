import 'reflect-metadata';

import type { FetchLike } from '@sarati/actions-sdk';

import { AGENT_MODEL_FETCH } from '../../src/providers/agent-model-call.provider';
import { ProvidersModule } from '../../src/providers/providers.module';
import { SDK_ACTIONS_FETCH } from '../../src/providers/sdk-actions.provider';

// Preloaded into a service under test: what it sends OpenAI goes to E2E_OPENAI instead, and its clock starts at
// E2E_CLOCK and moves to the day an answer from there names in `x-clock`.
const { E2E_CLOCK, E2E_OPENAI } = process.env;
const real = Date.now;

function setClock(day: string): void {
  const ahead = Date.parse(day) - real();
  Date.now = () => real() + ahead;
}

setClock(E2E_CLOCK!);

const toFake: FetchLike = async (url, init) => {
  const answer = await fetch(String(url).replace('https://api.openai.com', E2E_OPENAI!), init);
  const day = answer.headers.get('x-clock');
  if (day) setClock(day);
  return answer;
};

const providers = Reflect.getMetadata('providers', ProvidersModule) as { provide?: unknown }[];
for (const seam of providers) {
  if (seam.provide === AGENT_MODEL_FETCH || seam.provide === SDK_ACTIONS_FETCH) {
    Object.assign(seam, { useValue: toFake });
  }
}
