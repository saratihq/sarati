import type { IREdge, WorkflowIR } from '../ir/models';

import {
  ApplyOpsError,
  applyOps,
  applyOpsDetailed,
  emptyIr,
  LAYOUT,
  triggerTypesIn,
  parseOp,
  type ComposeOp,
} from './apply-ops';
import type { UnreadListing } from '../triggers/trigger-catalog.service';

const ALLOWED = new Set([
  'orchestr:trigger',
  'orchestr:if',
  'orchestr:switch',
  'orchestr:loop',
  'orchestr:wait_for_event',
  'slack.send_channel_message',
  'sheets.insert_row',
  'http.send_request',
]);

function ops(...list: ComposeOp[]): ComposeOp[] {
  return list;
}

describe('applyOps', () => {
  it('builds the acceptance-scenario graph from a blank draft (trigger → if → slack/sheets)', () => {
    const ir = applyOps(
      null,
      ops(
        { op: 'add_node', node: { id: 'trigger', name: 'Form submitted', node_type: 'orchestr:trigger' } },
        {
          op: 'add_node',
          node: {
            id: 'check_amount',
            name: 'Amount > 500?',
            node_type: 'orchestr:if',
            parameters: { left: '{{trigger.amount}}', op: 'gt', right: '500' },
          },
        },
        {
          op: 'add_node',
          node: {
            id: 'notify_slack',
            node_type: 'slack.send_channel_message',
            parameters: { channel: '#finance', text: 'Large expense: {{trigger.amount}}' },
          },
        },
        {
          op: 'add_node',
          node: { id: 'log_to_sheet', node_type: 'sheets.insert_row', parameters: { values: {} } },
        },
        { op: 'connect', source_node_id: 'trigger', target_node_id: 'check_amount' },
        { op: 'connect', source_node_id: 'check_amount', target_node_id: 'notify_slack', source_port: 0 },
        { op: 'connect', source_node_id: 'check_amount', target_node_id: 'log_to_sheet', source_port: 1 },
      ),
      ALLOWED,
    );

    expect(ir.nodes.map((n) => n.id)).toEqual(['trigger', 'check_amount', 'notify_slack', 'log_to_sheet']);
    expect(ir.edges).toHaveLength(3);
    const elseEdge = ir.edges.find((e) => e.source_port === 1);
    expect(elseEdge?.target_node_id).toBe('log_to_sheet');
    expect(elseEdge?.id).toBe('e-check_amount-p1-log_to_sheet');

    // Layout: computed in code, chain flows left→right, else lane drops a row.
    const byId = new Map(ir.nodes.map((n) => [n.id, n]));
    expect(byId.get('trigger')!.position).toEqual({ x: LAYOUT.X0, y: LAYOUT.CENTER_Y });
    expect(byId.get('check_amount')!.position.x).toBe(LAYOUT.X0 + LAYOUT.X_PITCH);
    expect(byId.get('notify_slack')!.position.y).toBe(LAYOUT.CENTER_Y);
    expect(byId.get('log_to_sheet')!.position.y).toBe(LAYOUT.CENTER_Y + LAYOUT.Y_PITCH);
    expect(byId.get('notify_slack')!.position.x).toBe(byId.get('check_amount')!.position.x + LAYOUT.X_PITCH);
  });

  it('rejects a node_type outside the catalog allow-list (hallucination guard)', () => {
    expect(() =>
      applyOps(null, ops({ op: 'add_node', node: { id: 'x', node_type: 'slack.made_up_action' } }), ALLOWED),
    ).toThrow(/ops\[0\] add_node "x": unknown type "slack\.made_up_action"/);
  });

  it('rejects the whole batch atomically on the first invalid op', () => {
    const input = emptyIr();
    expect(() =>
      applyOps(
        input,
        ops(
          { op: 'add_node', node: { id: 'a', node_type: 'http.send_request' } },
          { op: 'connect', source_node_id: 'a', target_node_id: 'ghost' },
        ),
        ALLOWED,
      ),
    ).toThrow(/ops\[1\] connect: no node with id "ghost"/);
    expect(input.nodes).toHaveLength(0); // input document untouched
  });

  it('update_node shallow-merges parameters and renames; unknown id names the survivors', () => {
    const base = applyOps(
      null,
      ops({
        op: 'add_node',
        node: { id: 'a', node_type: 'http.send_request', parameters: { url: 'x', method: 'GET' } },
      }),
      ALLOWED,
    );
    const next = applyOps(
      base,
      ops({ op: 'update_node', node_id: 'a', name: 'Call API', parameters: { url: 'y' } }),
      ALLOWED,
    );
    expect(next.nodes[0]!.name).toBe('Call API');
    expect(next.nodes[0]!.parameters).toEqual({ url: 'y', method: 'GET' });

    expect(() => applyOps(base, ops({ op: 'update_node', node_id: 'nope' }), ALLOWED)).toThrow(
      /existing node ids: a/,
    );
  });

  describe('trigger re-typing (— the canvas is the only place a trigger is set)', () => {
    const OFFERED = new Set(['orchestr:trigger', 'orchestr:webhook', 'orchestr:schedule', 'gmail.new_email']);
    const TRIGGERS = (type: string): boolean => OFFERED.has(type);
    // The author gate's answer where Composio's part of the list can't be read: only an in-process type is decided.
    const UNREAD =
      (why: UnreadListing) =>
      (type: string): boolean | UnreadListing =>
        type.startsWith('orchestr:') ? OFFERED.has(type) : why;
    const withTrigger = () =>
      applyOps(
        null,
        ops({ op: 'add_node', node: { id: 'trigger', node_type: 'orchestr:trigger' } }),
        ALLOWED,
      );

    /**
     * An app trigger's type looks exactly like an action's, so the `metadata.trigger` marker is
     * the ONLY thing making the compiler + reconciler treat it as a trigger — without it the
     * trigger silently never registers.
     */
    it('stamps the trigger marker when add_node creates an APP trigger', () => {
      const ir = applyOps(
        null,
        ops({ op: 'add_node', node: { id: 'inbox', node_type: 'gmail.new_email' } }),
        new Set([...ALLOWED, 'gmail.new_email']),
        TRIGGERS,
      );
      expect(ir.nodes.find((n) => n.id === 'inbox')?.metadata).toEqual({ trigger: true });
    });

    it('adds every trigger the list offers as the start of a workflow, and no second one of any kind', () => {
      const added = (id: string, nodeType: string) =>
        ops({ op: 'add_node', node: { id, node_type: nodeType } });
      for (const type of ['orchestr:webhook', 'orchestr:schedule', 'gmail.new_email']) {
        const ir = applyOps(null, added('start', type), ALLOWED, TRIGGERS);
        expect(ir.nodes[0]).toMatchObject({
          node_type: type,
          metadata: type === 'gmail.new_email' ? { trigger: true } : {},
        });
        for (const second of ['orchestr:trigger', 'orchestr:webhook', 'gmail.new_email']) {
          expect(() => applyOps(ir, added('other', second), ALLOWED, TRIGGERS)).toThrow(
            'ops[0] add_node "other": the workflow already has a trigger node, "start"',
          );
        }
      }
    });

    it('refuses to add a type that is neither an action nor a trigger the list offers, a trigger it could not check included', () => {
      for (const offers of [TRIGGERS, UNREAD('no_composio_key'), UNREAD('listing_unavailable')]) {
        expect(() =>
          applyOps(
            null,
            ops({ op: 'add_node', node: { id: 'start', node_type: 'gmail.new_emial' } }),
            ALLOWED,
            offers,
          ),
        ).toThrow('ops[0] add_node "start": unknown type "gmail.new_emial" — search the catalog');
      }
    });

    it('does NOT stamp the marker on a plain action, nor on a native trigger kind', () => {
      const ir = applyOps(
        null,
        ops(
          { op: 'add_node', node: { id: 'post', node_type: 'slack.send_channel_message' } },
          { op: 'add_node', node: { id: 'trigger', node_type: 'orchestr:trigger' } },
        ),
        ALLOWED,
        TRIGGERS,
      );
      expect(ir.nodes.find((n) => n.id === 'post')?.metadata).toEqual({});
      expect(ir.nodes.find((n) => n.id === 'trigger')?.metadata).toEqual({});
    });

    it('re-types the trigger node to the native webhook kind (metadata marker stays clear)', () => {
      const next = applyOps(
        withTrigger(),
        ops({ op: 'update_node', node_id: 'trigger', node_type: 'orchestr:webhook' }),
        ALLOWED,
        TRIGGERS,
      );
      const trig = next.nodes.find((n) => n.id === 'trigger')!;
      expect(trig.node_type).toBe('orchestr:webhook');
      expect(trig.metadata?.trigger).toBeUndefined();
    });

    it('re-types to a schedule kind and takes the new params (old props do not ride along)', () => {
      const base = applyOps(
        null,
        ops({
          op: 'add_node',
          node: { id: 'trigger', node_type: 'orchestr:trigger', parameters: { stale: 1 } },
        }),
        ALLOWED,
      );
      const next = applyOps(
        base,
        ops({
          op: 'update_node',
          node_id: 'trigger',
          node_type: 'orchestr:schedule',
          parameters: { interval_minutes: 15 },
        }),
        ALLOWED,
        TRIGGERS,
      );
      const trig = next.nodes.find((n) => n.id === 'trigger')!;
      expect(trig.node_type).toBe('orchestr:schedule');
      expect(trig.parameters).toEqual({ interval_minutes: 15 });
    });

    it('re-types to an app trigger and sets the metadata.trigger marker', () => {
      const next = applyOps(
        withTrigger(),
        ops({ op: 'update_node', node_id: 'trigger', node_type: 'gmail.new_email' }),
        ALLOWED,
        TRIGGERS,
      );
      const trig = next.nodes.find((n) => n.id === 'trigger')!;
      expect(trig.node_type).toBe('gmail.new_email');
      expect(trig.metadata?.trigger).toBe(true);
    });

    it('rejects re-typing an ACTION node (only the trigger changes type)', () => {
      const base = applyOps(
        null,
        ops({ op: 'add_node', node: { id: 'slack', node_type: 'slack.send_channel_message' } }),
        ALLOWED,
      );
      expect(() =>
        applyOps(
          base,
          ops({ op: 'update_node', node_id: 'slack', node_type: 'orchestr:webhook' }),
          ALLOWED,
          TRIGGERS,
        ),
      ).toThrow(/only the trigger node can change its type/);
    });

    it('rejects an unknown trigger type with a catalog hint', () => {
      expect(() =>
        applyOps(
          withTrigger(),
          ops({ op: 'update_node', node_id: 'trigger', node_type: 'gmail.not_a_trigger' }),
          ALLOWED,
          TRIGGERS,
        ),
      ).toThrow(/is not a known trigger type/);
    });

    it("admits a well-formed app trigger it can't check, as the author gate does, saying why, and still refuses one naming no app", () => {
      for (const why of ['no_composio_key', 'listing_unavailable'] as const) {
        const { ir, applied } = applyOpsDetailed(
          withTrigger(),
          ops({ op: 'update_node', node_id: 'trigger', node_type: 'gmail.new_emial' }),
          ALLOWED,
          UNREAD(why),
        );
        const trig = ir.nodes.find((n) => n.id === 'trigger')!;
        expect(trig).toMatchObject({ node_type: 'gmail.new_emial', metadata: { trigger: true } });
        expect(applied[0]).toMatch(
          /^updated node "trigger": retyped to "gmail\.new_emial" \(parameters replaced\) — Node "trigger" is this workflow's trigger, "gmail\.new_emial", an app trigger only Composio can fire, and /,
        );
        expect(applied[0]).toContain(
          why === 'no_composio_key' ? 'has no Composio key' : 'could not be read just now',
        );
        for (const type of ['Acme.new_deal', 'orchestr.webhook', 'gmail.', 'orchestr:webhok']) {
          expect(() =>
            applyOps(
              withTrigger(),
              ops({ op: 'update_node', node_id: 'trigger', node_type: type }),
              ALLOWED,
              UNREAD(why),
            ),
          ).toThrow(`ops[0] update_node "trigger": "${type}" is not a known trigger type`);
        }
      }
    });

    it('marks an added app trigger only when the list offers it, never one it could not check', () => {
      const added = (offers: (type: string) => boolean | UnreadListing) =>
        applyOps(
          null,
          ops({ op: 'add_node', node: { id: 'inbox', node_type: 'gmail.new_email' } }),
          new Set([...ALLOWED, 'gmail.new_email']),
          offers,
        ).nodes[0]!.metadata;
      expect(added(TRIGGERS)).toEqual({ trigger: true });
      expect(added(UNREAD('listing_unavailable'))).toEqual({});
    });

    it('asks the trigger list about every type a batch sets and the trigger there is, and nothing else', () => {
      const draft = applyOps(
        null,
        ops({ op: 'add_node', node: { id: 'post', node_type: 'slack.send_channel_message' } }),
        ALLOWED,
      );
      draft.nodes.push({
        ...draft.nodes[0]!,
        id: 'inbox',
        node_type: 'gmail.new_label',
        metadata: { trigger: true },
      });
      expect(triggerTypesIn(draft, [])).toEqual(['gmail.new_label']);
      expect(
        triggerTypesIn(
          null,
          ops(
            { op: 'add_node', node: { id: 'post', node_type: 'slack.send_channel_message' } },
            { op: 'update_node', node_id: 'trigger', node_type: 'gmail.new_email' },
            { op: 'update_node', node_id: 'post', name: 'Post' },
            { op: 'connect', source_node_id: 'trigger', target_node_id: 'post' },
          ),
        ),
      ).toEqual(['slack.send_channel_message', 'gmail.new_email']);
    });
  });

  describe('disconnect — edge identity is the endpoint TUPLE, never the id (invariant #13)', () => {
    const node = (id: string) => ({
      id,
      name: id,
      node_type: 'http.send_request',
      type_version: 1,
      parameters: {},
      position: { x: 0, y: 0 },
      metadata: {},
    });
    const edge = (over: Partial<IREdge>): IREdge => ({
      id: 'e-a-b',
      source_node_id: 'a',
      source_port: 0,
      target_node_id: 'b',
      target_port: 0,
      port_type: 'main',
      ...over,
    });
    /**
     * The exact hazard: a document written by the canvas gives a main and an error edge between the
     * SAME pair the SAME id, so removing by id would take both lanes out.
     */
    const sharedId = (): WorkflowIR => ({
      ...emptyIr('Shared ids'),
      nodes: [node('a'), node('b')],
      edges: [edge({}), edge({ port_type: 'error' })],
    });

    it('removes ONLY the named lane, leaving the same-id edge on the other lane', () => {
      const next = applyOps(
        sharedId(),
        ops({ op: 'disconnect', source_node_id: 'a', target_node_id: 'b' }),
        ALLOWED,
      );
      expect(next.edges).toHaveLength(1);
      expect(next.edges[0]).toMatchObject({ id: 'e-a-b', port_type: 'error' });
    });

    it('removes the ERROR lane when asked, leaving the main edge that shares its id', () => {
      const next = applyOps(
        sharedId(),
        ops({ op: 'disconnect', source_node_id: 'a', target_node_id: 'b', port_type: 'error' }),
        ALLOWED,
      );
      expect(next.edges.map((e) => e.port_type)).toEqual(['main']);
    });

    it("distinguishes an IF's then and else lanes by source_port", () => {
      const base: WorkflowIR = {
        ...emptyIr('Ports'),
        nodes: [node('a'), node('b')],
        edges: [edge({}), edge({ id: 'e-a-p1-b', source_port: 1 })],
      };
      const next = applyOps(
        base,
        ops({ op: 'disconnect', source_node_id: 'a', target_node_id: 'b', source_port: 1 }),
        ALLOWED,
      );
      expect(next.edges.map((e) => e.source_port)).toEqual([0]);
    });

    it('rewires without churning node identity: disconnect + connect keeps the node and its params', () => {
      const base = applyOps(
        null,
        ops(
          { op: 'add_node', node: { id: 'a', node_type: 'http.send_request' } },
          { op: 'add_node', node: { id: 'b', node_type: 'http.send_request', parameters: { url: 'keep' } } },
          { op: 'add_node', node: { id: 'c', node_type: 'http.send_request' } },
          { op: 'connect', source_node_id: 'a', target_node_id: 'b' },
        ),
        ALLOWED,
      );
      const next = applyOps(
        base,
        ops(
          { op: 'disconnect', source_node_id: 'a', target_node_id: 'b' },
          { op: 'connect', source_node_id: 'a', target_node_id: 'c' },
          { op: 'connect', source_node_id: 'c', target_node_id: 'b' },
        ),
        ALLOWED,
      );
      expect(next.nodes.find((n) => n.id === 'b')?.parameters).toEqual({ url: 'keep' });
      expect(next.edges.map((e) => `${e.source_node_id}->${e.target_node_id}`)).toEqual(['a->c', 'c->b']);
    });

    it('refuses a miss and lists the edges that DO exist, so the agent can name the right lane', () => {
      expect(() =>
        applyOps(
          sharedId(),
          ops({ op: 'disconnect', source_node_id: 'a', target_node_id: 'b', port_type: 'tool' }),
          ALLOWED,
        ),
      ).toThrow(
        /ops\[0\] disconnect: no edge matching tool "a"\[0\] → "b"\[0\].*Existing edges: main "a"\[0\] → "b"\[0\], error "a"\[0\] → "b"\[0\]/s,
      );
    });
  });

  describe('unset_parameters — the inverse of update_node.parameters', () => {
    const withParams = () =>
      applyOps(
        null,
        ops({
          op: 'add_node',
          node: { id: 'a', node_type: 'http.send_request', parameters: { url: 'x', method: 'GET' } },
        }),
        ALLOWED,
      );

    it('removes exactly the named keys and leaves the rest', () => {
      const next = applyOps(
        withParams(),
        ops({ op: 'unset_parameters', node_id: 'a', keys: ['url'] }),
        ALLOWED,
      );
      expect(next.nodes[0]!.parameters).toEqual({ method: 'GET' });
    });

    it('reports an already-absent key instead of failing the batch', () => {
      const { applied } = applyOpsDetailed(
        withParams(),
        ops({ op: 'unset_parameters', node_id: 'a', keys: ['url', 'nope'] }),
        ALLOWED,
      );
      expect(applied[0]).toBe('cleared parameters on "a": url; already unset: nope');
    });

    it('names the survivors when the node does not exist', () => {
      expect(() =>
        applyOps(withParams(), ops({ op: 'unset_parameters', node_id: 'ghost', keys: ['url'] }), ALLOWED),
      ).toThrow(/ops\[0\] unset_parameters: no node with id "ghost" — existing node ids: a/);
    });
  });

  describe('ids a run fills in itself', () => {
    const TYPES = new Set([...ALLOWED, 'orchestr:loop']);
    const loop = (id: string, parameters: Record<string, unknown> = {}): ComposeOp => ({
      op: 'add_node',
      node: { id, node_type: 'orchestr:loop', parameters },
    });
    const step = (id: string): ComposeOp => ({
      op: 'add_node',
      node: { id, node_type: 'http.send_request' },
    });
    const apply =
      (...list: ComposeOp[]) =>
      () =>
        applyOps(null, list, TYPES);

    it('refuses a step the id "trigger", and lets the trigger have it', () => {
      expect(apply(step('trigger'))).toThrow(
        'ops[0] add_node: a step can\'t have the id "trigger", the name a run keeps the trigger\'s data under — pick another id',
      );
      expect(apply({ op: 'add_node', node: { id: 'trigger', node_type: 'orchestr:trigger' } })).not.toThrow();
    });

    it.each([
      ['item', {}],
      ['itemIndex', {}],
      ['row', { item_var: 'row' }],
      ['loopRound', { mode: 'while' }],
      ['loopPrev', { mode: 'while' }],
    ])('refuses a step the id "%s" that a loop of the draft fills in', (id, parameters) => {
      expect(apply(loop('each', parameters), step(id))).toThrow(
        `ops[1] add_node: a step can't have the id "${id}", a name the loop "each" fills in itself — pick another id`,
      );
    });

    it('lets a step have the names only the other kind of loop fills in', () => {
      expect(apply(loop('each'), step('loopRound'), step('row'))).not.toThrow();
      expect(apply(loop('each', { mode: 'while' }), step('item'))).not.toThrow();
    });

    it('refuses a loop whose item would be called like a step, however the name comes about', () => {
      const taken = (op: string, name: string) =>
        `${op} "each": the loop would fill in "${name}" for its steps, which is the id of a node already — set "item_var" to another name`;
      expect(apply(step('item'), loop('each'))).toThrow(taken('add_node', 'item'));
      const row = loop('each', { item_var: 'row' });
      expect(
        apply(step('orderIndex'), row, {
          op: 'update_node',
          node_id: 'each',
          parameters: { item_var: 'order' },
        }),
      ).toThrow(taken('update_node', 'orderIndex'));
      expect(
        apply(step('item'), row, { op: 'unset_parameters', node_id: 'each', keys: ['item_var'] }),
      ).toThrow(taken('unset_parameters', 'item'));
      expect(
        apply(step('loopPrev'), row, { op: 'update_node', node_id: 'each', parameters: { mode: 'while' } }),
      ).toThrow(
        '"loopPrev" for its steps, which is the id of a node already — remove that node and add it again',
      );
    });

    it('leaves a draft that has such a step already editable', () => {
      const saved = applyOps(null, ops(loop('each', { item_var: 'row' }), step('item')), TYPES);
      saved.nodes[0]!.parameters = {};
      const edited = applyOps(
        saved,
        ops({ op: 'update_node', node_id: 'each', parameters: { items: '{{trigger.rows}}' } }),
        TYPES,
      );
      expect(edited.nodes[0]!.parameters).toEqual({ items: '{{trigger.rows}}' });
    });
  });

  describe('set_meta — names the DOCUMENT, not the workflow row', () => {
    it('sets name and description, and says the workflow itself is untouched', () => {
      const { ir, applied } = applyOpsDetailed(
        emptyIr('Old'),
        ops({ op: 'set_meta', name: '  Expense triage  ', description: 'Routes big expenses' }),
        ALLOWED,
      );
      expect(ir.name).toBe('Expense triage');
      expect(ir.description).toBe('Routes big expenses');
      expect(applied[0]).toMatch(/NOT the workflow itself/);
    });

    it('refuses a blank name rather than minting an unnamed document', () => {
      expect(() => applyOps(emptyIr(), ops({ op: 'set_meta', name: '   ' }), ALLOWED)).toThrow(
        /ops\[0\] set_meta: name must not be blank/,
      );
    });
  });

  it('applyOpsDetailed returns one line per op, in op order', () => {
    const { applied } = applyOpsDetailed(
      null,
      ops(
        { op: 'add_node', node: { id: 'a', node_type: 'http.send_request' } },
        { op: 'add_node', node: { id: 'b', node_type: 'http.send_request' } },
        { op: 'connect', source_node_id: 'a', target_node_id: 'b' },
        { op: 'remove_node', node_id: 'b' },
      ),
      ALLOWED,
    );
    expect(applied).toEqual([
      'added node "a" (http.send_request)',
      'added node "b" (http.send_request)',
      'connected main "a"[0] → "b"[0]',
      'removed node "b" and 1 edge(s) touching it',
    ]);
  });

  it('lays out a node that arrived without coordinates (a document lifted from a read projection)', () => {
    const partial = {
      ...emptyIr('Lifted'),
      nodes: [
        {
          id: 'trigger',
          name: 'Trigger',
          node_type: 'orchestr:trigger',
          type_version: 1,
          parameters: {},
          metadata: {},
        },
      ],
      edges: [],
    } as unknown as WorkflowIR;
    const next = applyOps(
      partial,
      ops(
        { op: 'add_node', node: { id: 'step', node_type: 'http.send_request' } },
        { op: 'connect', source_node_id: 'trigger', target_node_id: 'step' },
      ),
      ALLOWED,
    );
    const byId = new Map(next.nodes.map((n) => [n.id, n]));
    expect(byId.get('trigger')!.position).toEqual({ x: LAYOUT.X0, y: LAYOUT.CENTER_Y });
    expect(byId.get('step')!.position).toEqual({ x: LAYOUT.X0 + LAYOUT.X_PITCH, y: LAYOUT.CENTER_Y });
  });

  it('remove_node drops the node and every touching edge', () => {
    const base = applyOps(
      null,
      ops(
        { op: 'add_node', node: { id: 'a', node_type: 'http.send_request' } },
        { op: 'add_node', node: { id: 'b', node_type: 'http.send_request' } },
        { op: 'connect', source_node_id: 'a', target_node_id: 'b' },
      ),
      ALLOWED,
    );
    const next = applyOps(base, ops({ op: 'remove_node', node_id: 'b' }), ALLOWED);
    expect(next.nodes.map((n) => n.id)).toEqual(['a']);
    expect(next.edges).toHaveLength(0);
  });

  describe('tool edges (invariant #14) — the agent tools handle', () => {
    // An allow-list with an agent, a control node, and action targets to bind.
    const AGENT_ALLOWED = new Set([
      'orchestr:trigger',
      'orchestr:agent',
      'orchestr:loop',
      'slack.send_channel_message',
      'http.send_request',
    ]);

    const withAgentAnd = (...adds: ComposeOp[]) =>
      applyOps(
        null,
        ops(
          { op: 'add_node', node: { id: 'agent', node_type: 'orchestr:agent' } },
          { op: 'add_node', node: { id: 'notify', node_type: 'slack.send_channel_message' } },
          ...adds,
        ),
        AGENT_ALLOWED,
      );

    it('binds an action to the agent as a tool via a port_type:"tool" edge (distinct id + lane)', () => {
      const ir = withAgentAnd({
        op: 'connect',
        source_node_id: 'agent',
        target_node_id: 'notify',
        port_type: 'tool',
      });
      expect(ir.edges).toHaveLength(1);
      const edge = ir.edges[0]!;
      expect(edge.port_type).toBe('tool');
      expect(edge.source_port).toBe(0);
      expect(edge.id).toBe('e-agent-tool-notify'); // lane-tagged id — never collides with a main edge
    });

    it('a tool edge and a main edge between the same pair coexist (distinct lanes)', () => {
      const ir = withAgentAnd(
        { op: 'connect', source_node_id: 'agent', target_node_id: 'notify', port_type: 'tool' },
        { op: 'connect', source_node_id: 'agent', target_node_id: 'notify' },
      );
      expect(ir.edges.map((e) => e.port_type).sort()).toEqual(['main', 'tool']);
    });

    it('the tool edge is idempotent per (source, target, lane)', () => {
      const ir = withAgentAnd(
        { op: 'connect', source_node_id: 'agent', target_node_id: 'notify', port_type: 'tool' },
        { op: 'connect', source_node_id: 'agent', target_node_id: 'notify', port_type: 'tool' },
      );
      expect(ir.edges).toHaveLength(1);
    });

    it('binds an orchestr:call_workflow (sub-workflow) to the agent as a tool (feature A)', () => {
      // A sub-workflow is a first-class agent tool, so isToolEligibleTarget
      // must accept call_workflow.
      const ir = applyOps(
        null,
        ops(
          { op: 'add_node', node: { id: 'agent', node_type: 'orchestr:agent' } },
          {
            op: 'add_node',
            node: { id: 'sub', node_type: 'orchestr:call_workflow', parameters: { workflow_id: 'wf-abc' } },
          },
          { op: 'connect', source_node_id: 'agent', target_node_id: 'sub', port_type: 'tool' },
        ),
        new Set([...AGENT_ALLOWED, 'orchestr:call_workflow']),
      );
      const edge = ir.edges.find((e) => e.port_type === 'tool')!;
      expect(edge.target_node_id).toBe('sub');
      expect(edge.id).toBe('e-agent-tool-sub');
    });

    it('REJECTS a tool edge onto a trigger (not an action the agent can call)', () => {
      expect(() =>
        applyOps(
          null,
          ops(
            { op: 'add_node', node: { id: 'trigger', node_type: 'orchestr:trigger' } },
            { op: 'add_node', node: { id: 'agent', node_type: 'orchestr:agent' } },
            { op: 'connect', source_node_id: 'agent', target_node_id: 'trigger', port_type: 'tool' },
          ),
          AGENT_ALLOWED,
        ),
      ).toThrow(/tool edge's target must be an action.*isn't tool-eligible/);
    });

    it('REJECTS a tool edge onto a control/logic node (loop)', () => {
      expect(() =>
        applyOps(
          null,
          ops(
            { op: 'add_node', node: { id: 'agent', node_type: 'orchestr:agent' } },
            { op: 'add_node', node: { id: 'lp', node_type: 'orchestr:loop' } },
            { op: 'connect', source_node_id: 'agent', target_node_id: 'lp', port_type: 'tool' },
          ),
          AGENT_ALLOWED,
        ),
      ).toThrow(/tool edge's target must be an action/);
    });

    it("REJECTS a tool edge onto another agent (an agent can't be another agent's tool)", () => {
      expect(() =>
        applyOps(
          null,
          ops(
            { op: 'add_node', node: { id: 'agent', node_type: 'orchestr:agent' } },
            { op: 'add_node', node: { id: 'agent2', node_type: 'orchestr:agent' } },
            { op: 'connect', source_node_id: 'agent', target_node_id: 'agent2', port_type: 'tool' },
          ),
          AGENT_ALLOWED,
        ),
      ).toThrow(/tool edge's target must be an action/);
    });

    it.each(['orchestr:trigger', 'http.send_request'])(
      'REJECTS a tool edge from %s, which is no agent, and still takes a saved one away',
      (type) => {
        const pair = applyOps(
          null,
          ops(
            { op: 'add_node', node: { id: 'from', node_type: type } },
            { op: 'add_node', node: { id: 'notify', node_type: 'slack.send_channel_message' } },
          ),
          new Set([...AGENT_ALLOWED, type]),
        );
        const wire = { source_node_id: 'from', target_node_id: 'notify', port_type: 'tool' as const };
        expect(() => applyOps(pair, ops({ op: 'connect', ...wire }), AGENT_ALLOWED)).toThrow(
          `connect: only an agent has tools — "from" (${type}) is not an orchestr:agent; start the tool edge from one, or leave port_type out to run "notify" after it`,
        );
        const saved = { ...pair, edges: [{ id: 'e', source_port: 0, target_port: 0, ...wire }] };
        expect(applyOps(saved, ops({ op: 'disconnect', ...wire }), AGENT_ALLOWED).edges).toEqual([]);
      },
    );

    // Tool-eligibility keys off the EXACT orchestr:* control type, never a substring: an app
    // action merely CONTAINING "if"/"set"/"merge"/"code" is still an action the agent can call.
    const bindsAsTool = (targetType: string) =>
      applyOps(
        null,
        ops(
          { op: 'add_node', node: { id: 'agent', node_type: 'orchestr:agent' } },
          { op: 'add_node', node: { id: 'tgt', node_type: targetType } },
          { op: 'connect', source_node_id: 'agent', target_node_id: 'tgt', port_type: 'tool' },
        ),
        new Set(['orchestr:agent', targetType]),
      ).edges.find((e) => e.port_type === 'tool');

    it.each([
      'shopify.create_product', // contains "if" (shopIFy) — was wrongly "logic"
      'spotify.start_playback', // contains "if" (spotIFy) — was wrongly "logic"
      'slack.set_topic', // contains "set" — was wrongly "transform"
      'github.merge_pull_request', // contains "merge" — was wrongly "logic"
    ])('binds app action %s as a tool (exact-match category, not substring)', (type) => {
      const edge = bindsAsTool(type);
      expect(edge?.target_node_id).toBe('tgt');
      expect(edge?.id).toBe('e-agent-tool-tgt');
    });

    it.each(['orchestr:if', 'orchestr:switch', 'orchestr:loop', 'orchestr:code'])(
      'still REJECTS the genuine control type %s as a tool target',
      (type) => {
        expect(() =>
          applyOps(
            null,
            ops(
              { op: 'add_node', node: { id: 'agent', node_type: 'orchestr:agent' } },
              { op: 'add_node', node: { id: 'ctl', node_type: type } },
              { op: 'connect', source_node_id: 'agent', target_node_id: 'ctl', port_type: 'tool' },
            ),
            new Set(['orchestr:agent', type]),
          ),
        ).toThrow(/tool edge's target must be an action/);
      },
    );

    it('REJECTS a non-zero source_port on a tool edge (a single handle)', () => {
      expect(() =>
        withAgentAnd({
          op: 'connect',
          source_node_id: 'agent',
          target_node_id: 'notify',
          port_type: 'tool',
          source_port: 1,
        }),
      ).toThrow(/a tool edge leaves a single handle/);
    });

    it('an error edge carries the error lane in its id', () => {
      const ir = withAgentAnd({
        op: 'connect',
        source_node_id: 'notify',
        target_node_id: 'agent',
        port_type: 'error',
      });
      const edge = ir.edges.find((e) => e.port_type === 'error')!;
      expect(edge.id).toBe('e-notify-err-agent');
      expect(edge.source_port).toBe(0);
    });
  });

  it('connect is idempotent', () => {
    const base = applyOps(
      null,
      ops(
        { op: 'add_node', node: { id: 'a', node_type: 'http.send_request' } },
        { op: 'add_node', node: { id: 'b', node_type: 'http.send_request' } },
        { op: 'connect', source_node_id: 'a', target_node_id: 'b' },
        { op: 'connect', source_node_id: 'a', target_node_id: 'b' },
      ),
      ALLOWED,
    );
    expect(base.edges).toHaveLength(1);
  });

  describe('the outputs of a step', () => {
    const when = (right: string) => ({ left: '{{trigger.kind}}', op: 'eq', right });
    const add = (id: string, nodeType: string, parameters = {}): ComposeOp => ({
      op: 'add_node',
      node: { id, name: id[0]!.toUpperCase() + id.slice(1), node_type: nodeType, parameters },
    });
    const wire = (port: number, target = 'sales'): ComposeOp => ({
      op: 'connect',
      source_node_id: 'route',
      target_node_id: target,
      source_port: port,
    });
    const step = (type: string, parameters = {}) =>
      applyOps(null, ops(add('route', type, parameters), add('sales', 'http.send_request')), ALLOWED);
    const taken = (ir: WorkflowIR): number[] =>
      [-1, 0, 0.5, 1, 2, 3, 4].filter((port) => {
        try {
          return applyOps(ir, ops(wire(port)), ALLOWED).edges[0]!.source_port === port;
        } catch (err) {
          expect(err).toBeInstanceOf(ApplyOpsError);
          return false;
        }
      });
    const refusal = (ir: WorkflowIR, port: number): string => {
      try {
        applyOps(ir, ops(wire(port)), ALLOWED);
      } catch (err) {
        return (err as Error).message;
      }
      return 'accepted';
    };
    const cases = (...kinds: string[]) => ({ cases: kinds.map(when) });

    it('connect accepts those the step has, and names them when it refuses', () => {
      const two = step('orchestr:switch', cases('a', 'b'));
      expect(taken(two)).toEqual([0, 1, 2]);
      expect(refusal(two, 3)).toBe(
        'ops[0] connect: no output 3 on "route" — "Route" has outputs 0 to 2: case 0, case 1, default',
      );
      expect(taken(step('orchestr:switch', cases('a', 'b', 'c')))).toEqual([0, 1, 2, 3]);
      expect(refusal(step('orchestr:switch', cases('a', 'b', 'c', 'd')), 5)).toContain(
        '"Route" has outputs 0 to 4: case 0 to case 3, default',
      );
      const branch = step('orchestr:if', when('a'));
      expect(taken(branch)).toEqual([0, 1]);
      expect(refusal(branch, 2)).toContain('"Route" has outputs 0 to 1: then, else');
      const loop = step('orchestr:loop');
      expect(taken(loop)).toEqual([0, 1]);
      expect(refusal(loop, 2)).toContain('"Route" has outputs 0 to 1: body, after');
    });

    it('connect still takes output 1 of a step with one, which a run follows', () => {
      const plain = step('http.send_request');
      expect(taken(plain)).toEqual([0, 1]);
      expect(refusal(plain, 2)).toBe('ops[0] connect: no output 2 on "route" — "Route" has one output, 0');
    });

    it('connect asks for the cases of a Switch that has none before it wires them', () => {
      const bare = step('orchestr:switch');
      expect(taken(bare)).toEqual([0]);
      expect(refusal(bare, 1)).toContain(
        '"Route" has one output, 0: default. Give it its "cases" before you wire them',
      );
    });

    describe('when a Switch gets another number of cases', () => {
      const routed = (ports: [number, string][], ...kinds: string[]) => {
        const targets = [...new Set(ports.map(([, target]) => target))];
        return applyOps(
          null,
          ops(
            add('route', 'orchestr:switch', cases(...kinds)),
            ...targets.map((id) => add(id, 'http.send_request')),
            ...ports.map(([port, target]) => wire(port, target)),
          ),
          ALLOWED,
        );
      };
      const said = (ir: WorkflowIR, op: ComposeOp) => {
        const { ir: next, applied } = applyOpsDetailed(ir, ops(op), ALLOWED);
        expect(next.edges).toEqual(ir.edges);
        return applied[0];
      };
      const change = (...kinds: string[]): ComposeOp => ({
        op: 'update_node',
        node_id: 'route',
        parameters: cases(...kinds),
      });
      const four: [number, string][] = [
        [0, 'ana'],
        [1, 'ben'],
        [2, 'cleo'],
        [3, 'rest'],
      ];

      it('the answer says where the default went and whose the old one is, and moves no wire', () => {
        const ir = routed(
          [
            [0, 'ana'],
            [2, 'rest'],
          ],
          'a',
          'b',
        );
        expect(said(ir, change('a', 'b', 'c'))).toBe(
          'updated node "route": set parameters cases. The default is now output 3; the wire from output 2 to "Rest" now belongs to case 2.',
        );
      });

      it('the answer names the outputs that are gone', () => {
        expect(said(routed(four, 'a', 'b', 'c'), change('a'))).toBe(
          'updated node "route": set parameters cases. The default is now output 1; the wire from output 1 to "Ben" now belongs to the default; the wires from outputs 2 and 3 lead nowhere now.',
        );
        expect(said(routed(four, 'a', 'b', 'c'), change('a', 'b'))).toContain(
          '; the wire from output 3 leads nowhere now.',
        );
      });

      it('the answer names the wires another condition decides on now, as when a case before them goes', () => {
        expect(said(routed(four, 'a', 'b', 'c'), change('b', 'c'))).toBe(
          'updated node "route": set parameters cases. The default is now output 2; the wire from output 0 to "Ana" now follows another condition; the wire from output 1 to "Ben" now follows another condition; the wire from output 2 to "Cleo" now belongs to the default; the wire from output 3 leads nowhere now.',
        );
      });

      it('the answer names every step an output leads to, and speaks of them as several', () => {
        const ir = routed(
          [
            [1, 'ana'],
            [1, 'ben'],
          ],
          'a',
        );
        expect(said(ir, change('a', 'b'))).toContain(
          'the wires from output 1 to "Ana" and "Ben" now belong to case 1',
        );
        const back = routed(
          [
            [2, 'ana'],
            [2, 'ben'],
          ],
          'a',
          'b',
        );
        expect(said(back, change('a'))).toContain('the wires from output 2 lead nowhere now');
      });

      it('the answer to clearing the cases says it too', () => {
        const cleared: ComposeOp = { op: 'unset_parameters', node_id: 'route', keys: ['cases'] };
        expect(said(routed(four, 'a', 'b', 'c'), cleared)).toBe(
          'cleared parameters on "route": cases. The default is now output 0; the wire from output 0 to "Ana" now belongs to the default; the wires from outputs 1, 2 and 3 lead nowhere now.',
        );
      });

      it('nothing more is said with as many cases as before, or of any other step', () => {
        const plain = 'updated node "route": set parameters cases';
        expect(said(routed(four, 'a', 'b', 'c'), change('x', 'y', 'z'))).toBe(plain);
        expect(said(step('http.send_request'), change('a', 'b'))).toBe(plain);
      });

      it('leaves out the wires of its error output and of other steps', () => {
        const ir = routed([[1, 'ana']], 'a');
        const [edge] = ir.edges as [IREdge];
        const others = [
          { ...edge, id: 'x', port_type: 'error' },
          { ...edge, id: 'y', source_node_id: 'ana', target_node_id: 'route' },
        ];
        expect(said({ ...ir, edges: others }, change('a', 'b'))).toBe(
          'updated node "route": set parameters cases. The default is now output 2.',
        );
      });
    });
  });

  it('refuses duplicate node ids and a second trigger', () => {
    const base = applyOps(
      null,
      ops({ op: 'add_node', node: { id: 'trigger', node_type: 'orchestr:trigger' } }),
      ALLOWED,
    );
    expect(() =>
      applyOps(
        base,
        ops({ op: 'add_node', node: { id: 'trigger', node_type: 'http.send_request' } }),
        ALLOWED,
      ),
    ).toThrow(/already exists/);
    expect(() =>
      applyOps(base, ops({ op: 'add_node', node: { id: 't2', node_type: 'orchestr:trigger' } }), ALLOWED),
    ).toThrow(/already has a trigger node/);
  });

  it('pre-existing nodes keep their positions; new nodes land downstream of their anchor', () => {
    const existing: WorkflowIR = {
      ...emptyIr('Existing'),
      nodes: [
        {
          id: 'trigger',
          name: 'Trigger',
          node_type: 'orchestr:trigger',
          type_version: 1,
          parameters: {},
          position: { x: 42, y: 777 }, // user-dragged — must survive
          metadata: {},
        },
      ],
    };
    const next = applyOps(
      existing,
      ops(
        { op: 'add_node', node: { id: 'step', node_type: 'http.send_request' } },
        { op: 'connect', source_node_id: 'trigger', target_node_id: 'step' },
      ),
      ALLOWED,
    );
    const byId = new Map(next.nodes.map((n) => [n.id, n]));
    expect(byId.get('trigger')!.position).toEqual({ x: 42, y: 777 });
    expect(byId.get('step')!.position).toEqual({ x: 42 + LAYOUT.X_PITCH, y: 777 });
  });

  it('collision on a layout slot bumps the new node down a lane', () => {
    const base = applyOps(
      null,
      ops(
        { op: 'add_node', node: { id: 'a', node_type: 'http.send_request' } },
        { op: 'add_node', node: { id: 'b', node_type: 'http.send_request' } },
        { op: 'connect', source_node_id: 'a', target_node_id: 'b' },
      ),
      ALLOWED,
    );
    const next = applyOps(
      base,
      ops(
        { op: 'add_node', node: { id: 'c', node_type: 'http.send_request' } },
        { op: 'connect', source_node_id: 'a', target_node_id: 'c' },
      ),
      ALLOWED,
    );
    const byId = new Map(next.nodes.map((n) => [n.id, n]));
    expect(byId.get('c')!.position.x).toBe(byId.get('b')!.position.x);
    expect(byId.get('c')!.position.y).toBe(byId.get('b')!.position.y + LAYOUT.Y_PITCH);
  });
});

describe('parseOp', () => {
  it('parses every op kind', () => {
    expect(parseOp({ op: 'add_node', node: { id: 'a', node_type: 'x.y' } }, 0)).toEqual({
      op: 'add_node',
      node: { id: 'a', node_type: 'x.y' },
    });
    expect(parseOp({ op: 'connect', source_node_id: 'a', target_node_id: 'b', source_port: 1 }, 0)).toEqual({
      op: 'connect',
      source_node_id: 'a',
      target_node_id: 'b',
      source_port: 1,
    });
    expect(
      parseOp({ op: 'connect', source_node_id: 'a', target_node_id: 'b', port_type: 'tool' }, 0),
    ).toEqual({ op: 'connect', source_node_id: 'a', target_node_id: 'b', port_type: 'tool' });
    expect(parseOp({ op: 'remove_node', node_id: 'a' }, 0)).toEqual({ op: 'remove_node', node_id: 'a' });
  });

  it('parses the rewire/clear/rename ops', () => {
    expect(
      parseOp(
        { op: 'disconnect', source_node_id: 'a', target_node_id: 'b', port_type: 'error', target_port: 1 },
        0,
      ),
    ).toEqual({
      op: 'disconnect',
      source_node_id: 'a',
      target_node_id: 'b',
      port_type: 'error',
      target_port: 1,
    });
    expect(parseOp({ op: 'unset_parameters', node_id: 'a', keys: ['url'] }, 0)).toEqual({
      op: 'unset_parameters',
      node_id: 'a',
      keys: ['url'],
    });
    expect(parseOp({ op: 'set_meta', name: 'Flow' }, 0)).toEqual({ op: 'set_meta', name: 'Flow' });
  });

  it('rejects an unknown port_type on either edge op', () => {
    expect(() =>
      parseOp({ op: 'connect', source_node_id: 'a', target_node_id: 'b', port_type: 'sideways' }, 3),
    ).toThrow(/ops\[3\] connect: port_type must be one of "main", "tool", or "error"/);
    expect(() =>
      parseOp({ op: 'disconnect', source_node_id: 'a', target_node_id: 'b', port_type: 'sideways' }, 3),
    ).toThrow(/ops\[3\] disconnect: port_type must be one of "main", "tool", or "error"/);
  });

  it('rejects malformed rewire/clear/rename ops by field', () => {
    expect(() => parseOp({ op: 'disconnect', target_node_id: 'b' }, 1)).toThrow(
      /ops\[1\] disconnect: source_node_id/,
    );
    expect(() => parseOp({ op: 'unset_parameters', node_id: 'a', keys: [] }, 2)).toThrow(
      /ops\[2\] unset_parameters: keys must be a non-empty array/,
    );
    expect(() => parseOp({ op: 'unset_parameters', node_id: 'a', keys: ['ok', 7] }, 2)).toThrow(
      /ops\[2\] unset_parameters: every entry in keys/,
    );
    expect(() => parseOp({ op: 'set_meta' }, 4)).toThrow(/ops\[4\] set_meta: pass name and\/or description/);
  });

  it('rejects malformed ops with op-indexed, field-naming messages', () => {
    expect(() => parseOp({ op: 'add_node' }, 2)).toThrow(/ops\[2\] add_node: missing "node" object/);
    expect(() => parseOp({ op: 'teleport' }, 0)).toThrow(/unknown op "teleport"/);
    expect(() => parseOp({ op: 'connect', source_node_id: 'a' }, 1)).toThrow(
      /ops\[1\] connect: target_node_id/,
    );
    expect(() => parseOp('nope', 0)).toThrow(ApplyOpsError);
  });
});
