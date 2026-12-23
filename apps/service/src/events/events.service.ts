import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource, EntityManager } from 'typeorm';

import { recordedKindOf, type Principal } from '../auth/principal';
import { whole } from '../common/whole-json';
import { DomainEventEntity } from '../database/entities/domain-event.entity';
import { newId, now } from '../database/ids';

export interface DomainEventInput {
  orgId?: string | null;
  /** Who caused it, in place of the next two: a key's or an agent's event names it as `credential_id` in the payload. */
  by?: Principal | null;
  actorUserId?: string | null;
  actorType?: 'user' | 'system' | 'api_key' | 'agent';
  type: string;
  subjectType?: string | null;
  subjectId?: string | null;
  payload?: Record<string, unknown> | null;
}

/**
 * The outbox behind audit, notifications, and metering. `emit` writes within the
 * CALLER's transaction, so an event exists iff the mutation committed.
 */
@Injectable()
export class EventsService {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  async emit(em: EntityManager, event: DomainEventInput): Promise<void> {
    const credential = event.by?.kind === 'api_key' ? event.by : null;
    const row = em.create(DomainEventEntity, {
      id: newId(),
      orgId: event.orgId ?? null,
      actorUserId: event.by?.user.id ?? event.actorUserId ?? null,
      actorType: credential ? recordedKindOf(credential) : (event.actorType ?? 'user'),
      type: event.type,
      subjectType: event.subjectType ?? null,
      subjectId: event.subjectId ?? null,
      payload: whole(
        credential ? { ...event.payload, credential_id: credential.id } : (event.payload ?? null),
      ),
      createdAt: now(),
    });
    await em.save(DomainEventEntity, row);
  }

  /** For emitters with no surrounding transaction (system/background events). */
  async emitDetached(event: DomainEventInput): Promise<void> {
    await this.emit(this.dataSource.manager, { actorType: 'system', ...event });
  }
}
