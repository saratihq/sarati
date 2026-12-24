import { SetMetadata } from '@nestjs/common';

import type { ApiScope } from './scopes';

export const SCOPE_METADATA = 'orchestr:required-scope';

/**
 * Required on every authenticated route — unannotated routes deny API keys.
 * Several scopes mean ANY of them satisfies the route: a door that leads to different rooms, where
 * what the caller may do once inside is enforced beyond it.
 */
export const Scope = (...scopes: [ApiScope, ...ApiScope[]]): MethodDecorator & ClassDecorator =>
  SetMetadata(SCOPE_METADATA, scopes);

export const TEAM_KEY_METADATA = 'sarati:open-to-team-keys';

/** Opens a route to the keys and agents of a team workspace, which every other route refuses, whatever scopes they hold. */
export const OpenToTeamKeys = (): MethodDecorator & ClassDecorator => SetMetadata(TEAM_KEY_METADATA, true);

/** A route only a signed-in person may call: it declares no scope, so every API key is refused. */
export const SessionOnly = (): MethodDecorator & ClassDecorator => SetMetadata(SCOPE_METADATA, []);
