import { inTurn } from './composio-account-lock';

describe('inTurn', () => {
  it('asks the connection one thing at a time, in order, and goes on after a question it refused', async () => {
    const asked: string[] = [];
    let open = 0;
    const connection = inTurn({
      query: async (sql) => {
        open += 1;
        asked.push(`${sql} beside ${open - 1}`);
        await new Promise((answer) => setImmediate(answer));
        open -= 1;
        if (sql === 'second') throw new Error('refused');
        return { rows: [{ locked: sql === 'third' }] };
      },
    });

    const answers = await Promise.allSettled(
      ['first', 'second', 'third'].map((sql) => connection.query(sql, [])),
    );

    expect(asked).toEqual(['first beside 0', 'second beside 0', 'third beside 0']);
    expect(answers).toEqual([
      { status: 'fulfilled', value: { rows: [{ locked: false }] } },
      { status: 'rejected', reason: new Error('refused') },
      { status: 'fulfilled', value: { rows: [{ locked: true }] } },
    ]);
  });
});
