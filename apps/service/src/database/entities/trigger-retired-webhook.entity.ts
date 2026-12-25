import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

import type { RegisteredWebhook } from '../../triggers/registered-webhook';

/** An app webhook its app has not answered that it deleted, kept as long as the connection it was registered with is there (#11). */
@Entity('trigger_retired_webhooks')
@Index('ix_trigger_retired_webhooks_workflow', ['workflowId'])
export class TriggerRetiredWebhookEntity {
  @PrimaryColumn('uuid')
  id!: string;

  /** The workflow it was registered for — no foreign key, so the delete outlives the workflow. */
  @Column({ name: 'workflow_id', type: 'uuid' })
  workflowId!: string;

  /** The environment it was registered in — no foreign key, so the delete outlives the environment. */
  @Column({ name: 'environment_id', type: 'uuid' })
  environmentId!: string;

  /** The trigger node that registered it. */
  @Column({ name: 'trigger_node_id', type: 'varchar', length: 64 })
  triggerNodeId!: string;

  /** Everything its delete needs, as it was registered. */
  @Column({ type: 'jsonb' })
  webhook!: RegisteredWebhook;

  /** Why the last delete failed, as thrown — for the operator; never shown on a trigger. */
  @Column({ name: 'last_error', type: 'text', nullable: true })
  lastError!: string | null;

  /** The `key_revision` of its connection its app refused the delete with, or didn't answer that it deleted it; it is asked again only with a later key. */
  @Column({ name: 'refused_key_revision', type: 'integer', nullable: true })
  refusedKeyRevision!: number | null;

  @Column({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @Column({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
