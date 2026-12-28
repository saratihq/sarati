import type { ListedTriggerInstance } from '../connections/composio.provider';
import type { ConnectionsService } from '../connections/connections.service';
import { RuntimeTriggerActivationEntity } from '../database/entities/runtime-trigger-activation.entity';
import { failedAt, WORKED } from './activation-fault';
import { afterFinding, ComposioPauseService } from './composio-pause.service';

const START = Date.parse('2026-12-24T09:00:00.000Z');
const at = (minutes: number): Date => new Date(START + minutes * 60_000);

const rowOf = (n: number, over: Partial<RuntimeTriggerActivationEntity> = {}) =>
  Object.assign(new RuntimeTriggerActivationEntity(), {
    id: `row-${n}`,
    workflowId: 'wf',
    environmentId: 'env',
    triggerNodeId: 'trigger',
    kind: 'composio_subscription',
    triggerType: 'slack.new_message',
    versionId: 'v1',
    props: { channel: 'C1' },
    connectionId: `connection-${n}`,
    connectionOwnerUserId: 'owner',
    composioTriggerInstanceId: `ti_${n}`,
    webhookUrl: null,
    keyRevision: 0,
    paused: false,
    held: false,
    lastPolledAt: null,
    updatedAt: at(-60),
    materialized: {
      kind: 'composio_subscription',
      triggerType: 'slack.new_message',
      versionId: 'v1',
      props: { channel: 'C1' },
      connection: { connectionId: `connection-${n}`, ownerUserId: 'owner' },
      paused: false,
      webhookUrl: null,
    },
    ...WORKED,
    ...over,
  });
const listedAs = (n: number, paused = true, account = `ca_${n}`): ListedTriggerInstance => ({
  id: `ti_${n}`,
  connectedAccountId: account,
  pause: paused ? { cause: 'connection_expired' } : null,
});

describe('what Composio’s list says of our triggers', () => {
  type State = 'active' | 'expired' | 'failed' | 'pending' | 'unreadable';
  let states: Map<string, State>;
  let recorded: Map<string, State>;
  let asked: string[];
  let pauses: ComposioPauseService;

  beforeEach(() => {
    states = new Map();
    recorded = new Map();
    asked = [];
    pauses = new ComposioPauseService({
      managedRef: (_owner: string, id: string) =>
        Promise.resolve(
          id === 'connection-gone'
            ? null
            : {
                id,
                authType: 'managed',
                status: recorded.get(id) ?? 'active',
                connectedAccountId: id.replace('connection-', 'ca_'),
              },
        ),
      test: (_owner: string, id: string) => {
        asked.push(id);
        const status = states.get(id) ?? 'active';
        if (status === 'unreadable') return Promise.reject(new Error('HTTP 503'));
        recorded.set(id, status);
        return Promise.resolve({ ok: status === 'active', status, message: '' });
      },
    } as unknown as ConnectionsService);
  });

  const look = async (
    listed: ListedTriggerInstance[],
    rows: RuntimeTriggerActivationEntity[],
    project = 'ours',
  ): Promise<Record<string, string>> => Object.fromEntries(await pauses.findings(project, listed, rows));

  it('is nothing of one it leaves out or of another install’s, for no question', async () => {
    expect(await look([listedAs(9), listedAs(1, false)], [rowOf(1), rowOf(2)])).toEqual({
      'row-1': 'running',
    });
    expect(asked).toEqual([]);
  });

  it('is that the account ended at once, and that it is still paused only from the second look on', async () => {
    states.set('connection-1', 'expired');
    const listed = [listedAs(1), listedAs(2)];
    const rows = [rowOf(1), rowOf(2)];
    expect(await look(listed, rows)).toEqual({ 'row-1': 'account_ended' });
    expect(await look(listed, rows)).toEqual({ 'row-1': 'account_ended', 'row-2': 'still_paused' });
    expect(asked).toEqual(['connection-1', 'connection-2', 'connection-2']);
  });

  it('asks once for the triggers of one account', async () => {
    states.set('connection-1', 'failed');
    const second = rowOf(2, { connectionId: 'connection-1' });
    expect(await look([listedAs(1), listedAs(2, true, 'ca_1')], [rowOf(1), second])).toEqual({
      'row-1': 'account_ended',
      'row-2': 'account_ended',
    });
    expect(asked).toEqual(['connection-1']);
  });

  it('is nothing while the account can’t be read, which neither starts the round over nor counts as one', async () => {
    const seen = () => look([listedAs(1)], [rowOf(1)]);
    states.set('connection-1', 'unreadable');
    expect([await seen(), await seen()]).toEqual([{}, {}]);
    states.delete('connection-1');
    expect(await seen()).toEqual({});
    states.set('connection-1', 'unreadable');
    expect(await seen()).toEqual({});
    states.delete('connection-1');
    expect(await seen()).toEqual({ 'row-1': 'still_paused' });
  });

  it('is nothing of an account that is gone, still being connected, or connected anew since', async () => {
    recorded.set('connection-2', 'pending');
    const gone = rowOf(1, { connectionId: 'connection-gone' });
    const listed = [listedAs(1), listedAs(2), listedAs(3, true, 'ca_before')];
    for (let round = 0; round < 3; round++)
      expect(await look(listed, [gone, rowOf(2), rowOf(3)])).toEqual({});
    expect(asked).toEqual([]);
  });

  it('gives a trigger that ran in between its round again, and keeps what it saw of each project apart', async () => {
    const paused = (project?: string) => look([listedAs(1)], [rowOf(1)], project);
    await paused();
    expect(await paused('theirs')).toEqual({});
    await look([listedAs(1, false)], [rowOf(1)]);
    expect(await paused()).toEqual({});
    expect(await paused()).toEqual({ 'row-1': 'still_paused' });
    expect(await paused('theirs')).toEqual({ 'row-1': 'still_paused' });
  });

  it('asks for no account once the service stops', async () => {
    const stopped = AbortSignal.abort();
    expect((await pauses.findings('ours', [listedAs(1)], [rowOf(1)], stopped)).size).toBe(0);
    expect(asked).toEqual([]);
  });
});

describe('what a trigger holds of its pause', () => {
  const SAID = 'Slack no longer sends events for this trigger, so it starts no runs.';
  const noted = afterFinding(rowOf(1), 'still_paused', at(0), false);

  it('is that no events come, or for an account that ended the sentence it is held with', () => {
    expect(noted).toMatchObject({ lastError: SAID, fault: { during: 'pause', cause: 'refused' } });
    const slot = failedAt(rowOf(1), { during: 'slot', cause: 'account', reason: 'gone' }, at(-30));
    expect(afterFinding(rowOf(1, { held: true, ...slot }), 'account_ended', at(0), true)).toMatchObject({
      lastError: 'gone',
      fault: { during: 'pause', cause: 'account', since: at(-30).toISOString() },
    });
  });

  it.each([
    ['it is known already', rowOf(1, { ...noted })],
    ['an event came since the list was read', rowOf(1, { lastPolledAt: at(1) })],
    ['it is still being set up', rowOf(1, { materialized: null })],
    ['it is set up with other settings than it has now', rowOf(1, { props: { channel: 'C2' } })],
    ['its slot holds it back', rowOf(1), true],
  ])('is left as it is when %s', (_, row, heldBack = false) => {
    expect(afterFinding(row, 'still_paused', at(0), heldBack)).toBeNull();
  });

  it('is nothing yet of an account that ended whose trigger isn’t held for it', () => {
    expect(afterFinding(rowOf(1), 'account_ended', at(0), false)).toBeNull();
  });

  it('is nothing once the list shows it running, and any other error stays', () => {
    expect(afterFinding(rowOf(1, { ...noted }), 'running', at(20), false)).toEqual(WORKED);
    const refused = failedAt(rowOf(1), { during: 'set_up', cause: 'refused', reason: 'HTTP 401' }, at(0));
    expect(afterFinding(rowOf(1, { ...refused }), 'running', at(20), false)).toBeNull();
  });
});
