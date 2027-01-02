import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource, EntityManager } from 'typeorm';

import { DomainError } from '../common/domain-error';
import { VARIABLE_LOCK_SPACE } from '../database/advisory-lock-spaces';
import { isIdShape } from '../database/ids';
import { rawQuery } from '../database/raw-query';
import { EventsService } from '../events/events.service';
import { lockOrgForWrite } from '../orgs/org-row-lock';
import {
  MAX_VARIABLES,
  VARIABLE_NAME_RULE,
  VARIABLE_NAME_SHAPE,
  valueRefusal,
  type VariableType,
  type VariableValue,
} from '../runtime/variable-rules';
import { forgetRecordedValues, VALUE_CHANGED } from './recorded-values';
import { assertNotInUse, liveCodeStepsWithVars, type LiveCodeStep } from './variable-in-use';
import type { WorkspaceCaller } from './workspace-caller';

/** One variable and its values. */
export interface VariableView {
  name: string;
  type: VariableType;
  /** The value under Default, or null when it is not set. */
  default_value: VariableValue | null;
  /** The value in each environment, by its id; an environment where it is not set is left out. */
  values: Record<string, VariableValue>;
}

/** The values to change: null takes one away, and one left out stays as it is. */
export interface ValueChanges {
  default_value?: unknown;
  values?: Record<string, unknown>;
}

/** Where a value belongs: an environment, or Default, which has no id. */
interface Place {
  id: string | null;
  name: string;
}

interface Change {
  place: Place;
  to: VariableValue | null;
}

/** What a request asks for in one place, not checked yet. */
interface Asked {
  place: Place;
  value: unknown;
}

const DEFAULT_PLACE: Place = { id: null, name: 'Default' };

/** A workspace's variables: one name and type, with a value of its own in each environment and under Default. */
@Injectable()
export class VariablesService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly events: EventsService,
  ) {}

  /** The workspace's variables by name, values included. */
  list(orgId: string): Promise<VariableView[]> {
    return this.read(this.dataSource.manager, orgId);
  }

  /** The name and type of each, without its values. */
  names(orgId: string): Promise<Pick<VariableView, 'name' | 'type'>[]> {
    return rawQuery(
      this.dataSource.manager,
      `SELECT name, type FROM workspace_vars WHERE org_id = $1 ORDER BY name`,
      [orgId],
    );
  }

  /** The live Code steps that mention `$vars`, which neither a change nor a delete is refused for. */
  codeSteps(orgId: string): Promise<LiveCodeStep[]> {
    return liveCodeStepsWithVars(this.dataSource.manager, orgId);
  }

  /** Adds a variable with the values given; 409 when the name is taken or the workspace has as many as it can. */
  async create(
    caller: WorkspaceCaller,
    name: string,
    type: VariableType,
    changes: ValueChanges,
  ): Promise<VariableView> {
    if (!VARIABLE_NAME_SHAPE.test(name)) throw new DomainError(VARIABLE_NAME_RULE);
    const { orgId } = caller;
    return this.dataSource.transaction(async (em) => {
      await lockOrgForWrite(em, orgId);
      await em.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [VARIABLE_LOCK_SPACE, orgId]);
      const places = await this.lockPlaces(em, orgId, changes);
      const [held] = await rawQuery<{ count: number; taken: boolean }>(
        em,
        `SELECT count(*)::int AS count, coalesce(bool_or(name = $2), false) AS taken FROM workspace_vars WHERE org_id = $1`,
        [orgId, name],
      );
      if (held?.taken) throw new DomainError(`This workspace already has a variable named '${name}'`, 409);
      if ((held?.count ?? 0) >= MAX_VARIABLES) {
        throw new DomainError(
          `A workspace can have at most ${MAX_VARIABLES} variables — delete one first`,
          409,
        );
      }
      await em.query(`INSERT INTO workspace_vars (org_id, name, type) VALUES ($1, $2, $3)`, [
        orgId,
        name,
        type,
      ]);
      const added: VariableView = { name, type, default_value: null, values: {} };
      return this.apply(em, caller, added, admitted(type, places, changes));
    });
  }

  /** Changes a variable's values, each one named and no other; one that a version live there reads can't be taken away. */
  async change(caller: WorkspaceCaller, name: string, changes: ValueChanges): Promise<VariableView> {
    const { orgId } = caller;
    return this.dataSource.transaction(async (em) => {
      await lockOrgForWrite(em, orgId);
      const places = await this.lockPlaces(em, orgId, changes);
      const variable = await this.lockVariable(em, orgId, name);
      const wanted = admitted(variable.type, places, changes);
      const cleared = wanted.flatMap(({ place, to }) => (to === null && place.id !== null ? [place.id] : []));
      if (cleared.length > 0) await assertNotInUse(em, orgId, name, new Set(cleared));
      return this.apply(em, caller, variable, wanted);
    });
  }

  /** Deletes a variable no live version reads, and its values from the records of their changes. */
  async remove(caller: WorkspaceCaller, name: string): Promise<void> {
    const { orgId, principal } = caller;
    await this.dataSource.transaction(async (em) => {
      await lockOrgForWrite(em, orgId);
      await this.lockVariable(em, orgId, name);
      await assertNotInUse(em, orgId, name);
      await forgetRecordedValues(em, orgId, name);
      await em.query(`DELETE FROM workspace_vars WHERE org_id = $1 AND name = $2`, [orgId, name]);
      await this.events.emit(em, {
        orgId,
        by: principal,
        type: VALUE_CHANGED,
        subjectType: 'variable',
        subjectId: name,
        payload: { name, deleted: true },
      });
    });
  }

  private read(em: EntityManager, orgId: string, name?: string): Promise<VariableView[]> {
    return rawQuery<VariableView>(
      em,
      `SELECT v.name, v.type, v.default_value,
              COALESCE((SELECT jsonb_object_agg(x.environment_id, x.value) FROM workspace_var_values x
                         WHERE x.org_id = v.org_id AND x.name = v.name), '{}') AS values
         FROM workspace_vars v
        WHERE v.org_id = $1 AND ($2::text IS NULL OR v.name = $2)
        ORDER BY v.name`,
      [orgId, name ?? null],
    );
  }

  // FOR KEY SHARE in id order and before the variable's own row, so an environment's delete waits for the values it would take along.
  private async lockPlaces(em: EntityManager, orgId: string, { values }: ValueChanges): Promise<Asked[]> {
    // An id is taken in capitals too, as everywhere it is only compared by the database.
    const asked = new Map(Object.entries(values ?? {}).map(([id, value]) => [id.toLowerCase(), value]));
    const ids = [...asked.keys()];
    if (ids.length === 0) return [];
    const places = ids.every(isIdShape)
      ? await rawQuery<{ id: string; name: string }>(
          em,
          `SELECT id, name FROM environments WHERE org_id = $1 AND id = ANY($2::uuid[]) ORDER BY id FOR KEY SHARE`,
          [orgId, ids],
        )
      : [];
    if (places.length !== ids.length) throw new DomainError('Environment not found', 404);
    return places.map((place) => ({ place, value: asked.get(place.id) }));
  }

  // Read again once the row is held, so what it had is what the change before this one left.
  private async lockVariable(em: EntityManager, orgId: string, name: string): Promise<VariableView> {
    const locked = VARIABLE_NAME_SHAPE.test(name)
      ? await rawQuery(em, `SELECT 1 FROM workspace_vars WHERE org_id = $1 AND name = $2 FOR UPDATE`, [
          orgId,
          name,
        ])
      : [];
    const [variable] = locked.length > 0 ? await this.read(em, orgId, name) : [];
    if (!variable) throw new DomainError('Variable not found', 404);
    return variable;
  }

  private async apply(
    em: EntityManager,
    { orgId, principal }: WorkspaceCaller,
    before: VariableView,
    changes: Change[],
  ): Promise<VariableView> {
    const { name } = before;
    const after = { ...before, values: { ...before.values } };
    for (const { place, to } of changes) {
      const from = place.id === null ? before.default_value : (before.values[place.id] ?? null);
      if (from === to) continue;
      await this.write(em, orgId, name, place.id, to);
      if (place.id === null) after.default_value = to;
      else if (to === null) delete after.values[place.id];
      else after.values[place.id] = to;
      await this.events.emit(em, {
        orgId,
        by: principal,
        type: VALUE_CHANGED,
        subjectType: 'variable',
        subjectId: name,
        payload: { name, environment_id: place.id, environment: place.name, from, to },
      });
    }
    return after;
  }

  private async write(
    em: EntityManager,
    orgId: string,
    name: string,
    environmentId: string | null,
    value: VariableValue | null,
  ): Promise<void> {
    const json = value === null ? null : JSON.stringify(value);
    if (environmentId === null) {
      await em.query(`UPDATE workspace_vars SET default_value = $3::jsonb WHERE org_id = $1 AND name = $2`, [
        orgId,
        name,
        json,
      ]);
    } else if (json === null) {
      await em.query(
        `DELETE FROM workspace_var_values WHERE org_id = $1 AND name = $2 AND environment_id = $3`,
        [orgId, name, environmentId],
      );
    } else {
      await em.query(
        `INSERT INTO workspace_var_values (org_id, name, environment_id, value) VALUES ($1, $2, $3, $4::jsonb)
         ON CONFLICT (org_id, name, environment_id) DO UPDATE SET value = EXCLUDED.value`,
        [orgId, name, environmentId, json],
      );
    }
  }
}

/** The changes asked for, each checked against the variable's type; the first that doesn't fit is refused, naming where. */
function admitted(type: VariableType, inPlaces: Asked[], { default_value }: ValueChanges): Change[] {
  const asked = [
    ...(default_value === undefined ? [] : [{ place: DEFAULT_PLACE, value: default_value }]),
    ...inPlaces,
  ];
  return asked.map(({ place, value }) => {
    if (value === null) return { place, to: null };
    const refusal = valueRefusal(type, value);
    if (refusal) throw new DomainError(`The value for ${place.name} ${refusal}.`);
    return { place, to: value as VariableValue };
  });
}
