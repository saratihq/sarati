import { DomainError } from '../common/domain-error';
import type { PastedKey } from '../connections/refused-key';
import type { RunAsAccounts } from '../connections/run-as-account';
import {
  accountGapsOf,
  assertEnvSlotsCover,
  envSlotGaps,
  slotGapsRefusal,
  stepsRefusedIn,
} from './env-slot-preflight';

const staging = { id: 'env-staging', name: 'staging' };

// Only slots matter under an environment; anything else asked of the store is a bug.
function slots(
  filled: Record<string, string>,
  inactive: string[] = [],
  heldFor: Record<string, string> = {},
  oneClick: string[] = [],
  refusedKeys: string[] = [],
): RunAsAccounts {
  const unused = (): Promise<never> => Promise.reject(new Error('an environment run never asks the runner'));
  return {
    resolveSlotConnection: (_env, app) => {
      const id = filled[app];
      const refused = refusedKeys.includes(app);
      const status = refused || inactive.includes(app) ? 'expired' : 'active';
      const key: PastedKey | undefined = refused ? { revision: 0, trouble: 'refused' } : undefined;
      const provider = heldFor[app] ?? app;
      const managed = oneClick.includes(app);
      return Promise.resolve(id ? { id, ownerUserId: 'owner', status, provider, managed, key } : null);
    },
    resolveClusterConnection: unused,
    environmentPlaceOf: () => Promise.resolve({ name: staging.name, personal: false }),
    ownConnections: unused,
    accountsServing: unused,
  };
}

const node = (id: string, node_type: string, parameters: Record<string, unknown> = {}) => ({
  id,
  name: id,
  node_type,
  parameters,
});

const document = {
  nodes: [
    node('trigger', 'orchestr:webhook'),
    node('think', 'orchestr:agent', { model: { provider: 'claude', model: 'x' } }),
    node('post', 'slack.send_channel_message', { connectionId: 'c3' }),
    node('mail', 'gmail.send_email'),
    node('fetch', 'http.send_request', { url: 'https://example.com' }),
  ],
};

describe('env slot preflight — the run-as rule, dry, under an environment', () => {
  it('names every step a run there would refuse, chosen account or not', async () => {
    const missing = await stepsRefusedIn(document, staging, slots({}));
    expect(missing.map((step) => [step.node_id, step.app])).toEqual([
      ['think', 'claude'],
      ['post', 'slack'],
      ['mail', 'gmail'],
    ]);
  });

  it('refuses with a 428 naming the environment, the apps — each by its slug — and the steps', async () => {
    const err = await assertEnvSlotsCover(document, staging, slots({ slack: 's1' })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).status).toBe(428);
    expect((err as DomainError).message).toBe(
      'staging has no Claude or Gmail account yet, so "think" and "mail" can\'t run there. An owner or admin of the workspace picks one of their own for each under Integrations → Environments.',
    );
    expect((err as DomainError).details).toMatchObject({
      code: 'environment_slots_empty',
      environment: 'staging',
      apps: ['claude', 'gmail'],
    });
  });

  it('names three of the steps it refuses, and counts the rest', async () => {
    const mails = (count: number) => ({
      nodes: Array.from({ length: count }, (_, i) => node(`mail ${i + 1}`, 'gmail.send_email')),
    });
    const message = async (doc: unknown, accounts: RunAsAccounts): Promise<string> =>
      ((await assertEnvSlotsCover(doc, staging, accounts).catch((e: unknown) => e)) as DomainError).message;

    await expect(message(mails(3), slots({}))).resolves.toContain(
      'so "mail 1", "mail 2" and "mail 3" can\'t run there.',
    );
    await expect(message(mails(4), slots({}))).resolves.toContain(
      'so "mail 1", "mail 2", "mail 3" and 1 more can\'t run there.',
    );
    await expect(message(mails(5), slots({}))).resolves.toContain(
      'so "mail 1", "mail 2", "mail 3" and 2 more can\'t run there.',
    );

    const reminders = {
      nodes: Array.from({ length: 5 }, (_, i) => node(`remind ${i + 1}`, 'slack.create_a_reminder')),
    };
    await expect(message(reminders, slots({ slack: 's' }))).resolves.toContain(
      'uses its own credentials, and "remind 1", "remind 2", "remind 3" and 2 more run only on a one-click (managed) one, so they can\'t run there.',
    );
    await expect(message({ nodes: reminders.nodes.slice(0, 1) }, slots({ slack: 's' }))).resolves.toContain(
      'and "remind 1" runs only on a one-click (managed) one, so it can\'t run there.',
    );
  });

  it('refuses a slot whose account is not active, naming it apart from an empty one', async () => {
    const inactive = await assertEnvSlotsCover(
      document,
      staging,
      slots({ claude: 'c', slack: 's', gmail: 'g' }, ['gmail']),
    ).catch((e: unknown) => e);
    expect((inactive as DomainError).status).toBe(428);
    expect((inactive as DomainError).message).toBe(
      'The Gmail account for staging no longer works, so "mail" can\'t run there. An owner or admin of the workspace connects Gmail again and picks that account under Integrations → Environments.',
    );
    expect((inactive as DomainError).details).toMatchObject({
      code: 'environment_slots_inactive',
      apps: ['gmail'],
      steps: [{ node_id: 'mail', reason: 'inactive_slot' }],
    });

    const several = await assertEnvSlotsCover(
      document,
      staging,
      slots({ claude: 'c', slack: 's', gmail: 'g' }, ['gmail', 'slack']),
    ).catch((e: unknown) => e);
    expect((several as DomainError).message).toBe(
      'The Gmail and Slack accounts for staging no longer work, so "post" and "mail" can\'t run there. An owner or admin of the workspace connects them again and picks those accounts under Integrations → Environments.',
    );

    const both = await assertEnvSlotsCover(
      document,
      staging,
      slots({ slack: 's', gmail: 'g' }, ['gmail']),
    ).catch((e: unknown) => e);
    expect((both as DomainError).message).toBe(
      'staging has no Claude account yet; the Gmail account for staging no longer works, so "think" and "mail" can\'t run there. An owner or admin of the workspace picks one of their own for each under Integrations → Environments.',
    );
    expect((both as DomainError).details).toMatchObject({
      code: 'environment_slots_empty',
      apps: ['claude', 'gmail'],
    });
  });

  it('sends whoever owns a refused key to that key, a step’s or a trigger’s, and only the others to another account', async () => {
    const refused = async (doc: unknown, inactive: string[], keys: string[]): Promise<DomainError> =>
      (await assertEnvSlotsCover(
        doc,
        staging,
        slots({ claude: 'c', slack: 's', gmail: 'g', asana: 'a' }, inactive, {}, [], keys),
      ).catch((e: unknown) => e)) as DomainError;

    const one = await refused(document, [], ['gmail']);
    expect(one.message).toBe(
      'Gmail refused the key of the account for staging, so "mail" can\'t run there. The owner of the Gmail key replaces it under Integrations.',
    );
    expect(one.details).toMatchObject({
      code: 'environment_slots_inactive',
      steps: [{ node_id: 'mail', reason: 'inactive_slot' }],
    });

    expect((await refused(document, ['slack'], ['gmail'])).message).toBe(
      'The Slack account for staging no longer works; Gmail refused the key of the account for staging, so "post" and "mail" can\'t run there. An owner or admin of the workspace picks an account of their own for Slack under Integrations → Environments. The owner of the Gmail key replaces it under Integrations.',
    );

    const watch = { ...node('watch', 'asana.new_task'), name: 'New task', metadata: { trigger: true } };
    const started = await refused({ nodes: [watch, ...document.nodes.slice(1)] }, [], ['asana']);
    expect(started.message).toBe(
      'Asana refused the key of the account for staging, so "New task" can\'t run there. The owner of the Asana key replaces it under Integrations.',
    );
  });

  it('refuses a slot whose account can’t serve its steps, saying why, apart from empty and inactive ones', async () => {
    const reminding = {
      nodes: [
        ...document.nodes,
        node('remind', 'slack.create_a_reminder', { text: 'x', time: 'in 5 minutes' }),
      ],
    };
    const err = await assertEnvSlotsCover(
      reminding,
      staging,
      slots({ claude: 'c', slack: 's', gmail: 'g' }, [], { gmail: 'slack' }),
    ).catch((e: unknown) => e);
    expect((err as DomainError).message).toBe(
      'The Gmail account for staging is for another app; the Slack account for staging uses its own credentials, and "remind" runs only on a one-click (managed) one, so "mail" and "remind" can\'t run there. An owner or admin of the workspace picks one of their own for each under Integrations → Environments.',
    );
    expect((err as DomainError).details).toMatchObject({
      code: 'environment_slots_unfit',
      apps: ['gmail', 'slack'],
      steps: [
        { node_id: 'mail', reason: 'wrong_app_slot' },
        { node_id: 'remind', reason: 'needs_managed_slot' },
      ],
    });

    const withEmpty = await assertEnvSlotsCover(
      document,
      staging,
      slots({ slack: 's', gmail: 'g' }, [], { gmail: 'slack' }),
    ).catch((e: unknown) => e);
    expect((withEmpty as DomainError).message).toMatch(
      /^staging has no Claude account yet; the Gmail account for staging is for another app, so /,
    );
  });

  describe("an app trigger's slot, which its activation listens as", () => {
    const covered = { claude: 'c', slack: 's', gmail: 'g' };
    const watching = (parameters: Record<string, unknown>, nodeType = 'asana.new_task') => ({
      nodes: [
        { ...node('watch', nodeType, parameters), name: 'New task', metadata: { trigger: true } },
        ...document.nodes.slice(1),
      ],
    });
    const refusal = async (doc: unknown, accounts: RunAsAccounts): Promise<DomainError> =>
      (await assertEnvSlotsCover(doc, staging, accounts).catch((e: unknown) => e)) as DomainError;

    it.each([
      ['names an account', { connectionId: 'a1' }],
      ['names none', {}],
    ])(
      'refuses a trigger that %s whose slot is empty, inactive or for another app, naming it',
      async (_, parameters) => {
        const empty = await refusal(watching(parameters), slots(covered));
        expect(empty.status).toBe(428);
        expect(empty.message).toBe(
          'staging has no Asana account yet, so "New task" can\'t run there. An owner or admin of the workspace picks one of their own under Integrations → Environments.',
        );
        expect(empty.details).toMatchObject({
          code: 'environment_slots_empty',
          apps: ['asana'],
          steps: [],
          triggers: [{ node_id: 'watch', node_name: 'New task', app: 'asana', reason: 'empty_slot' }],
        });

        const inactive = await refusal(watching(parameters), slots({ ...covered, asana: 'a' }, ['asana']));
        expect(inactive.message).toBe(
          'The Asana account for staging no longer works, so "New task" can\'t run there. An owner or admin of the workspace connects Asana again and picks that account under Integrations → Environments.',
        );
        expect(inactive.details).toMatchObject({
          code: 'environment_slots_inactive',
          triggers: [{ node_id: 'watch', reason: 'inactive_slot' }],
        });

        const wrongApp = await refusal(
          watching(parameters),
          slots({ ...covered, asana: 'a' }, [], { asana: 'slack' }),
        );
        expect(wrongApp.message).toBe(
          'The Asana account for staging is for another app, so "New task" can\'t run there. An owner or admin of the workspace picks an Asana account of their own under Integrations → Environments.',
        );
        expect(wrongApp.details).toMatchObject({
          code: 'environment_slots_unfit',
          triggers: [{ node_id: 'watch', reason: 'wrong_app_slot' }],
        });
      },
    );

    it('refuses triggers signing in on the SDK rail whose slots hold one-click accounts, naming each', async () => {
      const channel = {
        ...node('channel', 'slack.new_channel'),
        name: 'New channel',
        metadata: { trigger: true },
      };
      const doc = { nodes: [...watching({}).nodes, channel] };
      const err = await refusal(doc, slots({ ...covered, asana: 'a' }, [], {}, ['asana', 'slack']));
      expect(err.message).toBe(
        'The Asana and Slack accounts for staging are one-click (managed), and "New task" and "New channel" run only on ones that use their own credentials, so they can\'t run there. An owner or admin of the workspace picks one of their own for each under Integrations → Environments.',
      );
      expect(err.details).toMatchObject({
        code: 'environment_slots_unfit',
        steps: [],
        triggers: [
          { node_id: 'watch', reason: 'needs_own_credentials_slot' },
          { node_id: 'channel', reason: 'needs_own_credentials_slot' },
        ],
      });
    });

    it('names a trigger and the steps its slots refuse in one refusal, the trigger first', async () => {
      const err = await refusal(watching({}), slots({ slack: 's' }));
      expect(err.message).toBe(
        'staging has no Asana, Claude or Gmail account yet, so "New task", "think" and "mail" can\'t run there. An owner or admin of the workspace picks one of their own for each under Integrations → Environments.',
      );
      expect(err.details).toMatchObject({
        steps: [{ node_id: 'think' }, { node_id: 'mail' }],
        triggers: [{ node_id: 'watch' }],
      });
    });

    it('passes a trigger whose slot serves it, one signing in to nothing and a native one', async () => {
      await expect(
        assertEnvSlotsCover(watching({}), staging, slots({ ...covered, asana: 'a' })),
      ).resolves.toBeUndefined();
      await expect(
        assertEnvSlotsCover(watching({}, 'rss.new_item'), staging, slots(covered)),
      ).resolves.toBeUndefined();
      await expect(
        assertEnvSlotsCover(watching({}, 'orchestr:schedule'), staging, slots(covered)),
      ).resolves.toBeUndefined();
    });

    it('names as gaps the trigger and steps a promote refuses, and its refusal is the one thrown', async () => {
      const accounts = slots({ slack: 's' });
      const gaps = await envSlotGaps(watching({}), staging, accounts);
      expect(gaps.triggers.map((t) => t.node_id)).toEqual(['watch']);
      expect(gaps.steps.map((s) => s.node_id)).toEqual(['think', 'mail']);
      const thrown = await refusal(watching({}), accounts);
      const answered = slotGapsRefusal(gaps);
      expect(answered?.message).toBe(thrown.message);
      expect(answered?.status).toBe(428);
      expect(answered?.details).toEqual(thrown.details);
    });

    it('says them one app and reason at a time, each in the words of the refusal', async () => {
      const posts = Array.from({ length: 5 }, (_, i) => node(`post ${i + 1}`, 'slack.send_channel_message'));
      const many = { nodes: [...watching({}).nodes, ...posts] };
      const filled = { asana: 'a', slack: 's', gmail: 'g' };
      const accounts = slots(filled, ['asana'], { gmail: 'github' }, [], ['slack']);
      expect(accountGapsOf(await envSlotGaps(many, staging, accounts))).toEqual([
        {
          app: 'claude',
          reason: 'empty_slot',
          why: 'staging has no Claude account yet, so "think" can\'t run there.',
        },
        {
          app: 'gmail',
          reason: 'wrong_app_slot',
          why: 'The Gmail account for staging is for another app, so "mail" can\'t run there.',
        },
        {
          app: 'asana',
          reason: 'inactive_slot',
          why: 'The Asana account for staging no longer works, so "New task" can\'t run there.',
        },
        {
          app: 'slack',
          reason: 'inactive_slot',
          why: 'Slack refused the key of the account for staging, so "post", "post 1", "post 2" and 3 more can\'t run there.',
        },
      ]);
    });

    it('finds no gaps, and so no refusal, once every slot serves the trigger and steps', async () => {
      const gaps = await envSlotGaps(watching({}), staging, slots({ ...covered, asana: 'a' }));
      expect(gaps).toEqual({ triggers: [], steps: [], place: null });
      expect(slotGapsRefusal(gaps)).toBeNull();
      expect(accountGapsOf(gaps)).toEqual([]);
    });

    it('never holds a branch test to a trigger, which the test does not stand up', async () => {
      await expect(
        stepsRefusedIn(watching({ connectionId: 'a1' }), staging, slots(covered)),
      ).resolves.toEqual([]);
    });
  });

  it('passes once every slot the version needs is filled', async () => {
    await expect(
      assertEnvSlotsCover(document, staging, slots({ claude: 'c', slack: 's', gmail: 'g' })),
    ).resolves.toBeUndefined();
  });
});
