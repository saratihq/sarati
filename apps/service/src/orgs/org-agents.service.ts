import { Inject, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';

import { endedAgentsHolder } from '../auth/credential-events';
import { teamNamesOf } from '../auth/scopes';
import { TEAM_AGENTS } from '../auth/team-agents';
import { DomainError } from '../common/domain-error';
import type { OrganizationEntity, OrgRole } from '../database/entities/organization.entity';
import { isIdShape } from '../database/ids';
import { rawMutate, rawQuery } from '../database/raw-query';
import { sqlOver } from '../database/sql-port';
import { EventsService } from '../events/events.service';
import { disconnectAgents } from '../mcp-auth/disconnect-agents';
import { lockOrgForWrite } from './org-row-lock';

/** An agent a member let work in a shared workspace, as every member may see it. */
export interface WorkspaceAgent {
  id: string;
  /** What the agent calls itself, or null when it gave no name. */
  name: string | null;
  /** The member it works for. */
  user_id: string;
  user_name: string;
  /** What it may do there, by the names of `TEAM_SCOPES`. */
  scopes: string[];
  connected_at: string;
  last_used_at: string | null;
  /** Whether whoever asks may revoke it. */
  can_revoke: boolean;
}

/** What a member sees of the agents of their workspace. */
export interface WorkspaceAgents {
  /** Whether a member may let one in at all. */
  open: boolean;
  /** Whether an owner or admin turned them off. */
  paused: boolean;
  agents: WorkspaceAgent[];
}

/** A member acting on the agents of their workspace. */
export interface ActingMember {
  userId: string;
  role: OrgRole;
}

const notShared = (): DomainError =>
  new DomainError(
    'A personal workspace has no list of assistants and no switch for them: its assistants are yours.',
  );

/** Its own person may revoke an agent, and an owner or admin anybody's. */
const mayRevoke = (who: ActingMember, holderId: string): boolean =>
  who.userId === holderId || who.role === 'owner' || who.role === 'admin';

/** The agents of a shared workspace: listed, ended one by one, or all turned off and on again. */
@Injectable()
export class OrgAgentsService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly events: EventsService,
    @Inject(TEAM_AGENTS) private readonly open: boolean,
  ) {}

  /** The connected agents of `org`, newest first, and whether they are turned off. */
  async list(org: OrganizationEntity, viewer: ActingMember): Promise<WorkspaceAgents> {
    if (org.isPersonal) throw notShared();
    const rows = await rawQuery<{
      id: string;
      name: string | null;
      user_id: string;
      user_name: string;
      scopes: string[];
      created_at: Date;
      last_used_at: Date | null;
    }>(
      this.dataSource.manager,
      `SELECT g.id, g.client_name AS name, g.user_id, u.name AS user_name, g.scopes, g.created_at, g.last_used_at
         FROM agent_grants g
         JOIN users u ON u.id = g.user_id
        WHERE g.org_id = $1 AND g.code_redeemed_at IS NOT NULL
        ORDER BY g.created_at DESC, g.id`,
      [org.id],
    );
    const agents = rows.map(({ created_at, last_used_at, scopes, ...agent }) => ({
      ...agent,
      scopes: teamNamesOf(scopes),
      connected_at: created_at.toISOString(),
      last_used_at: last_used_at?.toISOString() ?? null,
      can_revoke: mayRevoke(viewer, agent.user_id),
    }));
    return { open: this.open, paused: org.agentsPaused, agents };
  }

  /** Turns every agent of `org` off from its next request, or on again; asked for what already is, it changes and records nothing. */
  async setPaused(org: OrganizationEntity, actorId: string, paused: boolean): Promise<void> {
    if (org.isPersonal) throw notShared();
    await this.dataSource.transaction(async (em) => {
      await lockOrgForWrite(em, org.id);
      const changed = await rawMutate(
        em,
        'UPDATE organizations SET agents_paused = $2, updated_at = now() WHERE id = $1 AND agents_paused <> $2',
        [org.id, paused],
      );
      if (changed === 0) return;
      await this.events.emit(em, {
        orgId: org.id,
        actorUserId: actorId,
        type: paused ? 'org.agents_paused' : 'org.agents_resumed',
        subjectType: 'organization',
        subjectId: org.id,
      });
    });
  }

  /** Ends an agent of `org` at once, recorded with who did it; one already ended there is answered alike and not recorded again. */
  async revoke(org: OrganizationEntity, by: ActingMember, agentId: string): Promise<void> {
    if (org.isPersonal) throw notShared();
    const notFound = new DomainError('Assistant not found in this organization', 404);
    if (!isIdShape(agentId)) throw notFound;
    await this.dataSource.transaction(async (em) => {
      await lockOrgForWrite(em, org.id);
      const [live] = await rawQuery<{ user_id: string }>(
        em,
        'SELECT user_id FROM agent_grants WHERE id = $1 AND org_id = $2 AND code_redeemed_at IS NOT NULL',
        [agentId, org.id],
      );
      const holderId = live?.user_id ?? (await endedAgentsHolder(sqlOver(em), org.id, agentId));
      if (!holderId) throw notFound;
      if (!mayRevoke(by, holderId))
        throw new DomainError(
          'Only an owner, an admin or the person it works for can revoke an assistant',
          403,
        );
      await disconnectAgents(
        em,
        'g.id = $1 AND g.org_id = $2',
        [agentId, org.id],
        by.userId === holderId ? 'holder' : { admin: by.userId },
      );
    });
  }
}
