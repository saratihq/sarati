import { CatchStore } from './catch-store';

describe('CatchStore', () => {
  it('refuses a sample no run could store and keeps waiting for one it can', () => {
    const store = new CatchStore();
    const { catchId } = store.create('user');
    const deep = JSON.parse(`${'['.repeat(300_000)}${']'.repeat(300_000)}`) as unknown;
    expect(() => store.receive(catchId, deep)).toThrow(
      'This data is nested too deeply: more than 200 levels.',
    );
    expect(store.read(catchId, 'user')).toMatchObject({ received: false });

    store.receive(catchId, { order: 1 });
    expect(store.read(catchId, 'user')).toMatchObject({ received: true });
  });
});
