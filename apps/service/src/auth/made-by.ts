import type { MadeBy, Maker } from '../database/entities/made-by';
import { cleanName } from './local/account-name';
import { recordedKindOf, type Principal } from './principal';

/** Who this caller is to what it makes and starts. */
export function makerOf(principal: Principal): Maker {
  return principal.kind === 'user'
    ? { kind: 'person', id: principal.user.id, name: null }
    : { kind: recordedKindOf(principal), id: principal.id, name: cleanName(principal.name ?? '') || null };
}

/** The columns a row keeps of its maker. */
export function madeByOf(principal: Principal): MadeBy {
  const { kind, name } = makerOf(principal);
  return {
    madeByKind: kind,
    madeByName: name,
    madeByClientId: principal.kind === 'api_key' ? principal.clientId : null,
  };
}

/** What a version keeps of who made it: the person answerable for it, and what acted for them. */
export function authorshipOf(principal: Principal): MadeBy & { author: string; authorId: string } {
  return { author: principal.user.name, authorId: principal.user.id, ...madeByOf(principal) };
}

/** A row's maker as the API tells it; null where nobody recorded it. */
export function madeByView(row: MadeBy): Record<string, unknown> | null {
  if (!row.madeByKind) return null;
  return { kind: row.madeByKind, name: row.madeByName, client_id: row.madeByClientId };
}
