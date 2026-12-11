import { Injectable } from '@nestjs/common';
import { IsNull, type EntityManager } from 'typeorm';

import { UserEntity } from '../database/entities/user.entity';

/** Which accounts are live: every door that resolves an account by id asks here, so a tombstone is refused from its mark on (constitution row 29). */
@Injectable()
export class AccountsService {
  /** The account `id` names, with its settings, or null when it is gone or deleted. */
  liveUserById(em: EntityManager, id: string): Promise<UserEntity | null> {
    return em.findOne(UserEntity, { where: { id, deletedAt: IsNull() }, relations: { settings: true } });
  }
}
