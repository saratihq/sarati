import { Injectable } from '@nestjs/common';
import { repairDocumentLayout } from '../compose/apply-ops';
import {
  type AuthoringFacts,
  assertAuthoredIrValid,
  triggerTypesOf,
  type ValidationError,
} from '../compose/author-validation';
import { ComposeCatalogService } from '../compose/compose-catalog.service';
import { InjectDataSource } from '@nestjs/typeorm';
import { In, type DataSource, type EntityManager } from 'typeorm';

import { authorshipOf } from '../auth/made-by';
import type { Principal } from '../auth/principal';
import { DomainError } from '../common/domain-error';
import { cutText } from '../common/whole-json';
import { newId, now } from '../database/ids';
import { ENDED_REVIEW_STATUSES, WorkflowReviewEntity } from '../database/entities/review.entity';
import { WorkflowBranchEntity } from '../database/entities/workflow-branch.entity';
import { WorkflowEntity } from '../database/entities/workflow.entity';
import { WorkflowVersionEntity } from '../database/entities/workflow-version.entity';
import { WorkflowVersionTagEntity } from '../database/entities/workflow-version-tag.entity';
import { EventsService } from '../events/events.service';
import { computeDiff } from '../ir/diff';
import { threeWayMerge, type ConflictEntry, type MergeResolution, type MergeResult } from '../ir/merge';
import type { WorkflowIR } from '../ir/models';
import type { ReviewTestSummary } from '../reviews/review-test.types';
import { changesAskedFor, liveReviewsOf, staleness, type StaleApproval } from '../reviews/standing-decisions';
import { rawQuery } from '../database/raw-query';
import { eventPayloadOf } from './example-workflow';
import { withSharedNames } from './conflict-names';
import { type LedStep, stepsLeftAlone } from './steps-left-alone';
import { historyOf, versionsBrought, type BroughtVersion } from './version-history';
import { lockWorkflowForWrite } from './workflow-row-lock';
/** The branch heads a merge or a test was asked for, as whoever asked was shown them; one left out is not checked. */
export interface ShownHeads {
  source?: string | null;
  target?: string | null;
}

/** What a merge's caller decided: how each conflict resolves, and the heads they decided it on. */
export interface MergeDecision {
  resolutions?: MergeResolution[];
  shown?: ShownHeads;
  /** The caller holds an API key, so a refusal names the fields to send; a person is told to reload their page. */
  byApiKey?: boolean;
  /** What a refusal tells the caller to do again. */
  act?: 'merge' | 'update';
}

export interface BranchMergeOutcome {
  success: boolean;
  /** The heads the merge read. */
  heads: { source: string; target: string };
  /** Null on success means the target already had every change on the source, so nothing was minted. */
  mergedVersionId: string | null;
  conflicts: ConflictEntry[];
  /** What accepting the deletions among the conflicts can leave with nothing before it. */
  leftAlone: LedStep[];
  /** The pair's reviews not yet merged or closed, held FOR UPDATE since before the protection gate read them. */
  reviews: WorkflowReviewEntity[];
  /** The author gate's warnings about the merged document; none when nothing was minted. */
  warnings: ValidationError[];
}

/** The author gate's facts for a merge, and the trigger types they were read for. */
export interface MergeFacts {
  gate: AuthoringFacts;
  readFor: ReadonlySet<string>;
}

/** A merge's two branches, source first, by name or by id. */
export type MergePair = { names: [string, string] } | { ids: [string, string] };

/** A merged document holding a trigger its facts were not read for — neither head's trigger nor a typed-in `node_type`. */
export class MergeFactsOutdated extends DomainError {
  constructor(readonly triggerTypes: readonly string[]) {
    super('A branch moved while this merge was being prepared — merge again.', 409, { code: 'merge_moved' });
  }
}

/** Refuses a decision made on another version than the one `branch` holds now; `loaded` and `act` say what was on screen and what to do again. */
export function assertHeadShown(
  branch: WorkflowBranchEntity,
  shownVersionId: string | null | undefined,
  { loaded, act }: { loaded: string; act: string },
): void {
  if (!shownVersionId || branch.headVersionId === shownVersionId) return;
  throw new DomainError(
    `'${branch.name}' has changed since you loaded ${loaded} — look over the new changes, then ${act} again`,
    409,
    { code: REVIEW_MOVED },
  );
}

/** Refuses picks that don't say which versions they were made on: they would land on changes their maker never saw. */
function assertPicksNameHeads({ resolutions, shown, byApiKey }: MergeDecision): void {
  if (!resolutions?.length || (shown?.source && shown.target)) return;
  throw new DomainError(byApiKey ? PICK_VERSIONS_TO_SEND : PICKS_FROM_AN_OLD_PAGE, 400, {
    code: MERGE_VERSIONS_REQUIRED,
  });
}

const withoutPositions = (ir: WorkflowIR): WorkflowIR => ({
  ...ir,
  nodes: ir.nodes.map((node) => ({ ...node, position: { x: 0, y: 0 } })),
});

/** A version by its own branch and its number there; the branch is null once deleted. */
export interface NamedVersion {
  version_id: string;
  version_number: number;
  branch: string | null;
}

/**
 * Branch create/merge. Locks BOTH branch rows FOR UPDATE, name-sorted (deadlock safety); `latest`
 * floats to the merge commit INSIDE mergeBranchIn so every caller inherits it. The merge base is a lowest common ancestor over both parents.
 */
@Injectable()
export class BranchService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly events: EventsService,
    private readonly catalog: ComposeCatalogService,
  ) {}

  /** Runs `merge`, a transaction around {@link mergeBranchIn}, with the author gate's facts read before it opens, reading them again once for a trigger they missed. */
  async withMergeFacts<T>(
    workflowId: string,
    pair: MergePair | null,
    resolutions: MergeResolution[] | undefined,
    merge: (facts: MergeFacts) => Promise<T>,
  ): Promise<T> {
    const types = pair ? await this.mergeCandidates(workflowId, pair, resolutions) : [];
    try {
      return await merge(await this.factsFor(workflowId, types));
    } catch (err) {
      if (!(err instanceof MergeFactsOutdated)) throw err;
      return merge(await this.factsFor(workflowId, [...types, ...err.triggerTypes]));
    }
  }

  /** The author gate's facts for a merge into `workflowId` whose document holds the triggers `triggerTypes`. */
  async factsFor(workflowId: string, triggerTypes: readonly string[]): Promise<MergeFacts> {
    return {
      gate: await this.catalog.authoringFactsFor(triggerTypes, { workflowId }),
      readFor: new Set(triggerTypes),
    };
  }

  /** The trigger types merging `pair` likely holds, read from its heads without locking: each head's triggers, and a typed-in `node_type`. */
  private async mergeCandidates(
    workflowId: string,
    pair: MergePair,
    resolutions: MergeResolution[] = [],
  ): Promise<string[]> {
    const em = this.dataSource.manager;
    const branches = await em.find(WorkflowBranchEntity, {
      where: 'names' in pair ? { workflowId, name: In(pair.names) } : { workflowId, id: In(pair.ids) },
    });
    const headIds = branches.flatMap((b) => (b.headVersionId ? [b.headVersionId] : []));
    const heads =
      headIds.length > 0 ? await em.find(WorkflowVersionEntity, { where: { id: In(headIds) } }) : [];
    const fromHeads = heads.flatMap((head) =>
      triggerTypesOf(this.loadIrFor(head) as unknown as Record<string, unknown>),
    );
    const typedIn = resolutions.flatMap((r) =>
      r.field_path === 'node_type' && typeof r.value === 'string' ? [r.value] : [],
    );
    return [...new Set([...fromHeads, ...typedIn])];
  }

  /** The three-way merge of two heads over their merge base, which the merge and a review's probe share; null when a head can't be loaded. */
  async mergeHeads(
    em: EntityManager,
    sourceHeadId: string,
    targetHeadId: string,
    resolutions?: MergeResolution[],
  ): Promise<{ result: MergeResult; leftAlone: LedStep[]; targetIr: WorkflowIR } | null> {
    const ancestor = await this.findCommonAncestor(em, sourceHeadId, targetHeadId);
    const sourceHead = await em.findOne(WorkflowVersionEntity, { where: { id: sourceHeadId } });
    const targetHead = await em.findOne(WorkflowVersionEntity, { where: { id: targetHeadId } });
    if (!sourceHead || !targetHead) return null;
    const targetIr = this.loadIrFor(targetHead);
    // No shared history: the merge falls back to target as the base.
    const ancestorIr = ancestor ? this.loadIrFor(ancestor) : targetIr;
    const sourceIr = this.loadIrFor(sourceHead);
    const result = threeWayMerge(ancestorIr, sourceIr, targetIr, resolutions);
    const sides = { ancestor: ancestorIr, source: sourceIr, target: targetIr };
    return {
      result: { ...result, conflicts: withSharedNames(result.conflicts, sides) },
      leftAlone: withSharedNames(stepsLeftAlone(result.conflicts, sides, resolutions), sides),
      targetIr,
    };
  }

  /** The newest change `headId` brings to `targetHeadId`, null where it brings none: taking the target's changes is one only where conflicts were decided in it. */
  async lastChangeBrought(
    em: EntityManager,
    headId: string | null,
    targetHeadId: string | null,
  ): Promise<BroughtVersion | null> {
    for (const version of await versionsBrought(em, headId, targetHeadId)) {
      if (!version.updatesFromTarget || (await this.conflictsDecidedIn(em, version))) return version;
    }
    return null;
  }

  /** Whether somebody decided conflicts in this merge: without their picks its two parents conflict, or give something else than it holds. A drag moves steps in saved versions, so positions are left out. */
  private async conflictsDecidedIn(
    em: EntityManager,
    { id, parentId, mergeParentId }: BroughtVersion,
  ): Promise<boolean> {
    if (!parentId || !mergeParentId) return true;
    const ancestor = await this.findCommonAncestor(em, mergeParentId, parentId);
    const versions = await em.find(WorkflowVersionEntity, {
      where: { id: In([id, parentId, mergeParentId]) },
    });
    const irOf = new Map(versions.map((v) => [v.id, withoutPositions(this.loadIrFor(v))]));
    const [made, source, target] = [irOf.get(id), irOf.get(mergeParentId), irOf.get(parentId)];
    if (!made || !source || !target) return true;
    const base = ancestor ? withoutPositions(this.loadIrFor(ancestor)) : target;
    const { merged } = threeWayMerge(base, source, target);
    return !merged || computeDiff(merged, made).entries.length > 0;
  }

  async createBranch(
    workflowId: string,
    name: string,
    fromVersionId: string | null,
    actor: Principal,
  ): Promise<WorkflowBranchEntity> {
    return this.dataSource.transaction(async (em) => {
      await lockWorkflowForWrite(em, workflowId);
      return this.createBranchIn(em, workflowId, name, fromVersionId, actor);
    });
  }

  /** Same create, inside the CALLER's transaction, which holds the workflow row. */
  async createBranchIn(
    em: EntityManager,
    workflowId: string,
    name: string,
    fromVersionId: string | null,
    actor: Principal,
  ): Promise<WorkflowBranchEntity> {
    const wf = await em.findOne(WorkflowEntity, { where: { id: workflowId } });
    if (!wf) throw new DomainError(`Workflow ${workflowId} not found`);

    const existing = await em.findOne(WorkflowBranchEntity, { where: { workflowId: wf.id, name } });
    if (existing) {
      throw new DomainError(
        `Branch '${name}' already exists on this workflow — commit to it, or branch under another name.`,
      );
    }

    // Fork source: explicit version, else default-branch HEAD (latest, not prod).
    let sourceVersionId: string | null = null;
    if (fromVersionId) {
      // A fork point from ANOTHER workflow would hand this branch a head it does not own.
      const from = await em.findOne(WorkflowVersionEntity, {
        where: { id: fromVersionId, workflowId: wf.id },
      });
      if (!from) {
        throw new DomainError(`Version ${fromVersionId} does not belong to workflow ${workflowId}`, 404);
      }
      sourceVersionId = from.id;
    }
    if (!sourceVersionId && wf.defaultBranchId) {
      const defaultBranch = await em.findOne(WorkflowBranchEntity, { where: { id: wf.defaultBranchId } });
      sourceVersionId = defaultBranch?.headVersionId ?? null;
    }
    if (!sourceVersionId && wf.activeVersionId) sourceVersionId = wf.activeVersionId;

    const branch = em.create(WorkflowBranchEntity, {
      id: newId(),
      workflowId: wf.id,
      name,
      createdBy: actor.user.id,
      isDefault: false,
      isProtected: false,
      headVersionId: sourceVersionId,
      createdAt: now(),
    });
    await em.save(WorkflowBranchEntity, branch);

    // Per-branch `latest` tag at the fork point.
    if (sourceVersionId) {
      await em.save(
        em.create(WorkflowVersionTagEntity, {
          id: newId(),
          workflowId: wf.id,
          versionId: sourceVersionId,
          tag: 'latest',
          branchId: branch.id,
          activated: true,
          createdAt: now(),
        }),
      );
    }

    await this.events.emit(em, {
      orgId: wf.orgId,
      by: actor,
      type: 'branch.created',
      subjectType: 'branch',
      subjectId: branch.id,
      payload: eventPayloadOf(wf, { name }),
    });
    return branch;
  }

  /** What a version is called: its number on ITS OWN branch (invariant #1), also where another branch starts from it. */
  async namedVersion(workflowId: string, versionId: string): Promise<NamedVersion | null> {
    const rows = await rawQuery<{ version_number: number; branch: string | null }>(
      this.dataSource.manager,
      `SELECT v.version_number::int AS version_number, b.name AS branch
         FROM workflow_versions v
         LEFT JOIN workflow_branches b ON b.id = v.branch_id
        WHERE v.id = $1 AND v.workflow_id = $2`,
      [versionId, workflowId],
    );
    const row = rows[0];
    if (!row) return null;
    return { version_id: versionId, version_number: row.version_number, branch: row.branch };
  }

  async listBranches(workflowId: string): Promise<WorkflowBranchEntity[]> {
    return this.dataSource.manager.find(WorkflowBranchEntity, {
      where: { workflowId },
      order: { isDefault: 'DESC', name: 'ASC' },
    });
  }

  /** Lock these branches FOR UPDATE in name order: under the workflow row, a branch is locked before any review or tag of it. */
  lockBranches(
    em: EntityManager,
    workflowId: string,
    by: { names: string[] } | { ids: string[] },
  ): Promise<WorkflowBranchEntity[]> {
    const query = em
      .createQueryBuilder(WorkflowBranchEntity, 'b')
      .setLock('pessimistic_write')
      .where('b.workflow_id = :workflowId', { workflowId });
    const matched =
      'names' in by
        ? query.andWhere('b.name IN (:...names)', { names: by.names })
        : query.andWhere('b.id IN (:...ids)', { ids: by.ids });
    return matched.orderBy('b.name', 'ASC').getMany();
  }

  /** {@link lockBranches} for a merge's two branches by name, answering not-found when either is gone. */
  async lockBranchPair(
    em: EntityManager,
    workflowId: string,
    sourceName: string,
    targetName: string,
  ): Promise<{ source: WorkflowBranchEntity; target: WorkflowBranchEntity }> {
    const byName = new Map(
      (await this.lockBranches(em, workflowId, { names: [sourceName, targetName] })).map((b) => [b.name, b]),
    );
    const source = byName.get(sourceName);
    const target = byName.get(targetName);
    if (!source) throw new DomainError(`Branch '${sourceName}' not found`, 404);
    if (!target) throw new DomainError(`Branch '${targetName}' not found`, 404);
    return { source, target };
  }

  /** {@link lockBranches} for one branch by name, answering not-found when it is gone. */
  async lockBranchByName(em: EntityManager, workflowId: string, name: string): Promise<WorkflowBranchEntity> {
    const [branch] = await this.lockBranches(em, workflowId, { names: [name] });
    if (!branch) throw new DomainError(`Branch '${name}' not found`, 404);
    return branch;
  }

  /** Branch protection toggle: user-settable, enforced by the merge gate when set. */
  async setProtection(
    workflowId: string,
    name: string,
    isProtected: boolean,
    actor: Principal,
  ): Promise<WorkflowBranchEntity> {
    return this.dataSource.transaction(async (em) => {
      await lockWorkflowForWrite(em, workflowId);
      const branch = await this.lockBranchByName(em, workflowId, name);
      await em.update(WorkflowBranchEntity, { id: branch.id }, { isProtected });
      branch.isProtected = isProtected;
      const wf = await em.findOne(WorkflowEntity, { where: { id: workflowId } });
      await this.events.emit(em, {
        orgId: wf?.orgId ?? null,
        by: actor,
        type: isProtected ? 'branch.protected' : 'branch.unprotected',
        subjectType: 'branch',
        subjectId: branch.id,
        payload: { name },
      });
      return branch;
    });
  }

  /** Delete a branch, also removing its tag rows (rather than orphaning them via SET NULL); returns how many were removed. */
  async deleteBranch(workflowId: string, name: string, actor: Principal): Promise<number> {
    return this.dataSource.transaction(async (em) => {
      await lockWorkflowForWrite(em, workflowId);
      return this.deleteBranchIn(em, workflowId, name, actor);
    });
  }

  /** Same delete, inside the CALLER's transaction, which holds the workflow row. */
  async deleteBranchIn(
    em: EntityManager,
    workflowId: string,
    name: string,
    actor: Principal,
  ): Promise<number> {
    const branch = await this.lockBranchByName(em, workflowId, name);
    if (branch.isDefault) throw new DomainError('Cannot delete the default branch');
    if (branch.isProtected) {
      throw new DomainError(
        `Branch '${name}' is protected — an owner or admin has to unprotect it before it can be deleted`,
        409,
        { code: 'branch_protected' },
      );
    }
    // Its reviews in id order, before its cascades take them in opposite orders across two deletes.
    await rawQuery(
      em,
      `SELECT id FROM workflow_reviews
        WHERE workflow_id = $1 AND (source_branch_id = $2 OR target_branch_id = $2)
        ORDER BY id FOR UPDATE`,
      [workflowId, branch.id],
    );

    const tags = await em.find(WorkflowVersionTagEntity, { where: { branchId: branch.id } });
    if (tags.length > 0) {
      await em.delete(
        WorkflowVersionTagEntity,
        tags.map((t) => t.id),
      );
    }
    await em.delete(WorkflowBranchEntity, { id: branch.id });

    const wf = await em.findOne(WorkflowEntity, { where: { id: workflowId } });
    await this.events.emit(em, {
      orgId: wf?.orgId ?? null,
      by: actor,
      type: 'branch.deleted',
      subjectType: 'branch',
      subjectId: branch.id,
      payload: { name, tags_removed: tags.length },
    });
    return tags.length;
  }

  /** Where this pair's approvals stand for a protected merge: one covers the source's head, they cover an earlier version, or they predate versioned approvals; null when no review of it is approved. */
  async approvalStanding(
    em: EntityManager,
    workflowId: string,
    source: { id: string; headVersionId: string | null },
    target: { id: string },
  ): Promise<ApprovalStanding | null> {
    const approvals = (await liveReviewsOf(em, workflowId, source.id, target.id))
      .filter((review) => review.status === 'approved')
      .flatMap((review) => review.decisions);
    if (approvals.length === 0) return null;
    const stale = approvals.map((a) => staleness(a.sourceVersionId, source.headVersionId));
    if (stale.includes(null)) return 'current';
    return stale.includes('moved') ? 'moved' : 'unversioned';
  }

  /** The failing test that would refuse merging `source` into `target` now — what the review card shows. */
  async testBlockingMerge(
    em: EntityManager,
    workflowId: string,
    sourceBranchId: string,
    targetBranchId: string,
  ): Promise<FailingTest | null> {
    const [source, target] = await Promise.all([
      em.findOne(WorkflowBranchEntity, { where: { id: sourceBranchId } }),
      em.findOne(WorkflowBranchEntity, { where: { id: targetBranchId } }),
    ]);
    if (!target?.isProtected || !source?.headVersionId || !target.headVersionId) return null;
    return this.latestFailingTest(em, workflowId, {
      source: source.headVersionId,
      target: target.headVersionId,
    });
  }

  /**
   * The latest DECISIVE test of exactly these two versions, from any review — kept after that review or its
   * branch is gone — when it failed; a tie fails closed (constitution #15).
   */
  private async latestFailingTest(
    em: EntityManager,
    workflowId: string,
    heads: { source: string; target: string },
  ): Promise<FailingTest | null> {
    const rows = await rawQuery<{
      verdict: string;
      tested_at: Date;
      error: string | null;
      review_id: string | null;
      title: string | null;
      source_branch: string | null;
      target_branch: string | null;
    }>(
      em,
      `SELECT t.verdict, t.tested_at, t.summary->'head'->>'error' AS error, t.review_id, r.title,
              s.name AS source_branch, d.name AS target_branch
         FROM review_test_results t
         JOIN unnest($2::uuid[], $3::uuid[]) AS tested(source_version_id, target_version_id)
           ON tested.source_version_id = t.source_version_id AND tested.target_version_id = t.target_version_id
         LEFT JOIN workflow_reviews r ON r.id = t.review_id
         LEFT JOIN workflow_branches s ON s.id = r.source_branch_id
         LEFT JOIN workflow_branches d ON d.id = r.target_branch_id
        WHERE t.workflow_id = $1 AND t.decisive
        ORDER BY t.tested_at DESC, (t.verdict = 'red') DESC
        LIMIT 1`,
      [workflowId, ...(await this.pairsWithContentOf(em, workflowId, heads))],
    );
    const latest = rows[0];
    if (latest?.verdict !== 'red') return null;
    const review =
      latest.review_id && latest.title && latest.source_branch && latest.target_branch
        ? {
            id: latest.review_id,
            title: latest.title,
            sourceBranch: latest.source_branch,
            targetBranch: latest.target_branch,
          }
        : null;
    return { review, error: latest.error, testedAt: new Date(latest.tested_at).toISOString() };
  }

  /** Every tested version pair holding these heads' content, as parallel source/target id lists — a test follows content, not ids. */
  private async pairsWithContentOf(
    em: EntityManager,
    workflowId: string,
    heads: { source: string; target: string },
  ): Promise<[string[], string[]]> {
    const pairs = await rawQuery<{ source_version_id: string; target_version_id: string }>(
      em,
      `SELECT DISTINCT source_version_id, target_version_id FROM review_test_results WHERE workflow_id = $1 AND decisive`,
      [workflowId],
    );
    const sameContent = await this.contentMatcher(em, [
      heads.source,
      heads.target,
      ...pairs.flatMap((p) => [p.source_version_id, p.target_version_id]),
    ]);
    const matching = pairs.filter(
      (p) => sameContent(heads.source, p.source_version_id) && sameContent(heads.target, p.target_version_id),
    );
    return [matching.map((p) => p.source_version_id), matching.map((p) => p.target_version_id)];
  }

  /** Whether a test of `tested` ran on the content these heads hold now, by the merge gate's own comparison. */
  async testCoversHeads(
    em: EntityManager,
    tested: { source: string; target: string },
    heads: { source: string; target: string },
  ): Promise<boolean> {
    if (tested.source === heads.source && tested.target === heads.target) return true;
    const sameContent = await this.contentMatcher(em, [
      tested.source,
      tested.target,
      heads.source,
      heads.target,
    ]);
    return sameContent(heads.source, tested.source) && sameContent(heads.target, tested.target);
  }

  /** Answers "does version `id` hold `headId`'s content?" for the versions named, by `computeDiff`. */
  private async contentMatcher(
    em: EntityManager,
    ids: string[],
  ): Promise<(headId: string, id: string) => boolean> {
    const versions = await em.find(WorkflowVersionEntity, { where: { id: In([...new Set(ids)]) } });
    const irOf = new Map(versions.map((v) => [v.id, this.loadIrFor(v)]));
    return (headId, id) => {
      if (id === headId) return true;
      const head = irOf.get(headId);
      const other = irOf.get(id);
      return !!head && !!other && computeDiff(head, other).entries.length === 0;
    };
  }

  /** Whether `versionId` is `headId` or in its history — parents AND merge parents — so the head already has it. */
  async historyContains(em: EntityManager, headId: string, versionId: string): Promise<boolean> {
    const rows = await rawQuery<{ found: number }>(
      em,
      `WITH RECURSIVE ${historyOf('history', '$1')}
       SELECT 1 AS found FROM history WHERE id = $2::uuid LIMIT 1`,
      [headId, versionId],
    );
    return rows.length > 0;
  }

  /** Whether `target` already holds every change on `source`, so a merge would bring nothing. */
  async hasAllOf(
    em: EntityManager,
    target: WorkflowBranchEntity,
    source: WorkflowBranchEntity,
  ): Promise<boolean> {
    if (!source.headVersionId) return true;
    if (!target.headVersionId) return false;
    return this.historyContains(em, target.headVersionId, source.headVersionId);
  }

  /** Whether `versionId` was once this branch's own head: on its first-parent line, not merely merged into it. */
  async wasHeadOf(em: EntityManager, headId: string, versionId: string): Promise<boolean> {
    const rows = await rawQuery<{ found: number }>(
      em,
      `WITH RECURSIVE line(id) AS (
         SELECT $1::uuid
         UNION
         SELECT v.parent_id FROM line l JOIN workflow_versions v ON v.id = l.id WHERE v.parent_id IS NOT NULL
       )
       SELECT 1 AS found FROM line WHERE id = $2::uuid LIMIT 1`,
      [headId, versionId],
    );
    return rows.length > 0;
  }

  /** The merge base: a lowest common ancestor of A and B, walking both parents (`parent_id` and `merge_parent_id`). */
  async findCommonAncestor(
    em: EntityManager,
    versionAId: string,
    versionBId: string,
  ): Promise<WorkflowVersionEntity | null> {
    const verA = await em.findOne(WorkflowVersionEntity, { where: { id: versionAId } });
    if (!verA) return null;

    const rows = await rawQuery<{ id: string; parent_id: string | null; merge_parent_id: string | null }>(
      em,
      `SELECT id, parent_id, merge_parent_id FROM workflow_versions WHERE workflow_id = $1`,
      [verA.workflowId],
    );
    // Both parents, as `historyContains` walks them — missing the merge parent re-raises conflicts already resolved.
    const parentsOf = new Map(
      rows.map((r) => [r.id, [r.parent_id, r.merge_parent_id].filter((p): p is string => p !== null)]),
    );
    const base = lowestCommonAncestor(versionAId, versionBId, parentsOf);
    return base ? em.findOne(WorkflowVersionEntity, { where: { id: base } }) : null;
  }

  /** The ONE merge (constitution #5), inside the CALLER's transaction, which already holds the workflow row; `facts` are {@link withMergeFacts}'. */
  async mergeBranchIn(
    em: EntityManager,
    workflowId: string,
    sourceBranchName: string,
    targetBranchName: string,
    actor: Principal,
    facts: MergeFacts,
    decision: MergeDecision = {},
  ): Promise<BranchMergeOutcome> {
    assertPicksNameHeads(decision);
    const { resolutions, shown = {}, act = 'merge' } = decision;
    const { source, target } = await this.lockBranchPair(em, workflowId, sourceBranchName, targetBranchName);
    if (!source.headVersionId || !target.headVersionId) {
      throw new DomainError('Both branches must have at least one commit');
    }
    // Read under the branches' locks, so a commit that got in first is refused, never merged unseen.
    assertHeadShown(source, shown.source, { loaded: 'it', act });
    assertHeadShown(target, shown.target, { loaded: 'it', act });
    const heads = { source: source.headVersionId, target: target.headVersionId };
    // Held before the gate reads them: approve and close lock a review without its branches (#11).
    const reviews = await em
      .createQueryBuilder(WorkflowReviewEntity, 'r')
      .setLock('pessimistic_write')
      .where('r.workflow_id = :workflowId', { workflowId })
      .andWhere('r.source_branch_id = :sourceId', { sourceId: source.id })
      .andWhere('r.target_branch_id = :targetId', { targetId: target.id })
      .andWhere('r.status NOT IN (:...terminal)', { terminal: [...ENDED_REVIEW_STATUSES] })
      .orderBy('r.id', 'ASC')
      .getMany();

    // Enforced here, not per caller, so BOTH merge entry points inherit it (constitution rows 5, 15).
    if (target.isProtected) {
      const standing = await this.approvalStanding(em, workflowId, source, target);
      if (standing === null) {
        throw new DomainError(
          `Branch '${targetBranchName}' is protected — merge it through an approved review`,
        );
      }
      const held = (await liveReviewsOf(em, workflowId, source.id, target.id)).find(
        (review) => review.status === 'rejected',
      );
      if (held) {
        throw new DomainError(
          `Branch '${targetBranchName}' is protected — another review of these branches, "${held.title}", is still under way: ${changesAskedFor(held.decisions, sourceBranchName)}, or close that review.`,
          409,
          { code: CHANGES_REQUESTED, review_id: held.id },
        );
      }
      if (standing !== 'current') {
        const why =
          standing === 'moved'
            ? `the review was approved before the latest changes to '${sourceBranchName}'`
            : 'the review was approved before an approval covered one exact version';
        throw new DomainError(
          `Branch '${targetBranchName}' is protected — ${why}. Approve it again to merge.`,
          409,
          {
            code: APPROVAL_STALE,
            reason: standing,
          },
        );
      }
      const failing = await this.latestFailingTest(em, workflowId, {
        source: source.headVersionId,
        target: target.headVersionId,
      });
      if (failing) {
        throw new DomainError(`${PROTECTED_TARGET_TEST_FAILING} ${whereItRan(failing)}`, 400, {
          code: MERGE_TEST_FAILING,
          review_id: failing.review?.id ?? null,
        });
      }
      if (resolutions && resolutions.length > 0) throw protectedMergeConflicts(source, targetBranchName);
    }

    if (await this.historyContains(em, target.headVersionId, source.headVersionId)) {
      return {
        success: true,
        heads,
        mergedVersionId: null,
        conflicts: [],
        leftAlone: [],
        reviews,
        warnings: [],
      };
    }

    const merge = await this.mergeHeads(em, source.headVersionId, target.headVersionId, resolutions);
    if (!merge) throw new DomainError('Could not load branch head versions');
    const { result, leftAlone, targetIr } = merge;
    if (!result.success || !result.merged) {
      if (target.isProtected) throw protectedMergeConflicts(source, targetBranchName);
      return {
        success: false,
        heads,
        mergedVersionId: null,
        conflicts: result.conflicts,
        leftAlone,
        reviews,
        warnings: [],
      };
    }

    // Native: the stored document IS the IR (identity).
    const mergedJson = JSON.parse(JSON.stringify(result.merged)) as Record<string, unknown>;
    const unread = triggerTypesOf(mergedJson).filter((type) => !facts.readFor.has(type));
    if (unread.length > 0) throw new MergeFactsOutdated(unread);
    // The one author gate, as a commit faces it: two valid heads, or a hand-typed resolution, can merge into a document that can't run.
    const { warnings } = assertAuthoredIrValid(mergedJson, facts.gate, workflowId);
    const irDiff = computeDiff(targetIr, result.merged);

    const maxRow = await rawQuery<{ max: number }>(
      em,
      `SELECT COALESCE(MAX(version_number), 0)::int AS max FROM workflow_versions
        WHERE workflow_id = $1 AND branch_id = $2`,
      [workflowId, target.id],
    );
    const nextVersion = (maxRow[0]?.max ?? 0) + 1;

    repairDocumentLayout(mergedJson, result.merged as unknown as Record<string, unknown>);
    const mergeVersion = em.create(WorkflowVersionEntity, {
      id: newId(),
      workflowId,
      versionNumber: nextVersion,
      workflowJson: mergedJson,
      workflowIr: JSON.parse(JSON.stringify(result.merged)) as Record<string, unknown>,
      irDiff: JSON.parse(JSON.stringify(irDiff)) as Record<string, unknown>,
      commitMessage: `Merge '${sourceBranchName}' into '${targetBranchName}'`,
      ...authorshipOf(actor),
      branchId: target.id,
      parentId: target.headVersionId,
      mergeParentId: source.headVersionId,
      createdAt: now(),
    });
    await em.save(WorkflowVersionEntity, mergeVersion);

    target.headVersionId = mergeVersion.id;
    await em.save(WorkflowBranchEntity, target);

    // Float the target's `latest` to the merge commit — every merge path runs through here (vault invariant).
    await this.moveLatestTag(em, workflowId, mergeVersion.id, target.id);

    const wf = await em.findOne(WorkflowEntity, { where: { id: workflowId } });
    await this.events.emit(em, {
      orgId: wf?.orgId ?? null,
      by: actor,
      type: 'workflow.merged',
      subjectType: 'version',
      subjectId: mergeVersion.id,
      payload: eventPayloadOf(wf, {
        source: sourceBranchName,
        target: targetBranchName,
        version_number: nextVersion,
      }),
    });

    return {
      success: true,
      heads,
      mergedVersionId: mergeVersion.id,
      conflicts: [],
      leftAlone: [],
      reviews,
      warnings,
    };
  }

  /**
   * Mark merged every review of the pair this merge has held since before its gate read them; `mergedFrom` is the
   * one it was made from, null for a merge of the branches. Answers their ids.
   */
  async endReviewsMerged(
    em: EntityManager,
    workflowId: string,
    merge: Pick<BranchMergeOutcome, 'reviews' | 'mergedVersionId'>,
    actor: Principal,
    mergedFrom: string | null = null,
  ): Promise<string[]> {
    if (merge.reviews.length === 0) return [];
    const wf = await em.findOne(WorkflowEntity, { where: { id: workflowId } });
    for (const review of merge.reviews) {
      review.status = 'merged';
      review.mergedVersionId = merge.mergedVersionId;
      review.updatedAt = now();
      await em.save(WorkflowReviewEntity, review);
      const via = mergedFrom === null ? 'branch_merge' : 'other_review';
      await this.events.emit(em, {
        orgId: wf?.orgId ?? null,
        by: actor,
        type: 'review.merged',
        subjectType: 'review',
        subjectId: review.id,
        payload: eventPayloadOf(wf, {
          merged_version_id: merge.mergedVersionId,
          ...(review.id === mergedFrom ? {} : { via }),
        }),
      });
    }
    return merge.reviews.map((r) => r.id);
  }

  /** Per-branch `latest` find-or-create. */
  async moveLatestTag(
    em: EntityManager,
    workflowId: string,
    newVersionId: string,
    branchId: string | null,
  ): Promise<void> {
    const qb = em
      .createQueryBuilder(WorkflowVersionTagEntity, 't')
      .where('t.workflow_id = :workflowId AND t.tag = :tag', { workflowId, tag: 'latest' });
    if (branchId) qb.andWhere('t.branch_id = :branchId', { branchId });
    const existing = await qb.getOne();

    if (existing) {
      existing.versionId = newVersionId;
      if (branchId) existing.branchId = branchId;
      await em.save(WorkflowVersionTagEntity, existing);
      return;
    }
    await em.save(
      em.create(WorkflowVersionTagEntity, {
        id: newId(),
        workflowId,
        versionId: newVersionId,
        tag: 'latest',
        branchId,
        activated: true,
        createdAt: now(),
      }),
    );
  }

  loadIrFor(version: WorkflowVersionEntity): WorkflowIR {
    // Native: the IR is stored directly; workflow_json is the same document.
    return (version.workflowIr ?? version.workflowJson) as unknown as WorkflowIR;
  }
}

/** Refusal when the latest test of the very heads being merged failed (constitution row 15). */
export const PROTECTED_TARGET_TEST_FAILING =
  'Target branch is protected — the pre-merge test is failing (a step errors on this branch that passes on the target). Commit a fix, or re-test once the cause is resolved.';

/** The `code` a failing-test refusal carries, beside the `review_id` holding that test. */
export const MERGE_TEST_FAILING = 'merge_test_failing';

/** The refusal code when a protected merge's approval was given on an earlier version of the source. */
export const APPROVAL_STALE = 'approval_stale';

/** Machine code for a decision made on a version its branch has moved on from. */
export const REVIEW_MOVED = 'review_moved';

/** Machine code for picks on conflicts sent without both versions they were made on. */
export const MERGE_VERSIONS_REQUIRED = 'merge_versions_required';

const PICK_VERSIONS_TO_SEND =
  'Picks on conflicts need source_version_id and target_version_id, the versions they were made on: ' +
  'send both, as the answer that listed the conflicts gives them.';

const PICKS_FROM_AN_OLD_PAGE =
  'Nothing was merged: this page is from before Sarati was updated. Reload it, then make your choices again.';

/** What the approvals of a pair of branches cover: the source's head, or why not. */
export type ApprovalStanding = 'current' | StaleApproval;

/** The refusal code when another review of the same branches still asks for changes. */
export const CHANGES_REQUESTED = 'changes_requested';

/** The refusal code when a merge into a protected branch would need conflicts resolved at merge time. */
export const PROTECTED_MERGE_CONFLICTS = 'protected_merge_conflicts';

function protectedMergeConflicts(
  source: { name: string; isProtected: boolean },
  target: string,
): DomainError {
  const fix = source.isProtected
    ? `'${source.name}' is protected too, so create a branch from '${source.name}', update it from '${target}', resolve the conflicts there, and get that reviewed.`
    : `Update '${source.name}' from '${target}', resolve the conflicts there, and get that reviewed.`;
  return new DomainError(
    `Branch '${target}' is protected, so conflicts can't be resolved while merging into it — that would land content nobody reviewed or tested. ${fix}`,
    409,
    {
      code: PROTECTED_MERGE_CONFLICTS,
      source_branch: source.name,
      target_branch: target,
      source_protected: source.isProtected,
    },
  );
}

/** The conclusive failing test that blocks a protected merge. */
export interface FailingTest {
  /** The review it was run from; null once that review's branch has been deleted. */
  review: { id: string; title: string; sourceBranch: string; targetBranch: string } | null;
  /** Why the change failed, as the run reported it. */
  error: string | null;
  testedAt: string;
}

function whereItRan(test: FailingTest): string {
  const where = test.review
    ? `The latest conclusive test of these versions is on review "${test.review.title}" (${test.review.sourceBranch} → ${test.review.targetBranch}).`
    : 'The latest conclusive test of these versions was run from a branch that has since been deleted.';
  return test.error ? `${where} It failed with: ${cutText(test.error, 200)}` : where;
}

/** Whether `a` comes after `b` in the order the merge gate reads tests: later, or as late and failing. */
export function isNewerTest(a: ReviewTestSummary, b: ReviewTestSummary): boolean {
  const at = Date.parse(a.tested_at);
  const bt = Date.parse(b.tested_at);
  return at > bt || (at === bt && a.verdict === 'red' && b.verdict !== 'red');
}

/** Whether a test can decide a merge: one where the target failed too neither shows nor rules out a new failure. */
export function isDecisiveTest(test: ReviewTestSummary): boolean {
  return test.verdict === 'red' || test.head?.status !== 'error';
}

/** A lowest common ancestor of `a` and `b`: common to both, and no other common one descends from it; ties take the nearest to `b`. */
export function lowestCommonAncestor(a: string, b: string, parentsOf: Map<string, string[]>): string | null {
  const ancestorsOfA = reachableFrom([a], parentsOf);
  const common = [...reachableFrom([b], parentsOf)].filter((id) => ancestorsOfA.has(id));
  const dominated = reachableFrom(
    common.flatMap((id) => parentsOf.get(id) ?? []),
    parentsOf,
  );
  return common.find((id) => !dominated.has(id)) ?? null;
}

/** Every version reachable from `starts` through either parent, `starts` included, in breadth-first order. */
function reachableFrom(starts: string[], parentsOf: Map<string, string[]>): Set<string> {
  const reached = new Set<string>(starts);
  const queue = [...starts];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    for (const parent of parentsOf.get(next) ?? []) {
      if (!reached.has(parent)) {
        reached.add(parent);
        queue.push(parent);
      }
    }
  }
  return reached;
}
