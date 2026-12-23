import { Column } from 'typeorm';

/** Who does something: a person, or the key or agent that acts for one. */
export type MakerKind = 'person' | 'api_key' | 'agent';

/** One maker, by its own id: the account's, the key's or that of the agent's connection. */
export interface Maker {
  kind: MakerKind;
  id: string;
  /** What others are shown the key or agent as; null for a person, or for one without a name. */
  name: string | null;
}

/** What a row keeps of who made it (migration 081); all empty where nobody recorded it. */
export abstract class MadeBy {
  @Column({ name: 'made_by_kind', type: 'varchar', length: 20, nullable: true })
  madeByKind!: MakerKind | null;

  /** The key's or agent's name when it made the row, emptied when its person's account is deleted. */
  @Column({ name: 'made_by_name', type: 'varchar', length: 120, nullable: true })
  madeByName!: string | null;

  /** An agent's client id. */
  @Column({ name: 'made_by_client_id', type: 'varchar', length: 2048, nullable: true })
  madeByClientId!: string | null;
}
