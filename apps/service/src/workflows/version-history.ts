import type { EntityManager } from 'typeorm';

import { rawQuery } from '../database/raw-query';

/** SQL of the recursive term `name`: the version `headId` and its history, through parents AND merge parents. */
export const historyOf = (name: string, headId: string): string =>
  `${name}(id) AS (
     SELECT ${headId}::uuid
     UNION
     SELECT parent.id
       FROM ${name} h
       JOIN workflow_versions v ON v.id = h.id
       CROSS JOIN LATERAL (VALUES (v.parent_id), (v.merge_parent_id)) AS parent(id)
      WHERE parent.id IS NOT NULL
   )`;

/** Who made a version: the person answerable for it, null where nobody recorded them, and whether their key or agent did. */
export interface VersionMaker {
  personId: string | null;
  byCredential: boolean;
}

/** Who made the versions that `headId` has in its history and `targetHeadId` doesn't, each kind of maker once. */
export async function makersBrought(
  em: EntityManager,
  headId: string | null,
  targetHeadId: string | null,
): Promise<VersionMaker[]> {
  const rows = await rawQuery<{ author_id: string | null; by_credential: boolean }>(
    em,
    `WITH RECURSIVE ${historyOf('brought', '$1')}, ${historyOf('there', '$2')}
     SELECT DISTINCT v.author_id, COALESCE(v.made_by_kind <> 'person', false) AS by_credential
       FROM workflow_versions v
      WHERE v.id IN (SELECT id FROM brought EXCEPT SELECT id FROM there)`,
    [headId, targetHeadId],
  );
  return rows.map((row) => ({ personId: row.author_id, byCredential: row.by_credential }));
}

/** A version a review brings: who is answerable for it, null where nobody recorded them, and whether it takes the target's own changes. */
export interface BroughtVersion {
  id: string;
  personId: string | null;
  parentId: string | null;
  mergeParentId: string | null;
  updatesFromTarget: boolean;
}

/** The versions that `headId` has in its history and `targetHeadId` doesn't, the newest first; of two as new, always the same one. */
export async function versionsBrought(
  em: EntityManager,
  headId: string | null,
  targetHeadId: string | null,
): Promise<BroughtVersion[]> {
  const rows = await rawQuery<{
    id: string;
    author_id: string | null;
    parent_id: string | null;
    merge_parent_id: string | null;
    updates_from_target: boolean;
  }>(
    em,
    `WITH RECURSIVE ${historyOf('brought', '$1')}, ${historyOf('there', '$2')}
     SELECT v.id, v.author_id, v.parent_id, v.merge_parent_id,
            EXISTS (SELECT 1 FROM there WHERE there.id = v.merge_parent_id) AS updates_from_target
       FROM workflow_versions v
      WHERE v.id IN (SELECT id FROM brought EXCEPT SELECT id FROM there)
      ORDER BY v.created_at DESC NULLS LAST, v.id`,
    [headId, targetHeadId],
  );
  return rows.map((row) => ({
    id: row.id,
    personId: row.author_id,
    parentId: row.parent_id,
    mergeParentId: row.merge_parent_id,
    updatesFromTarget: row.updates_from_target,
  }));
}

/** Whether a key or agent of `personId` is among `makers`. */
export const madeByTheirAgent = (personId: string, makers: readonly VersionMaker[]): boolean =>
  makers.some((maker) => maker.byCredential && maker.personId === personId);
