import { Type } from 'class-transformer';
import { Allow, IsArray, IsIn, IsOptional, IsString, IsUUID, ValidateNested } from 'class-validator';

import type { MergeResolution, ResolutionChoice } from '../ir/merge';
import type { MergeDecision } from './branch.service';

const RESOLUTION_CHOICES: ResolutionChoice[] = ['source', 'target', 'custom', 'keep', 'delete'];

/** One operator decision from the in-app three-way resolver, matched to a conflict by (node_id, field_path). */
export class MergeResolutionDto implements MergeResolution {
  @IsString()
  node_id!: string;

  // null for edit_delete; the field path string for field conflicts.
  @IsOptional()
  @IsString()
  field_path: string | null = null;

  @IsIn(RESOLUTION_CHOICES)
  choice!: ResolutionChoice;

  // Arbitrary field value for the `custom` choice — @Allow so whitelist keeps it.
  @IsOptional()
  @Allow()
  value?: unknown;
}

/** What every merge door takes from its caller. */
export class MergeDecisionDto {
  /** In-app resolver decisions; when present the merge completes past conflicts. */
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => MergeResolutionDto)
  resolutions?: MergeResolutionDto[];

  /** The head of the branch merged from, as the caller was shown it; if it has moved since, the merge is refused. */
  @IsOptional()
  @IsUUID()
  source_version_id?: string;

  /** The same for the branch merged into. */
  @IsOptional()
  @IsUUID()
  target_version_id?: string;
}

export const mergeDecisionOf = (body: MergeDecisionDto): MergeDecision => ({
  resolutions: body.resolutions,
  shown: { source: body.source_version_id, target: body.target_version_id },
});
