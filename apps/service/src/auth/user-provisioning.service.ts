import { Injectable, UnauthorizedException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { AccountsService } from '../accounts/accounts.service';
import { newId, now } from '../database/ids';
import { UserEntity } from '../database/entities/user.entity';
import { UserSettingsEntity } from '../database/entities/user-settings.entity';
import { OrgsService } from '../orgs/orgs.service';
import { isUniqueViolation } from '../database/pg-errors';

const MOCK_USER_ID = '00000000-0000-0000-0000-000000000001';

/** The account a verified token names, and the fixed MOCK_AUTH user. */
@Injectable()
export class UserProvisioningService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly orgs: OrgsService,
    private readonly accounts: AccountsService,
  ) {}

  /** The fixed-id user MOCK_AUTH (dev/test mode) authenticates as. */
  async getOrCreateMockUser(): Promise<UserEntity> {
    const existing = await this.findById(MOCK_USER_ID);
    if (existing) return existing;

    return this.dataSource
      .transaction(async (em) => {
        const user = em.create(UserEntity, {
          id: MOCK_USER_ID,
          email: 'test@example.com',
          name: 'Test User',
          clerkUserId: null,
          hashedPassword: 'mock',
          createdAt: now(),
          updatedAt: now(),
        });
        await em.save(UserEntity, user);
        await em.insert(UserSettingsEntity, { id: newId(), userId: user.id });
        await this.orgs.ensurePersonalOrg(em, user);
        return user;
      })
      .then((u) => this.reload(u.id))
      .catch(async (err: unknown) => {
        if (isUniqueViolation(err)) {
          const winner = await this.findById(MOCK_USER_ID);
          if (winner) return winner;
        }
        throw err;
      });
  }

  private findById(id: string): Promise<UserEntity | null> {
    return this.dataSource.manager.findOne(UserEntity, {
      where: { id },
      relations: { settings: true },
    });
  }

  /** The live account a session or an API key names (no provisioning); null for one that is gone or deleted. */
  getById(id: string): Promise<UserEntity | null> {
    return this.accounts.liveUserById(this.dataSource.manager, id);
  }

  private async reload(id: string): Promise<UserEntity> {
    const user = await this.findById(id);
    if (!user)
      throw new UnauthorizedException({ detail: 'User provisioning failed', code: 'provisioning_failed' });
    return user;
  }
}
