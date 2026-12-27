import { Column, Entity, PrimaryColumn } from 'typeorm';

/** Live `workflows`: the native build-and-run workflow. */
@Entity('workflows')
export class WorkflowEntity {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'varchar', length: 255 })
  name!: string;

  @Column({ type: 'text', nullable: true })
  description!: string | null;

  /** Workflow origin — an app-enforced string, not a DB enum. */
  @Column({ type: 'varchar', length: 20, default: 'generated' })
  source!: string;

  /** The template it was first saved from, written once; null for any other, and one a later build no longer ships stays. */
  @Column({ name: 'template_slug', type: 'varchar', length: 80, nullable: true })
  templateSlug!: string | null;

  @Column({ name: 'active_version_id', type: 'uuid', nullable: true })
  activeVersionId!: string | null;

  @Column({ name: 'default_branch_id', type: 'uuid', nullable: true })
  defaultBranchId!: string | null;

  @Column({ name: 'user_id', type: 'uuid', nullable: true })
  userId!: string | null;

  /** The workspace; null only for a workflow made in no workspace that migration 050 could not move into its owner's personal one. */
  @Column({ name: 'org_id', type: 'uuid', nullable: true })
  orgId!: string | null;

  /** Since when it is switched off, in every environment; null while it is on (migration 088). */
  @Column({ name: 'switched_off_at', type: 'timestamptz', nullable: true })
  switchedOffAt!: Date | null;

  @Column({ name: 'created_at', type: 'timestamptz', nullable: true })
  createdAt!: Date | null;

  @Column({ name: 'updated_at', type: 'timestamptz', nullable: true })
  updatedAt!: Date | null;
}
