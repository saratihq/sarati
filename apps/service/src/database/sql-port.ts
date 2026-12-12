import type { Client } from 'pg';
import type { EntityManager } from 'typeorm';

/** Raw SQL the service sends over its EntityManager and a CLI over its pg client, so both give one answer; a write it reads back is a SELECT over a CTE. */
export type Sql = <T = Record<string, unknown>>(text: string, params?: unknown[]) => Promise<T[]>;

export function sqlOver(em: EntityManager): Sql {
  return (text, params = []) => em.query(text, params);
}

export function sqlOverClient(client: Pick<Client, 'query'>): Sql {
  return async <T>(text: string, params: unknown[] = []) => (await client.query(text, params)).rows as T[];
}
