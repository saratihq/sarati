import { randomUUID } from 'node:crypto';

import { lastReleaseWithout } from './support/earlier-build';
import { rollbackSuite } from './support/rollback';

const BEFORE_093 = lastReleaseWithout('apps/service/db/migrations/093_template_and_draft_chat.sql');

interface Chat {
  user_key: string;
  workflow_id: string | null;
  draft_id: string | null;
}

/** A database the last release before 093 made, with a person's chats in it, brought to this version, back and here again. */
describe(`the chats of unsaved workflows, from ${BEFORE_093.tag} and back to it (e2e)`, () => {
  const rollback = rollbackSuite(BEFORE_093.sha, () => undefined, { startsOn: 'earlier' });
  const [alex, sam] = [randomUUID(), randomUUID()];
  const [orders, leads] = [randomUUID(), randomUUID()];

  const add = (person: string, workflow: string | null, draft?: string): Promise<unknown> =>
    draft
      ? rollback
          .db()
          .query(`INSERT INTO composer_threads (user_key, workflow_id, draft_id) VALUES ($1, $2, $3)`, [
            person,
            workflow,
            draft,
          ])
      : rollback
          .db()
          .query(`INSERT INTO composer_threads (user_key, workflow_id) VALUES ($1, $2)`, [person, workflow]);
  const chatsOf = async (person: string): Promise<Array<[string | null, string | null]>> =>
    (
      await rollback
        .db()
        .query<Chat>(
          `SELECT user_key, workflow_id, draft_id FROM composer_threads WHERE user_key = $1 ORDER BY created_at, draft_id`,
          [person],
        )
    ).rows.map((c) => [c.workflow_id, c.draft_id]);

  it('are all kept, one for each draft, and neither version’s migrations fail on them', async () => {
    const db = rollback.db();
    await rollback.migrate('earlier');
    await db.query(`INSERT INTO workflows (id, name) VALUES ($1, 'Orders'), ($2, 'Leads')`, [orders, leads]);
    for (const workflow of [null, orders, leads]) await add(alex, workflow);
    await add(sam, null);

    await rollback.migrate('this');
    const before: Array<[string | null, string | null]> = [
      [null, null],
      [orders, null],
      [leads, null],
    ];
    expect(await chatsOf(alex)).toEqual(before);
    expect(await chatsOf(sam)).toEqual([[null, null]]);
    const { rows } = await db.query<{ template_slug: string | null }>(`SELECT template_slug FROM workflows`);
    expect(rows).toEqual([{ template_slug: null }, { template_slug: null }]);

    const [first, second] = [randomUUID(), randomUUID()];
    await add(alex, null, first);
    await add(alex, null, second);
    await expect(add(alex, null, first)).rejects.toThrow('uq_composer_threads_user_scratch');
    await expect(add(alex, null)).rejects.toThrow('uq_composer_threads_user_scratch');

    for (const build of ['this', 'earlier', 'this'] as const) await rollback.migrate(build);
    expect(await chatsOf(alex)).toEqual([...before, [null, first], [null, second]]);
    await expect(add(alex, null, first)).rejects.toThrow('uq_composer_threads_user_scratch');
  }, 240_000);

  it('are no reason for either version not to start', async () => {
    for (const build of ['this', 'earlier'] as const) {
      const service = await rollback.boot(build);
      await service.crash();
    }
  }, 240_000);
});
