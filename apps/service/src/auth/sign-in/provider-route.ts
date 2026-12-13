import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';

import { DomainError } from '../../common/domain-error';
import { SIGN_IN_PROVIDER_IDS, type SignInProviderId } from '../../config/sign-in-providers';

/** Every provider's routes, each under its own static prefix, so no path parameter reaches the request log. */
export const PROVIDER_ROUTES = SIGN_IN_PROVIDER_IDS.map((id) => `api/auth/${id}`);

/** The provider a sign-in route was reached through, read from the path it matched. */
export const RouteProvider = createParamDecorator((_: unknown, ctx: ExecutionContext): SignInProviderId => {
  const segment = /^\/api\/auth\/([^/]+)\//.exec(ctx.switchToHttp().getRequest<Request>().path)?.[1];
  const provider = SIGN_IN_PROVIDER_IDS.find((id) => id === segment);
  if (!provider) throw new DomainError('Not found', 404);
  return provider;
});
