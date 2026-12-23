import { createHash, randomBytes } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { type DataSource, IsNull } from 'typeorm';

import { DomainError } from '../common/domain-error';
import { shownOnceRefusal } from '../common/idempotency.interceptor';
import { type Credential, recordCredentialMade, recordCredentialsEnded } from '../auth/credential-events';
import { grantableScopesOf } from '../auth/scopes';
import { newId, now } from '../database/ids';
import { isForeignKeyViolationOf, isUniqueViolationOf } from '../database/pg-errors';
import { rawMutateReturning } from '../database/raw-query';
import { sqlOver } from '../database/sql-port';
import { ApiKeyEntity } from '../database/entities/api-key.entity';
import { OrgsService } from '../orgs/orgs.service';

const PREFIX = 'ork_'; // Sarati key
const ONE_KEY_PER_ATTEMPT = 'uq_api_keys_user_idempotency_key';
const KEY_OF_A_MEMBER = 'api_keys_membership_fkey';

export interface IssuedKey {
  id: string;
  name: string;
  /** Plaintext key — shown ONCE, at creation. Never stored. */
  key: string;
  prefix: string;
  created_at: string | null;
}

/** SHA-256 of the plaintext (stored); lookups hash the presented key, or Idempotency-Key, and compare. */
function hashKey(plaintext: string): string {
  return createHash('sha256').update(plaintext, 'utf8').digest('hex');
}

/** Programmatic access: only the hash is stored — the plaintext exists once. */
@Injectable()
export class ApiKeysService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly orgs: OrgsService,
  ) {}

  /** Refuses a create whose `Idempotency-Key` already made a key, however long ago, as a repeat within its replay window is refused. */
  async assertNotMadeBy(userId: string, idempotencyKey: string | null): Promise<void> {
    if (!idempotencyKey) return;
    const made = await this.dataSource.manager.exists(ApiKeyEntity, {
      where: { userId, idempotencyKeyHash: hashKey(idempotencyKey) },
    });
    if (made) throw shownOnceRefusal();
  }

  /** A key acts only in its holder's personal workspace, so one is refused to an account that has none; `idempotencyKey` makes at most one. */
  async issue(
    userId: string,
    name: string,
    scopes: string[] | null,
    idempotencyKey: string | null = null,
  ): Promise<IssuedKey> {
    // A stored `null` means full authority; only legacy rows carry it and no new key may.
    const requested = grantableScopesOf(scopes, 'API key');

    const personal = await this.orgs.personalOrgOf(this.dataSource.manager, userId);
    if (!personal) {
      throw new DomainError(
        'This account has no personal workspace, so no API key can be issued for it.',
        409,
        { code: 'no_personal_workspace' },
      );
    }

    const secret = randomBytes(24).toString('base64url');
    const plaintext = `${PREFIX}${secret}`;
    const prefix = plaintext.slice(0, 12);

    const row = this.dataSource.manager.create(ApiKeyEntity, {
      id: newId(),
      userId,
      orgId: personal.id,
      name,
      keyHash: hashKey(plaintext),
      prefix,
      scopes: requested,
      idempotencyKeyHash: idempotencyKey ? hashKey(idempotencyKey) : null,
      createdAt: now(),
    });
    try {
      await this.dataSource.transaction(async (em) => {
        await em.insert(ApiKeyEntity, row);
        const made = { id: row.id, user_id: userId, org_id: personal.id, name };
        await recordCredentialMade(sqlOver(em), 'api_key', made, requested);
      });
    } catch (err) {
      if (isUniqueViolationOf(err, ONE_KEY_PER_ATTEMPT)) throw shownOnceRefusal();
      if (isForeignKeyViolationOf(err, KEY_OF_A_MEMBER))
        throw new DomainError('Not a member of this organization', 403);
      throw err;
    }

    return { id: row.id, name, key: plaintext, prefix, created_at: row.createdAt?.toISOString() ?? null };
  }

  async list(userId: string): Promise<Array<Record<string, unknown>>> {
    const rows = await this.dataSource.manager.find(ApiKeyEntity, {
      where: { userId },
      order: { createdAt: 'DESC' },
    });
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      prefix: r.prefix,
      scopes: r.scopes,
      last_used_at: r.lastUsedAt?.toISOString() ?? null,
      expires_at: r.expiresAt?.toISOString() ?? null,
      revoked_at: r.revokedAt?.toISOString() ?? null,
      created_at: r.createdAt?.toISOString() ?? null,
    }));
  }

  /** Revokes the live key a create carrying `idempotencyKey` made: "none" when it made none, or that key is already revoked. */
  async revokeMadeBy(userId: string, idempotencyKey: string): Promise<'revoked' | 'none'> {
    const revoked = await this.end('user_id = $1 AND idempotency_key_hash = $2', [
      userId,
      hashKey(idempotencyKey),
    ]);
    return revoked ? 'revoked' : 'none';
  }

  /** Revokes one of `userId`'s keys; one already revoked stays as it was. */
  async revoke(userId: string, keyId: string): Promise<void> {
    if (await this.end('user_id = $1 AND id = $2::uuid', [userId, keyId])) return;
    const known = await this.dataSource.manager.exists(ApiKeyEntity, { where: { id: keyId, userId } });
    if (!known) throw new DomainError('API key not found', 404);
  }

  // Ownership and liveness in the WHERE, not load-then-save, so it can't race a concurrent verify() write.
  private end(which: string, params: [userId: string, key: string]): Promise<boolean> {
    return this.dataSource.transaction(async (em) => {
      const ended = await rawMutateReturning<Credential>(
        em,
        `UPDATE api_keys SET revoked_at = now() WHERE ${which} AND revoked_at IS NULL
         RETURNING id, user_id, org_id, name`,
        params,
      );
      await recordCredentialsEnded(sqlOver(em), 'api_key', ended, 'holder');
      return ended.length > 0;
    });
  }

  /** Verify a key → owner, scopes, and issuing org. All three are needed to limit it. */
  async verify(
    plaintext: string,
  ): Promise<{ id: string; userId: string; scopes: string[] | null; orgId: string } | null> {
    if (!plaintext.startsWith(PREFIX)) return null;
    const row = await this.dataSource.manager.findOne(ApiKeyEntity, {
      where: { keyHash: hashKey(plaintext) },
    });
    if (!row || row.revokedAt) return null;
    if (row.expiresAt && row.expiresAt.getTime() < Date.now()) return null;
    // Stamp last_used_at only while un-revoked: a revoke racing the read makes affected 0, and we reject.
    const res = await this.dataSource.manager.update(
      ApiKeyEntity,
      { id: row.id, revokedAt: IsNull() },
      { lastUsedAt: now() },
    );
    if (!res.affected) return null;
    return { id: row.id, userId: row.userId, scopes: row.scopes, orgId: row.orgId };
  }
}
