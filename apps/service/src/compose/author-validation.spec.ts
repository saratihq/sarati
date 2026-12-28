import { DomainError } from '../common/domain-error';
import { compileForCall, compileForRun } from '../compiler/compile-for-run';
import * as stepKeyId from '../compiler/step-key-id';
import * as varsRef from '../compiler/vars-ref';
import type { WorkflowIR } from '../ir/models';
import { DagInterpreter } from '../runtime/dag-interpreter';
import type { DagPlan } from '../runtime/dag-plan';
import { childPlans } from '../runtime/event-wait';
import {
  assertAuthoredIrValid,
  connectionRequirements,
  getNodeCategory,
  isToolEligibleTarget,
  NODE_ID_RE,
  refWarningsOf,
  sizeProblem,
  triggerTypesOf,
  unconfiguredConnections,
  unknownTriggerTypeHint,
  validateAuthoredIr,
  runVerdict,
  validateForSave,
  verdictSince,
  warnedOf,
  warningsAtSteps,
  type AuthoringFacts,
} from './author-validation';

const BUILT_IN = [
  'orchestr:trigger',
  'orchestr:webhook',
  'orchestr:schedule',
  'orchestr:chat',
  'orchestr:tool_trigger',
];
/** What the trigger picker offers this workspace: the built-in kinds, an SDK poll, and one app trigger Composio lists. */
const OFFERED = new Set([...BUILT_IN, 'rss.new_item', 'gmail.new_email']);

/** A workspace whose Composio listing can be read, so the picker's list decides every trigger type. */
const FACTS: AuthoringFacts = {
  controlTypes: new Set([
    'orchestr:if',
    'orchestr:switch',
    'orchestr:agent',
    'orchestr:loop',
    'orchestr:code',
    'orchestr:wait_for_duration',
    'orchestr:wait_for_event',
    'orchestr:respond',
    'orchestr:call_workflow',
  ]),
  authOf: (type) => (type === 'slack.send_channel_message' ? 'oauth2' : 'none'),
  isTriggerType: (type) => type === 'rss.new_item',
  offersTrigger: (type) => OFFERED.has(type),
  variables: new Set(['channel']),
  oneClick: true,
};

/** One whose Composio listing failed or ran late: only what is offered without it is decided. */
const UNLISTED: AuthoringFacts = {
  ...FACTS,
  offersTrigger: (type) => (OFFERED.has(type) && type !== 'gmail.new_email' ? true : 'listing_unavailable'),
};

/** One with no Composio key: likewise, for another reason. */
const KEYLESS: AuthoringFacts = {
  ...FACTS,
  oneClick: false,
  offersTrigger: (type) => (OFFERED.has(type) && type !== 'gmail.new_email' ? true : 'no_composio_key'),
};

/** What is said of `ir` when it goes live where every app has a one-click account. */
const liveVerdict = (ir: Record<string, unknown>) => runVerdict(ir, () => true);

const unchecked = (type: string, why: 'no_composio_key' | 'listing_unavailable'): string =>
  why === 'no_composio_key'
    ? `Node "start" is this workflow's trigger, "${type}", an app trigger only Composio can fire, and this workspace has no Composio key: its list of app triggers can't be checked, so nothing refuses it; it can't fire until the workspace has a Composio key, and then only if Composio lists it.`
    : `Node "start" is this workflow's trigger, "${type}", an app trigger only Composio can fire, and Composio's list of app triggers could not be read just now — the listing failed or did not answer in time — so nothing refuses it; if Composio lists no such trigger, it never fires.`;

const unknownTrigger = (type: string): string =>
  `Node "start" is this workflow's trigger, but "${type}" is not a known trigger type — pick one from the trigger picker, or search the catalog for kind "trigger" and copy its exact "type"; the built-in ones are orchestr:trigger, orchestr:webhook, orchestr:schedule, orchestr:chat, orchestr:tool_trigger. As it is, the trigger never fires.`;

const node = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'say',
  name: 'Say',
  node_type: 'text.concat',
  type_version: 1,
  parameters: { texts: ['hi'], separator: '' },
  position: { x: 0, y: 0 },
  metadata: {},
  ...over,
});

const doc = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  version: '1.0',
  name: 'doc',
  nodes: [node()],
  edges: [],
  settings: { execution_order: 'v1', extra: {} },
  metadata: {},
  ...over,
});

const codesOf = (ir: Record<string, unknown>): string[] =>
  validateAuthoredIr(ir, FACTS).errors.map((e) => e.code);

describe('the one author-time gate', () => {
  it('passes a document that will commit, compile and run', () => {
    const report = validateAuthoredIr(doc(), FACTS);
    expect(report.valid).toBe(true);
    expect(report.errors).toEqual([]);
  });

  it('rejects a node id that is not a stable identifier (invariant #13)', () => {
    expect(codesOf(doc({ nodes: [node({ id: 'not a valid id!' })] }))).toContain('invalid_node_id');
    expect(NODE_ID_RE.test('send_email-2')).toBe(true);
  });

  it('warns of a reference no run can read, in a field that is filled in and nowhere else, and still saves it', () => {
    const report = (text: string, over: Record<string, unknown> = {}) =>
      validateForSave(
        doc({ nodes: [node({ parameters: { texts: [text], separator: '' }, ...over })] }),
        FACTS,
      );
    const single = "{{trigger.name ?? 'you'}}";
    expect(report(`Hi ${single}`)).toMatchObject({
      valid: true,
      ref_warnings: [
        `"Say" uses ${single}, which can't be read. After ?? comes another reference or, as the last one, a number or a text in double quotes.`,
      ],
    });
    const between = '{{trigger.a ?? $vars.channel ?? trigger.b}}';
    const last =
      'A run only starts when every variable it reads has a value, so what follows a variable is never used. Put the variable last.';
    expect(report(between)).toMatchObject({
      valid: true,
      ref_warnings: [`"Say" uses ${between}, which can't be read. ${last}`],
    });
    for (const read of ['{{trigger.name ?? "you"}}', '{{trigger.name ?? $vars.channel}}']) {
      expect(report(read)).toMatchObject({ valid: true, ref_warnings: [] });
    }
    const inCode = { node_type: 'orchestr:code', parameters: { code: `return "${single}";` } };
    expect(report('', inCode)).toMatchObject({
      valid: true,
      ref_warnings: [
        `"Say" has ${single} in its code, where references are not filled in — write trigger… instead`,
      ],
    });
  });

  it('refuses a variable with a ?? behind it, as every version has', () => {
    const { errors } = validateForSave(
      doc({ nodes: [node({ parameters: { texts: ['{{$vars.channel ?? "you"}}'], separator: '' } })] }),
      FACTS,
    );
    expect(errors).toEqual([
      expect.objectContaining({
        code: 'unreadable_reference',
        node_id: 'say',
        message:
          '"Say" uses {{$vars.channel ?? "you"}}, which can\'t be read. A run only starts when every variable it reads has a value, so what follows a variable is never used. Put the variable last.',
      }),
    ]);
  });

  it('rejects a node name that is no text, which no screen can draw; one with none is fine', () => {
    for (const name of [{ a: 1 }, ['a'], 7, true]) {
      const report = validateAuthoredIr(doc({ nodes: [{ ...node(), name }] }), FACTS);
      expect(report.errors).toEqual([expect.objectContaining({ code: 'invalid_node_name' })]);
    }
    for (const name of [undefined, null, '']) {
      expect(codesOf(doc({ nodes: [{ ...node(), name }] }))).toEqual([]);
    }
  });

  it('rejects two nodes sharing an id — ids are identity', () => {
    expect(codesOf(doc({ nodes: [node(), node({ name: 'Other' })] }))).toContain('duplicate_node_id');
  });

  it('rejects a type no rail can run', () => {
    expect(codesOf(doc({ nodes: [node({ node_type: 'ghost.vanished' })] }))).toContain(
      'unresolvable_node_type',
    );
  });

  /** A catalog trigger authored as a step is a MISSING MARKER, never an unknown type. */
  it('names the missing trigger marker instead of calling a catalog trigger unrecognized', () => {
    const report = validateAuthoredIr(doc({ nodes: [node({ node_type: 'rss.new_item' })] }), FACTS);
    const [first] = report.errors;
    expect(first?.code).toBe('trigger_not_marked');
    expect(first?.message).toContain('"metadata": {"trigger": true}');
    expect(report.errors.map((e) => e.code)).not.toContain('unresolvable_node_type');
  });

  it('accepts the same node once it carries the trigger marker', () => {
    const marked = doc({
      nodes: [node({ node_type: 'rss.new_item', metadata: { trigger: true } })],
    });
    expect(validateAuthoredIr(marked, FACTS).valid).toBe(true);
  });

  /** The compiler peels every trigger, so a trigger no rail can stand up would save and never fire. */
  it('refuses a trigger whose type names no trigger, whether or not Composio can be asked', () => {
    for (const facts of [FACTS, UNLISTED, KEYLESS]) {
      for (const trigger of [
        { node_type: 'orchestr:webhok', metadata: { trigger: true } },
        { node_type: 'form_trigger' },
        { node_type: 'orchestr:code', parameters: { code: 'return 1;' }, metadata: { trigger: true } },
        { node_type: 'Acme.new_deal', metadata: { trigger: true } },
        { node_type: '.new_deal', metadata: { trigger: true } },
        { node_type: 'gmail.', metadata: { trigger: true } },
        { node_type: 'orchestr.webhook', metadata: { trigger: true } },
        { node_type: 'gmail.New_Mail', metadata: { trigger: true } },
        { node_type: 'n8n-nodes-base.manualTrigger', metadata: { trigger: true } },
      ]) {
        const report = validateAuthoredIr(doc({ nodes: [node({ id: 'start', ...trigger })] }), facts);
        expect(report.errors).toEqual([
          {
            code: 'unknown_trigger_type',
            node_id: 'start',
            node_name: 'Say',
            node_type: trigger.node_type,
            message: unknownTrigger(trigger.node_type),
          },
        ]);
      }
    }
  });

  it('refuses an app trigger the listing does not offer, as the composer refuses to retype to it', () => {
    for (const type of ['gmail.new_emial', 'orchestr.webhook', 'acmecrm.new_deal']) {
      const trigger = node({ id: 'start', node_type: type, metadata: { trigger: true } });
      const report = validateAuthoredIr(doc({ nodes: [trigger, node()] }), FACTS);
      expect(report.errors).toEqual([
        {
          code: 'unknown_trigger_type',
          node_id: 'start',
          node_name: 'Say',
          node_type: type,
          message: unknownTrigger(type),
        },
      ]);
    }
  });

  /** Composio being down, or not set up for the workspace, never blocks a save — it flags what it could not check, and why. */
  it("admits an app trigger Composio can't be asked about, flagged as unchecked for the reason it can't", () => {
    for (const [facts, why] of [
      [UNLISTED, 'listing_unavailable'],
      [KEYLESS, 'no_composio_key'],
    ] as const) {
      for (const type of ['gmail.new_email', 'gmail.new_emial', 'acmecrm.new_deal']) {
        const trigger = node({ id: 'start', node_type: type, metadata: { trigger: true } });
        const report = validateAuthoredIr(doc({ nodes: [trigger, node()] }), facts);
        expect(report.errors).toEqual([]);
        expect(report.warnings).toEqual([
          {
            code: 'trigger_type_unverified',
            node_id: 'start',
            node_name: 'Say',
            node_type: type,
            message: unchecked(type, why),
          },
        ]);
      }
    }
  });

  /** Row 25: a known type the instance does not serve is refused in the words its route refusal uses, naming its subscribed twin. */
  it('refuses the hand-polled Gmail trigger where it is not offered, naming the trigger to use instead', () => {
    const type = 'gmail.gmail_new_email_received';
    expect(FACTS.offersTrigger(type)).toBe(false);
    const notServed = `Use "New Gmail Message Received Trigger" (gmail.gmail_new_gmail_message) instead: this instance doesn't run "New Email" (${type}), which would spend one of the account owner's monthly app actions on every poll, whether or not anything arrived. Composio checks the app for the one to use, and each event it delivers counts as a trigger event, not an app action`;
    const trigger = node({ id: 'start', node_type: type, metadata: { trigger: true } });
    expect(validateAuthoredIr(doc({ nodes: [trigger, node()] }), FACTS).errors).toEqual([
      {
        code: 'unknown_trigger_type',
        node_id: 'start',
        node_name: 'Say',
        node_type: type,
        message: `Node "start" is this workflow's trigger. ${notServed}.`,
      },
    ]);
    expect(unknownTriggerTypeHint(type)).toBe(notServed);
  });

  it('refuses a trigger for Slack messages where it is not offered, saying that it starts no runs', () => {
    const type = 'slack.slack_receive_message';
    expect(FACTS.offersTrigger(type)).toBe(false);
    const trigger = node({ id: 'start', node_type: type, metadata: { trigger: true } });
    expect(validateAuthoredIr(doc({ nodes: [trigger, node()] }), FACTS).errors).toMatchObject([
      {
        code: 'unknown_trigger_type',
        message:
          'Node "start" is this workflow\'s trigger. The one-click Slack app in use here isn\'t sent messages, so this trigger starts no runs. Pick another trigger.',
      },
    ]);
  });

  it('accepts every trigger the listing offers, flagging none', () => {
    for (const facts of [FACTS, UNLISTED, KEYLESS]) {
      for (const type of [...OFFERED].filter((t) => facts.offersTrigger(t) === true)) {
        const trigger = node({ id: 'start', node_type: type, metadata: { trigger: true } });
        const report = validateAuthoredIr(doc({ nodes: [trigger, node()] }), facts);
        expect(report.errors).toEqual([]);
        expect(report.warnings).toEqual([]);
      }
    }
  });

  it('names the type of every node a document marks as its trigger, and no step', () => {
    const marked = node({ id: 'start', node_type: 'gmail.new_email', metadata: { trigger: true } });
    expect(
      triggerTypesOf(doc({ nodes: [marked, node(), node({ id: 'hook', node_type: 'orchestr:webhook' })] })),
    ).toEqual(['gmail.new_email', 'orchestr:webhook']);
  });

  /** Reported once, from the compiler that refuses it, with the node it names. */
  it('refuses a Code step in a language the sandbox does not run, saying which ones it does', () => {
    for (const language of ['python', 'typescript', 'javascript', 'JS', '', 5]) {
      const code = node({
        id: 'calc',
        node_type: 'orchestr:code',
        parameters: { language, code: 'return 1;' },
      });
      expect(validateAuthoredIr(doc({ nodes: [code] }), FACTS).errors).toEqual([
        {
          code: 'unsupported_code_language',
          node_id: 'calc',
          node_name: 'Say',
          node_type: 'orchestr:code',
          message: `The Code step "calc" has "language": ${JSON.stringify(language)}, which the sandbox does not run — set it to "js" or "ts", or remove it for "js"`,
        },
      ]);
    }
  });

  it('accepts a Code step in js, in ts, or with no language or a null one, which is js', () => {
    for (const parameters of [{ language: 'js' }, { language: 'ts' }, {}, { language: null }]) {
      const code = node({ node_type: 'orchestr:code', parameters: { ...parameters, code: 'return 1;' } });
      expect(validateAuthoredIr(doc({ nodes: [code] }), FACTS).errors).toEqual([]);
    }
  });

  /** Whatever fails at run fails at save: the compiler reads both arrays, so a document missing one never runs. */
  it('refuses a document with no nodes array or no edges array, rather than skipping the checks the compiler runs', () => {
    const code = node({
      id: 'calc',
      node_type: 'orchestr:code',
      parameters: { language: 'python', code: 'x' },
    });
    const structure = {
      code: 'invalid_workflow_structure',
      message:
        'A workflow document needs a "nodes" array and an "edges" array — an empty "edges" when nothing is connected.',
    };
    for (const over of [{ edges: undefined }, { edges: null }, { edges: {} }, { nodes: { calc: code } }]) {
      expect(validateAuthoredIr(doc({ nodes: [code], ...over }), FACTS).errors).toEqual([structure]);
    }
    expect(codesOf(doc({ nodes: [code], edges: [] }))).toEqual(['unsupported_code_language']);
  });

  it('refuses both at the commit path as a 422 carrying the code and the node type', () => {
    const refusalOf = (over: Record<string, unknown>): Record<string, unknown> | undefined => {
      try {
        assertAuthoredIrValid(doc({ nodes: [node(over)] }), FACTS);
        return undefined;
      } catch (err) {
        expect((err as DomainError).status).toBe(422);
        return (err as DomainError).details;
      }
    };
    expect(refusalOf({ node_type: 'orchestr:webhok', metadata: { trigger: true } })).toMatchObject({
      code: 'unknown_trigger_type',
      node_type: 'orchestr:webhok',
    });
    expect(
      refusalOf({ node_type: 'orchestr:code', parameters: { language: 'python', code: 'x' } }),
    ).toMatchObject({
      code: 'unsupported_code_language',
      node_id: 'say',
      node_type: 'orchestr:code',
    });
  });

  /** The compiler peels every trigger, so a second one would silently never fire. */
  it('rejects a second trigger rather than letting the compiler swallow it', () => {
    const codes = codesOf(
      doc({
        nodes: [
          node({ id: 'a', node_type: 'orchestr:webhook' }),
          node({ id: 'b', node_type: 'orchestr:schedule' }),
        ],
      }),
    );
    expect(codes).toContain('multiple_triggers');
  });

  it('accepts exactly one trigger', () => {
    const report = validateAuthoredIr(
      doc({ nodes: [node({ id: 'a', node_type: 'orchestr:webhook' }), node()] }),
      FACTS,
    );
    expect(report.errors.map((e) => e.code)).not.toContain('multiple_triggers');
  });

  /** The compiler drops such an edge silently, so reporting it must not block a commit. */
  it('reports an edge to a node that does not exist as ADVISORY, not blocking', () => {
    const report = validateAuthoredIr(
      doc({
        edges: [
          {
            id: 'e1',
            source_node_id: 'say',
            source_port: 0,
            target_node_id: 'nowhere',
            target_port: 0,
            port_type: 'main',
          },
        ],
      }),
      FACTS,
    );
    expect(report.warnings.map((w) => w.code)).toContain('dangling_edge');
    expect(report.errors).toEqual([]);
    expect(report.valid).toBe(true);
  });

  it('rejects a node wired to itself', () => {
    const codes = codesOf(
      doc({
        edges: [
          {
            id: 'e1',
            source_node_id: 'say',
            source_port: 0,
            target_node_id: 'say',
            target_port: 0,
            port_type: 'main',
          },
        ],
      }),
    );
    expect(codes).toContain('self_edge');
  });

  it('rejects a tool edge bound to something the agent cannot call (invariant #14)', () => {
    const codes = codesOf(
      doc({
        nodes: [
          node({ id: 'brain', node_type: 'orchestr:agent' }),
          node({ id: 'gate', node_type: 'orchestr:if' }),
        ],
        edges: [
          {
            id: 'e1',
            source_node_id: 'brain',
            source_port: 0,
            target_node_id: 'gate',
            target_port: 0,
            port_type: 'tool',
          },
        ],
      }),
    );
    expect(codes).toContain('tool_edge_ineligible_target');
    expect(isToolEligibleTarget({ node_type: 'orchestr:if' })).toBe(false);
    expect(isToolEligibleTarget({ node_type: 'slack.send_channel_message' })).toBe(true);
  });

  /**
   * The compiler peels EVERY trigger before the tool-edge peel (`isTriggerNode`), so a tool edge
   * to one is dropped in silence — the gate must categorise the whole trigger family as a trigger.
   */
  it('refuses a tool edge bound to a trigger, whichever way that node declares itself', () => {
    expect(getNodeCategory('orchestr:tool_trigger')).toBe('trigger');
    expect(isToolEligibleTarget({ node_type: 'orchestr:tool_trigger' })).toBe(false);
    // An app trigger is lexically an action; only `metadata.trigger` tells it apart.
    expect(isToolEligibleTarget({ node_type: 'gmail.new_email', metadata: { trigger: true } })).toBe(false);
    expect(isToolEligibleTarget({ node_type: 'gmail.new_email' })).toBe(true);

    const toolEdgeTo = (targetId: string, target: Record<string, unknown>): string[] =>
      codesOf(
        doc({
          nodes: [node({ id: 'brain', node_type: 'orchestr:agent' }), node({ id: targetId, ...target })],
          edges: [
            {
              id: 'e1',
              source_node_id: 'brain',
              source_port: 0,
              target_node_id: targetId,
              target_port: 0,
              port_type: 'tool',
            },
          ],
        }),
      );
    expect(toolEdgeTo('start', { node_type: 'orchestr:tool_trigger' })).toContain(
      'tool_edge_ineligible_target',
    );
    expect(toolEdgeTo('inbox', { node_type: 'gmail.new_email', metadata: { trigger: true } })).toContain(
      'tool_edge_ineligible_target',
    );
  });

  /**
   * Layout is presentation, so this must stay ADVISORY — `/api/deploy` accepts position-less
   * documents. It is reported because a node without one stacks at the origin, NOT because the
   * document is unrunnable: `ir/diff.ts` reads such a node without throwing (its own named test).
   */
  it('reports a node with no usable position as ADVISORY, not blocking', () => {
    const positionless = node();
    delete positionless.position;
    const report = validateAuthoredIr(doc({ nodes: [positionless] }), FACTS);
    expect(report.warnings.map((w) => w.code)).toContain('invalid_node_position');
    expect(report.valid).toBe(true);

    const warningsOf = (ir: Record<string, unknown>): string[] =>
      validateAuthoredIr(ir, FACTS).warnings.map((w) => w.code);
    expect(warningsOf(doc({ nodes: [node({ position: { x: 'left', y: 0 } })] }))).toContain(
      'invalid_node_position',
    );
    expect(warningsOf(doc({ nodes: [node({ position: { x: Number.NaN, y: 0 } })] }))).toContain(
      'invalid_node_position',
    );
    expect(warningsOf(doc())).not.toContain('invalid_node_position');
  });

  it('says so after every other warning, which a hundred of them would hide', () => {
    const unplaced = Array.from({ length: 150 }, (_, i) => ({
      ...node({ id: `s${i}` }),
      position: undefined,
    }));
    const other = {
      id: 'tool',
      source_node_id: 's0',
      source_port: 0,
      target_node_id: 's1',
      target_port: 0,
      port_type: 'tool',
    };
    const { warnings } = validateForSave(doc({ nodes: unplaced, edges: [other] }), FACTS);
    const codes = warnings.map(({ code }) => code);
    expect(codes[0]).not.toBe('invalid_node_position');
    expect(codes.slice(-2)).toEqual(['invalid_node_position', 'and_more']);
  });

  /** An unknown lane is not a lane: the compiler routes main/error/tool and drops everything else. */
  it('refuses an edge on a lane the compiler cannot route, and reads an absent lane as main', () => {
    const edgeOn = (portType: unknown): Record<string, unknown> => ({
      id: 'e1',
      source_node_id: 'say',
      source_port: 0,
      target_node_id: 'other',
      target_port: 0,
      ...(portType === undefined ? {} : { port_type: portType }),
    });
    const withEdge = (portType: unknown): Record<string, unknown> =>
      doc({ nodes: [node(), node({ id: 'other' })], edges: [edgeOn(portType)] });

    expect(codesOf(withEdge('sideways'))).toContain('unknown_edge_port_type');
    expect(codesOf(withEdge(''))).toContain('unknown_edge_port_type');
    for (const lane of ['main', 'error', 'tool', undefined]) {
      expect(codesOf(withEdge(lane))).not.toContain('unknown_edge_port_type');
    }
  });

  it('reports every node that needs a credential and whether it has one', () => {
    const ir = doc({
      nodes: [
        node({ id: 'wired', node_type: 'slack.send_channel_message', parameters: { connectionId: 'c1' } }),
        node({ id: 'bare', node_type: 'slack.send_channel_message', parameters: {} }),
        node(),
      ],
    });
    expect(connectionRequirements(ir, FACTS).map((r) => [r.node_id, r.configured])).toEqual([
      ['wired', true],
      ['bare', false],
    ]);
    expect(unconfiguredConnections(ir, FACTS).map((r) => r.node_id)).toEqual(['bare']);
  });

  it('warns on {{$account…}} only where the action signs in to nothing, whatever account the step chose', () => {
    const ir = doc({
      nodes: [
        node({
          id: 'post',
          name: 'Post as me',
          node_type: 'slack.send_channel_message',
          parameters: { text: 'From {{$account.name}}' },
        }),
        node({ id: 'join', name: 'Join', parameters: { texts: ['{{$account.email}}'], connectionId: 'c1' } }),
        node({
          id: 'ghost',
          name: 'Ghost',
          node_type: 'ghost.vanished',
          parameters: { to: '{{$account.email}}' },
        }),
      ],
    });
    const expected = [
      '"Join" uses {{$account.email}}, but its action signs in to nothing, so nothing can fill it',
    ];
    expect(validateAuthoredIr(ir, FACTS).ref_warnings).toEqual(expected);
    expect(refWarningsOf(ir, FACTS)).toEqual(expected);
  });

  it('warns once on a step whose action signs in to nothing, even for a field an account lacks', () => {
    const ir = doc({
      nodes: [
        node({
          id: 'post',
          name: 'Post as me',
          node_type: 'slack.send_channel_message',
          parameters: { text: 'From {{$account.address}}' },
        }),
        node({
          id: 'join',
          name: 'Join',
          parameters: { texts: ['{{$account.address}}', '{{$account.phone}}'] },
        }),
      ],
    });
    const expected = [
      '"Post as me" uses {{$account.address}}, but an account has only an email, handle, id and name',
      '"Join" uses {{$account.address}}, but its action signs in to nothing, so nothing can fill it',
    ];
    expect(validateAuthoredIr(ir, FACTS).ref_warnings).toEqual(expected);
    expect(refWarningsOf(ir, FACTS)).toEqual(expected);
  });

  it("warns on a variable the workspace doesn't have, naming it and the step, and saves the workflow", () => {
    const post = (text: string): Record<string, unknown> =>
      doc({
        nodes: [
          node({
            id: 'post',
            name: 'Post it',
            node_type: 'slack.send_channel_message',
            parameters: { text },
          }),
        ],
      });
    const report = validateAuthoredIr(post('{{$vars.channel}} {{$vars.chanel}} {{ $vars.chanel }}'), FACTS);
    expect(report).toMatchObject({
      valid: true,
      ref_warnings: [
        '"Post it" uses {{$vars.chanel}}, but this workspace has no variable "chanel" — add it, or write the value itself',
      ],
    });
    expect(validateAuthoredIr(post('{{$vars.channel}}'), FACTS).ref_warnings).toEqual([]);
  });

  it('says at its step what a save warns of, a broken reference too, and nothing of layout', () => {
    const wire = (id: string, source: string, target: string): Record<string, unknown> => ({
      id,
      source_node_id: source,
      target_node_id: target,
      source_port: 0,
      target_port: 0,
      port_type: 'main',
    });
    const ir = doc({
      nodes: [
        node({ parameters: { texts: ['{{gone.x}} {{$vars.chanel}} {{$account.name}}'] }, position: null }),
        node({ id: 'each', name: 'Each', node_type: 'orchestr:loop', parameters: { items: 'rows' } }),
      ],
      edges: [wire('e1', 'say', 'each')],
    });
    const { warnings, ref_warnings } = validateForSave(ir, FACTS);
    expect(warnings.map(({ code }) => code)).toEqual(['loop_without_list', 'invalid_node_position']);
    const at = warningsAtSteps(ir, FACTS);
    expect(at.map(({ code, node_id }) => [code, node_id])).toEqual([
      ['loop_without_list', 'each'],
      ['broken_reference', 'say'],
      ['broken_reference', 'say'],
      ['broken_reference', 'say'],
    ]);
    expect(at.slice(1).map(({ message }) => message)).toEqual(ref_warnings);
  });

  it('cuts what it says at the steps as a save does, and says nothing of one too large to read', () => {
    const uses = (count: number): Record<string, unknown> =>
      doc({
        nodes: Array.from({ length: count }, (_, i) =>
          node({ id: `s${i}`, parameters: { texts: ['{{gone.x}}'] } }),
        ),
      });
    const at = warningsAtSteps(uses(150), FACTS);
    expect(at).toHaveLength(101);
    expect(at.at(-1)).toEqual({ code: 'and_more', message: 'And 50 more.' });
    expect(warningsAtSteps(uses(1_001), FACTS)).toEqual([]);
  });

  it('throws the first error as a 422 carrying its machine code, for the commit path', () => {
    expect.assertions(3);
    try {
      assertAuthoredIrValid(doc({ nodes: [node({ id: 'bad id' })] }), FACTS);
    } catch (err) {
      expect(err).toBeInstanceOf(DomainError);
      expect((err as DomainError).status).toBe(422);
      expect((err as DomainError).details?.code).toBe('invalid_node_id');
    }
  });

  it('returns the report when the document is clean, so commit reuses its ref warnings', () => {
    expect(assertAuthoredIrValid(doc(), FACTS).valid).toBe(true);
  });

  /** The client's phantom-flagging UI reads `node_type` off the error body. */
  it('carries the offending node_type on an unresolvable-type refusal', () => {
    expect.assertions(1);
    try {
      assertAuthoredIrValid(doc({ nodes: [node({ node_type: 'ghost.vanished' })] }), FACTS);
    } catch (err) {
      expect((err as DomainError).details?.node_type).toBe('ghost.vanished');
    }
  });
});

describe('a step whose parameters are left out', () => {
  const start = node({ id: 'start', name: 'Start', node_type: 'orchestr:trigger' });
  const wire = { id: 'e', source_node_id: 'start', source_port: 0, target_node_id: 'say', target_port: 0 };

  it.each(
    [
      'orchestr:if',
      'orchestr:switch',
      'orchestr:loop',
      'orchestr:agent',
      'orchestr:code',
      'orchestr:call_workflow',
      'orchestr:wait_for_duration',
      'orchestr:wait_for_event',
      'text.concat',
    ].flatMap((type) => [undefined, null].map((parameters) => [type, parameters] as const)),
  )('%s with %s is refused in words that name it', (node_type, parameters) => {
    const facts = { ...FACTS, controlTypes: new Set([...FACTS.controlTypes, 'orchestr:call_workflow']) };
    const nodes = [start, node({ node_type, parameters })];
    expect(validateForSave(doc({ nodes, edges: [wire] }), facts).errors).toEqual([
      {
        code: 'invalid_workflow_structure',
        message: 'The step "Say" has no "parameters". Add its settings there, or {} if it has none.',
        node_id: 'say',
        node_name: 'Say',
        node_type,
      },
    ]);
  });

  it("is refused as an agent's tool too, by its id when it has no name", () => {
    const agent = node({ id: 'ai', name: 'AI', node_type: 'orchestr:agent', parameters: {} });
    const tool = node({ name: '', parameters: undefined });
    const edges = [
      { ...wire, target_node_id: 'ai' },
      { ...wire, id: 't', source_node_id: 'ai', port_type: 'tool' },
    ];
    expect(validateForSave(doc({ nodes: [start, agent, tool], edges }), FACTS).errors).toMatchObject([
      { message: expect.stringContaining('The step "say" has no "parameters".') as string, node_id: 'say' },
    ]);
  });

  it('does no harm to a trigger, which can go without', () => {
    const nodes = [{ ...start, parameters: undefined }, node({ parameters: {} })];
    expect(validateForSave(doc({ nodes, edges: [wire] }), FACTS).errors).toEqual([]);
  });
});

describe('the maximum size of a saved workflow', () => {
  const steps = (count: number) => Array.from({ length: count }, (_, i) => node({ id: `s${i}` }));
  const switchOf = (cases: number) =>
    node({
      id: 'route',
      name: 'Route',
      node_type: 'orchestr:switch',
      parameters: { cases: Array(cases).fill({}) },
    });

  it('allows the maximum and refuses one more, saying how many there are', () => {
    expect(sizeProblem({ nodes: steps(1000), edges: Array(5000).fill({}) })).toBeNull();
    expect(sizeProblem({ nodes: [switchOf(200)], edges: [] })).toBeNull();
    expect(sizeProblem({ nodes: steps(1204), edges: [] })).toEqual({
      code: 'too_many_steps',
      message:
        'This workflow has 1,204 steps, and the most is 1,000. Move part of it into a workflow of its own and call that.',
    });
    expect(sizeProblem({ nodes: [], edges: Array(5001).fill({}) })).toEqual({
      code: 'too_many_connections',
      message:
        'This workflow has 5,001 connections, and the most is 5,000. Move part of it into a workflow of its own and call that.',
    });
    expect(sizeProblem({ nodes: [node(), switchOf(340)] })).toEqual({
      code: 'too_many_cases',
      message:
        'The Switch "Route" has 340 cases, and the most is 200. Put the rest into a second Switch on its default output.',
      node_id: 'route',
      node_name: 'Route',
      node_type: 'orchestr:switch',
    });
  });

  it("allows a step's name of 200 characters and refuses one more, saying how many it has", () => {
    const named = (length: number) => ({
      nodes: [node(), node({ id: 'q', name: 'Quarter '.repeat(200).slice(0, length) })],
    });
    expect(sizeProblem(named(200))).toBeNull();
    expect(sizeProblem(named(1_204))).toEqual({
      code: 'name_too_long',
      message: `The step "${'Quarter '.repeat(10).slice(0, 79)}…" has a name of 1,204 characters, and the most is 200. Shorten it.`,
      node_id: 'q',
      node_name: `${'Quarter '.repeat(10).slice(0, 79)}…`,
      node_type: 'text.concat',
    });
    expect(sizeProblem(named(201))?.message).toContain('201 characters');
  });

  // `parameters.` and `metadata.` are eleven and nine characters of the path.
  it.each<[string, (key: string) => Record<string, unknown>, number]>([
    ['its parameters', (key) => ({ parameters: { [key]: 1 } }), 11],
    ['its metadata', (key) => ({ metadata: { [key]: null } }), 9],
    ['a value inside a value', (key) => ({ parameters: { data: { [key]: {} } } }), 16],
    ['the keys together', (key) => ({ parameters: { [key.slice(0, 400)]: { [key.slice(400)]: 'x' } } }), 12],
    ['a list, which adds nothing', (key) => ({ parameters: { rows: [1, [[{ [key]: 1 }]]] } }), 16],
  ])('allows keys of 1,000 characters to a value in %s, and refuses one more', (_, of, before) => {
    const problem = (length: number) =>
      sizeProblem({ nodes: [node({ ...of('k'.repeat(length - before)), id: 'q', name: 'Import' })] });
    expect(problem(1_000)).toBeNull();
    expect(problem(1_001)).toMatchObject({ code: 'keys_too_long', node_id: 'q', node_name: 'Import' });
    expect(problem(1_001)?.message).toMatch(
      /^In the step "Import", the keys that lead to a value come to 1,001 characters, and the most is 1,000: ".{79}…"\. Use shorter ones\.$/,
    );
  });

  it("holds the workflow's settings to the same length of keys", () => {
    const withKey = (length: number) => ({
      nodes: [],
      settings: { extra: { ['k'.repeat(length - 15)]: 1 } },
    });
    expect(sizeProblem(withKey(1_000))).toBeNull();
    expect(sizeProblem(withKey(1_001))?.message).toContain("In the workflow's settings, the keys");
  });

  it('checks the nesting limit before anything else', () => {
    const loops = Array.from({ length: 400 }, (_, i) =>
      node({ id: `l${i}`, node_type: 'orchestr:loop', parameters: { items: '{{trigger.rows}}' } }),
    );
    const nodes = [...loops, node({ id: 'in' }), node({ id: 'handler' })];
    const edges = nodes.slice(1).map(({ id }, i) => ({
      source_node_id: nodes[i]!.id,
      source_port: 0,
      target_node_id: id,
      target_port: 0,
      port_type: id === 'handler' ? 'error' : 'main',
    }));
    const began = performance.now();
    const { errors } = validateForSave(doc({ nodes, edges }), FACTS);
    expect(performance.now() - began).toBeLessThan(2_000);
    expect(errors).toEqual([
      { code: 'data_too_deep', message: 'This data is nested too deeply: more than 200 levels.' },
    ]);
  });

  it('counts keys however deep they are, and only those above one another', () => {
    let deep: unknown = 1;
    for (let i = 0; i < 100_000; i += 1) deep = [deep];
    const many = Object.fromEntries(Array.from({ length: 5_000 }, (_, i) => [`key ${i}`, { inside: i }]));
    expect(sizeProblem({ nodes: [node({ parameters: { deep, many } })] })).toBeNull();
  });

  it('reads a document that is not one as small, and leaves saying what is wrong to the gate', () => {
    for (const ir of [
      {},
      { nodes: 'many', edges: null },
      { nodes: [null, 7, { node_type: 'orchestr:switch' }] },
    ]) {
      expect(sizeProblem(ir)).toBeNull();
    }
  });

  it('refuses a save without reading the rest, and is no part of what a saved version faces when it runs', () => {
    const large = doc({ nodes: steps(1001) });
    expect(validateForSave(large, FACTS).errors.map((e) => e.code)).toEqual(['too_many_steps']);
    expect(() => assertAuthoredIrValid(large, FACTS)).toThrow('This workflow has 1,001 steps');
    expect(validateAuthoredIr(large, FACTS).valid).toBe(true);

    const long = doc({ nodes: [node({ name: 'N'.repeat(201), parameters: { ['k'.repeat(1_000)]: 1 } })] });
    expect(validateForSave(long, FACTS).errors.map((e) => e.code)).toEqual(['name_too_long']);
    expect(validateAuthoredIr(long, FACTS).valid).toBe(true);
    expect(liveVerdict(long)).toEqual({ problem: null, warnings: [] });
  });

  it('refuses a save whose steps share an error path too often to run, beside what else is wrong, and runs are asked at their start', () => {
    const edge = (source: string, target: string, port_type = 'main') => ({
      id: `${source}-${target}`,
      source_node_id: source,
      source_port: 0,
      target_node_id: target,
      target_port: 0,
      port_type,
    });
    const shared = (sharing: number, path: number) => {
      const ids = steps(sharing + path).map((n) => String(n.id));
      const lane = ids.slice(sharing);
      return doc({
        nodes: steps(sharing + path),
        edges: [
          ...ids.slice(0, sharing).map((id) => edge(id, lane[0]!, 'error')),
          ...lane.slice(1).map((id, i) => edge(lane[i]!, id)),
          // Leading back, it is copied for each step that shares it.
          edge(ids[0]!, ids[1]!),
          edge(lane.at(-1)!, ids[1]!),
        ],
      });
    };
    const large = shared(200, 60);
    expect(validateForSave(large, FACTS).errors).toEqual([
      {
        code: 'plan_too_large',
        message:
          'This workflow is too large to run: its steps and the error paths they share come to more than 10,000 steps. Let fewer steps share a long error path, or split the workflow.',
      },
    ]);
    expect(() => assertAuthoredIrValid(large, FACTS)).toThrow('This workflow is too large to run');
    expect(validateAuthoredIr(large, FACTS).valid).toBe(true);
    expect(validateForSave(shared(300, 10), FACTS).valid).toBe(true);
  });
});

describe('a chat that ends in a loop', () => {
  const wire = (source: string, target: string, port = 0, lane = 'main') => ({
    id: `${source}-${port}-${lane}-${target}`,
    source_node_id: source,
    source_port: port,
    target_node_id: target,
    target_port: 0,
    port_type: lane,
  });
  const trigger = (node_type = 'orchestr:chat') =>
    node({ id: 'start', name: 'Start', node_type, parameters: {} });
  const loop = (id: string, name: string) =>
    node({ id, name, node_type: 'orchestr:loop', parameters: { items: '{{trigger.names}}' } });
  const flagged = (nodes: unknown[], edges: unknown[]) => {
    const report = validateAuthoredIr(doc({ nodes, edges }), FACTS);
    expect(report.errors).toEqual([]);
    return report.warnings;
  };
  const body = [wire('start', 'loop'), wire('loop', 'say')];

  it('is saved with a warning that names the loop', () => {
    expect(flagged([trigger(), loop('loop', 'Each order'), node()], body)).toEqual([
      {
        code: 'chat_ends_in_loop',
        node_id: 'loop',
        node_name: 'Each order',
        node_type: 'orchestr:loop',
        message:
          'This chat ends in the loop "Each order", so visitors read a raw list. Connect a Reply step to the loop\'s "after" output and write the answer there.',
      },
    ]);
  });

  it('is flagged for the outer loop alone when one is inside another', () => {
    const nested = [wire('start', 'loop'), wire('loop', 'inner'), wire('inner', 'say')];
    const warnings = flagged([trigger(), loop('loop', 'Outer'), loop('inner', 'Inner'), node()], nested);
    expect(warnings.map((w) => w.node_id)).toEqual(['loop']);
  });

  it('is flagged when only an error output leads to the loop', () => {
    const nodes = [trigger(), node({ id: 'look' }), loop('loop', 'Each'), node()];
    const edges = [wire('start', 'look'), wire('look', 'loop', 0, 'error'), wire('loop', 'say')];
    expect(flagged(nodes, edges).map((w) => w.node_id)).toEqual(['loop']);
  });

  it('is not flagged with a step after the loop, nor when another trigger starts it', () => {
    const steps = [loop('loop', 'Each'), node()];
    expect(
      flagged([trigger(), ...steps, node({ id: 'reply' })], [...body, wire('loop', 'reply', 1)]),
    ).toEqual([]);
    expect(flagged([trigger('orchestr:webhook'), ...steps], body)).toEqual([]);
  });
});

describe('a Wait for event whose time limit is none', () => {
  const HOUR = 3_600_000;
  const saved = (parameters: object) => {
    const ask = node({ id: 'ask', name: 'Ask', node_type: 'orchestr:wait_for_event', parameters });
    const ir = doc({ nodes: [ask], edges: [] });
    const { errors, warnings, ref_warnings } = validateForSave(ir, FACTS);
    expect(errors).toEqual([]);
    const [wait] = compileForRun(ir as unknown as WorkflowIR).nodes;
    return { warnings, ref_warnings, waits: wait?.kind === 'waitForEvent' ? wait.timeoutMs : null };
  };
  const says = (written: string) =>
    `"Ask" waits one hour: its "timeout_ms" must be a number of milliseconds above 0, and ${written} isn't one. Write the number itself: a reference isn't filled in there.`;

  it.each([
    ['{{trigger.limit}}', '{{trigger.limit}}'],
    ['{{$vars.channel}}', '{{$vars.channel}}'],
    ['2h', '2h'],
    [0, '0'],
    [-5, '-5'],
    [{ hours: 2 }, '{"hours":2}'],
  ])('is saved with one warning, and waits an hour: %j', (timeout_ms, written) => {
    const { warnings, ref_warnings, waits } = saved({ topic: 'approval', timeout_ms });
    expect(waits).toBe(HOUR);
    expect(ref_warnings).toEqual([]);
    expect(warnings).toEqual([
      {
        code: 'time_limit_not_used',
        node_id: 'ask',
        node_name: 'Ask',
        node_type: 'orchestr:wait_for_event',
        message: says(written),
      },
    ]);
  });

  it('is not warned about where it is a time, or none is written', () => {
    expect(saved({ topic: 'approval', timeout_ms: 20_000 })).toMatchObject({ warnings: [], waits: 20_000 });
    expect(saved({ topic: 'approval', timeout_ms: ' 20000 ' })).toMatchObject({
      warnings: [],
      waits: 20_000,
    });
    for (const parameters of [{}, { timeout_ms: '' }, { timeout_ms: null }]) {
      expect(saved({ topic: 'approval', ...parameters })).toMatchObject({ warnings: [], waits: HOUR });
    }
  });

  it('has a warning of its own beside the one of its topic', () => {
    const { warnings, ref_warnings } = saved({ topic: '{{$vars.channel}}', timeout_ms: '{{$vars.channel}}' });
    expect(warnings.map(({ code }) => code)).toEqual(['time_limit_not_used']);
    expect(ref_warnings).toEqual([
      '"Ask" has {{$vars.channel}} in its topic, where references are not filled in — write the topic itself, as nobody can answer it under the value you meant',
    ]);
  });

  it('says nothing of an app’s step whose own setting has that name', () => {
    const post = node({ parameters: { texts: ['a'], timeout_ms: '{{$vars.channel}}' } });
    expect(validateForSave(doc({ nodes: [post], edges: [] }), FACTS)).toMatchObject({
      warnings: [],
      ref_warnings: [],
    });
  });
});

describe('a loop with no list to go through', () => {
  const wire = (source: string, target: string, port = 0, lane = 'main') => ({
    id: `${source}-${port}-${lane}-${target}`,
    source_node_id: source,
    source_port: port,
    target_node_id: target,
    target_port: 0,
    port_type: lane,
  });
  const start = node({ id: 'start', name: 'Start', node_type: 'orchestr:webhook', parameters: {} });
  const loop = (parameters: object, id = 'loop') =>
    node({ id, name: 'Each order', node_type: 'orchestr:loop', parameters });
  const warned = (nodes: unknown[], edges: unknown[]) => {
    const report = validateAuthoredIr(doc({ nodes, edges }), FACTS);
    expect(report.errors).toEqual([]);
    return report.warnings;
  };
  const over = (parameters: object) =>
    warned([start, loop(parameters), node()], [wire('start', 'loop'), wire('loop', 'say')]);

  it('is saved with a warning that names it, whatever its Items say instead', () => {
    expect(over({ items: 'ana, ben' })).toEqual([
      {
        code: 'loop_without_list',
        node_id: 'loop',
        node_name: 'Each order',
        node_type: 'orchestr:loop',
        message:
          'The loop "Each order" has no list to go through, so a run fails there. Write one as ["ana", "ben"], or use a list from an earlier step.',
      },
    ]);
    for (const items of ['[ana, ben]', "['ana']", '{"a": 1}', '5', '[{{trigger.a}}, {{trigger.b}}]']) {
      expect(over({ items }).map((w) => w.code)).toEqual(['loop_without_list']);
    }
  });

  it('is not warned about when its Items are a list or one reference, nor in while mode', () => {
    const copied = '\uFEFF\u00A0["ana"]\u00A0';
    const lists = ['["ana"]', '[]', '["{{trigger.name}}"]', '{{trigger.rows}}', ' {{trigger.rows}} ', copied];
    for (const items of lists) {
      expect(over({ items })).toEqual([]);
    }
    const condition = { left: '{{loopRound}}', op: 'lt', right: 2 };
    expect(over({ mode: 'while', condition, max_iterations: 3, items: 'ana, ben' })).toEqual([]);
  });

  it('is warned about once, inside another loop and on an error output two steps share', () => {
    const inner = warned(
      [start, loop({ items: '["a"]' }), loop({ items: 'ana' }, 'inner'), node()],
      [wire('start', 'loop'), wire('loop', 'inner'), wire('inner', 'say')],
    );
    expect(inner.map((w) => w.node_id)).toEqual(['inner']);
    const shared = warned(
      [start, node({ id: 'one' }), node({ id: 'two' }), loop({ items: 'ana' }), node()],
      [
        wire('start', 'one'),
        wire('one', 'two'),
        wire('one', 'loop', 0, 'error'),
        wire('two', 'loop', 0, 'error'),
        wire('loop', 'say'),
      ],
    );
    expect(shared.map((w) => w.node_id)).toEqual(['loop']);
  });
});

describe('a chat with two last steps', () => {
  const wire = (source: string, target: string) => ({
    id: `${source}-${target}`,
    source_node_id: source,
    source_port: 0,
    target_node_id: target,
    target_port: 0,
    port_type: 'main',
  });
  const started = (node_type: string, parameters: object = {}) => {
    const nodes = [
      node({ id: 'start', name: 'Start', node_type, parameters }),
      node({ id: 'save', name: 'Save order' }),
      node({ id: 'reply', name: 'Write reply' }),
    ];
    const report = validateAuthoredIr(
      doc({ nodes, edges: [wire('start', 'save'), wire('start', 'reply')] }),
      FACTS,
    );
    expect(report.errors).toEqual([]);
    return report.warnings;
  };

  it('is saved with a warning that names both', () => {
    expect(started('orchestr:chat')).toEqual([
      {
        code: 'two_last_steps',
        node_id: 'save',
        node_name: 'Save order',
        node_type: 'text.concat',
        message:
          'This chat has two last steps that can both run, "Save order" and "Write reply". The one that finishes last answers. To always give the same answer, add a Reply step.',
      },
    ]);
  });

  it('warns alike for a workflow others call, and not for one nobody waits for', () => {
    const tool = { tool_name: 'order', description: 'Takes an order', inputs: [] };
    expect(started('orchestr:tool_trigger', tool).map((w) => w.message)).toEqual([
      'This workflow has two last steps that can both run, "Save order" and "Write reply". The one that finishes last answers. To always give the same answer, add a Reply step.',
    ]);
    expect(started('orchestr:webhook')).toEqual([]);
  });

  it('is fine where one of the two is a loop whose steps return nothing, one of them started in every round too', () => {
    const nodes = [
      node({ id: 'start', name: 'Start', node_type: 'orchestr:chat', parameters: {} }),
      node({ id: 'loop', node_type: 'orchestr:loop', parameters: { items: '["a"]' } }),
      node({ id: 'if', node_type: 'orchestr:if', parameters: { left: '{{item}}', op: 'eq', right: 'a' } }),
      node({
        id: 'wait',
        node_type: 'orchestr:wait_for_duration',
        parameters: { amount: 0.1, unit: 'minutes' },
      }),
      node({ id: 'reply' }),
    ];
    const edges = wires('start>loop start>reply loop>if if>wait loop>wait');
    const { warnings } = validateAuthoredIr(doc({ nodes, edges }), FACTS);
    expect(warnings.map((w) => w.code)).toEqual(['chat_ends_in_loop']);
  });
});

/** Each wire as `from>to`, its output and kind after it where they aren't the first and `main`. */
const wires = (text: string) =>
  text.split(' ').map((wire) => {
    const [path, port = '0', kind = 'main'] = wire.split(':') as [string, string?, string?];
    const [source, target] = path.split('>');
    return {
      id: wire,
      source_node_id: source,
      source_port: Number(port),
      target_node_id: target,
      target_port: 0,
      port_type: kind,
    };
  });

describe('an error output wired to a step that is not its own', () => {
  const steps = (...ids: string[]) => ids.map((id) => node({ id, name: id }));
  const loop = node({
    id: 'loop',
    name: 'loop',
    node_type: 'orchestr:loop',
    parameters: { items: '["a"]' },
  });
  const warned = (nodes: object[], edges: string) => {
    const start = node({ id: 'start', name: 'Start', node_type: 'orchestr:webhook', parameters: {} });
    const report = validateAuthoredIr(doc({ nodes: [start, ...nodes], edges: wires(edges) }), FACTS);
    expect(report.errors).toEqual([]);
    return report.warnings.map((w) => [w.code, w.node_id, w.message]);
  };
  const notRun = (step: string, handler: string, why: string) => [
    'error_wire_not_followed',
    step,
    `"${handler}" doesn't run when "${step}" fails: ${why}`,
  ];
  const endsTheRun = (failing: string, why: string) => [
    'error_outputs_end_the_run',
    failing,
    `When "${failing}" fails and its error output has handled it, the run ends there: no other step runs any more. The same goes for every error output here, because of how this workflow is drawn: ${why} Change that, and runs go on.`,
  ];
  const endsThere = (failing: string, handler: string, next: string) => [
    'error_wire_not_followed',
    handler,
    `"${next}" doesn't run after "${handler}" when "${failing}" has failed: the wire isn't followed, because steps outside the error output of "${failing}" lead to "${next}" too. Put a copy of "${next}" after "${handler}" instead.`,
  ];

  it('is saved with a warning where one handler is to serve a step in a loop and one outside it', () => {
    const wired = 'start>pay start>loop loop>send pay>alert:0:error send>alert:0:error';
    expect(warned([...steps('pay', 'send', 'alert'), loop], wired)).toEqual([
      notRun(
        'pay',
        'alert',
        '"alert" is inside loop "loop", so only steps in that loop can lead to it. Give the error output of "pay" a step of its own.',
      ),
    ]);
    const outside = 'start>loop loop>send loop>report:1 send>report:0:error';
    expect(warned([...steps('send', 'report'), loop], outside)).toEqual([
      notRun(
        'send',
        'report',
        '"send" is inside loop "loop" and "report" is outside it. Give the loop its own copy of "report".',
      ),
    ]);
  });

  it('is saved with a warning where it leads back to the loop the step is in, or leaves a step that has none', () => {
    const next = 'start>loop loop>send send>loop:0:error';
    const back = (then: string) => [
      'error_wire_not_followed',
      'send',
      `The error output of "send" leads back to the loop it is in, "loop", and that wire isn't followed. ${then}`,
    ];
    expect(warned([...steps('send'), loop], next)).toEqual([
      back('To go on to the next item when "send" fails, remove its error output and set it to Continue.'),
    ]);
    expect(warned([...steps('send', 'fix'), loop], `${next} send>fix:0:error`)).toEqual([
      back('Remove the wire: the loop goes on with its next item anyway.'),
    ]);
    const gate = node({
      id: 'gate',
      name: 'gate',
      node_type: 'orchestr:if',
      parameters: { left: 'a', op: 'eq', right: 'b' },
    });
    const none = 'start>gate gate>loop loop>send gate>send:0:error';
    expect(warned([...steps('send'), loop, gate], none)).toEqual([
      notRun('gate', 'send', '"gate" has no error output. Remove the wire to "send".'),
    ]);
  });

  it('is fine where a handler leads on to a step of the normal path, in a loop too', () => {
    const back = 'start>pay pay>ship pay>fix:0:error fix>ship';
    expect(warned(steps('pay', 'ship', 'fix'), back)).toEqual([]);
    const deeper = 'start>pay start>pack pack>ship pay>fix:0:error fix>tell tell>ship';
    expect(warned(steps('pay', 'pack', 'ship', 'fix', 'tell'), deeper)).toEqual([]);
    const inRound = 'start>loop loop>pay pay>ship pay>fix:0:error fix>ship';
    expect(warned([...steps('pay', 'ship', 'fix'), loop], inRound)).toEqual([]);
  });

  it('is saved with a warning for such a wire too where the drawing ends a run once it has handled a failure', () => {
    const back = 'start>look look>pay pay>fix:0:error fix>pay';
    expect(warned(steps('look', 'pay', 'fix'), back)).toEqual([
      endsTheRun(
        'pay',
        'The error output of "pay" leads back to it, which makes a cycle: "pay" → "fix" → "pay". To try a step again, set its Retry on failure instead.',
      ),
      endsThere('pay', 'fix', 'pay'),
    ]);
    const shared = 'start>pay start>loop loop>send pay>fix:0:error send>mend:0:error fix>tell mend>tell';
    expect(warned([...steps('pay', 'send', 'fix', 'mend', 'tell'), loop], shared)).toEqual([
      endsTheRun(
        'pay',
        'Loop body must not merge back into the main flow ("tell") — connect after-loop steps to the loop\'s port 1.',
      ),
      endsThere('pay', 'fix', 'tell'),
    ]);
    const into = 'start>pay pay>send pay>fix:0:error fix>loop loop>send';
    expect(warned([...steps('pay', 'send', 'fix'), loop], into)).toContainEqual(
      endsTheRun('pay', 'Loop body must lead to dedicated steps, not one already in the main flow ("send").'),
    );
  });

  it('is saved with a warning where a step that runs after the failure reads what the failed one never gave', () => {
    const says = (id: string, text: string) =>
      node({ id, name: `Step ${id}`, parameters: { texts: [text] } });
    const flow = 'start>pay pay>ship pay>fix:0:error fix>ship';
    const reads = (text: string) => warned([says('pay', 'a'), says('fix', 'b'), says('ship', text)], flow);
    expect(reads('{{pay.id}}')).toEqual([
      [
        'reads_failed_step',
        'ship',
        'If "Step pay" fails, "Step ship" fails too. "Step ship" reads "id" from "Step pay", which failed. Write {{pay.id ?? ...}} to say what to use then.',
      ],
    ]);
    expect(reads('{{pay.id ?? "none"}} {{fix.id}} {{pay.error.message}}')).toEqual([]);
    expect(reads('{{pay.id ?? $vars.channel}}')).toEqual([]);
    for (const meantAsName of ['pay.any more??', 'pay.id??ship.id']) {
      expect(reads(`{{${meantAsName}}}`).map(([, , message]) => message)).toEqual([
        expect.stringContaining(`Write {{${meantAsName} ?? ...}} to say what to use then.`),
      ]);
    }
    const told = (text: string) => {
      const nodes = [
        node({ id: 'start', name: 'Start', node_type: 'orchestr:webhook', parameters: {} }),
        ...[says('pay', 'a'), says('fix', 'b'), says('ship', text)],
      ];
      const { warnings, ref_warnings } = validateForSave(doc({ nodes, edges: wires(flow) }), FACTS);
      return [...warnings, ...ref_warnings];
    };
    const spaced = (tight: string, meant: string) =>
      `"Step ship" uses ${tight}. Put a space on each side of ??: ${meant}`;
    expect(told('{{pay.id??"none"}}')).toEqual([spaced('{{pay.id??"none"}}', '{{pay.id ?? "none"}}')]);
    expect(told('{{pay.id??$vars.channel}}')).toEqual([
      spaced('{{pay.id??$vars.channel}}', '{{pay.id ?? $vars.channel}}'),
    ]);
    expect(told("{{pay.id ?? 'none'}}")).toEqual([
      expect.stringContaining("{{pay.id ?? 'none'}}, which can't be read. After ?? comes another reference"),
    ]);
    const beside = 'start>pay pay>ship pay>fix:0:error';
    expect(warned([says('pay', 'a'), says('fix', 'b'), says('ship', '{{pay.id}}')], beside)).toEqual([]);
  });

  it('says once how to write a ?? without spaces before the id of the trigger or of an agent’s tool', () => {
    const says = (id: string, text: string) =>
      node({ id, name: `Step ${id}`, parameters: { texts: [text] } });
    const agent = node({
      id: 'agent',
      name: 'Agent',
      node_type: 'orchestr:agent',
      parameters: { model: { provider: 'claude', model: 'claude-opus-4-8' }, input: 'go' },
    });
    const flow = 'start>pay pay>ship pay>fix:0:error fix>ship ship>agent agent>mail:0:tool';
    const told = (text: string) => {
      const start = node({ id: 'start', name: 'Start', node_type: 'orchestr:webhook', parameters: {} });
      const nodes = [start, says('pay', 'a'), says('fix', 'b'), says('ship', text), says('mail', 'm'), agent];
      const { warnings, ref_warnings } = validateForSave(doc({ nodes, edges: wires(flow) }), FACTS);
      return [...warnings.map(({ code }) => code), ...ref_warnings];
    };
    for (const next of ['mail.x', 'start.x']) {
      expect(told(`{{pay.id??${next}}}`)).toEqual([
        `"Step ship" uses {{pay.id??${next}}}. Put a space on each side of ??: {{pay.id ?? ${next}}}`,
      ]);
    }
    expect(told('{{pay.id??gone.x}}')).toEqual(['reads_failed_step']);
  });

  it('is saved with a warning where a step then waits long though nothing fails', () => {
    const approve = node({
      id: 'ok',
      name: 'ok',
      node_type: 'orchestr:wait_for_event',
      parameters: { topic: 'approval' },
    });
    const drawing = [...steps('get', 'log', 'pay', 'alert'), approve];
    const beside = 'start>get get>log start>ok ok>pay pay>alert:0:error';
    expect(warned(drawing, `${beside} alert>log`)).toEqual([
      [
        'waits_when_nothing_fails',
        'log',
        '"log" waits for "alert", which comes after "ok", also when nothing fails. To run "log" without that wait, lead the wire from "alert" to a copy of "log" instead.',
      ],
    ]);
    expect(warned(drawing, beside)).toEqual([]);
    expect(warned(drawing, `${beside} alert>log ok>log`)).toEqual([]);
  });

  describe('in a version that goes live', () => {
    const says = (id: string, text: string) => node({ id, name: id, parameters: { texts: [text] } });
    const drawn = (nodes: object[], edges: string, start = 'orchestr:webhook', parameters = {}) =>
      doc({
        nodes: [node({ id: 'start', name: 'Start', node_type: start, parameters }), ...nodes],
        edges: wires(edges),
      });
    const reading = [says('pay', 'a'), says('fix', 'b'), says('ship', '{{pay.id}}')];
    const rejoined = 'start>pay pay>ship pay>fix:0:error fix>ship';

    it.each([
      [
        'ends the run',
        'error_outputs_end_the_run',
        [...steps('pay', 'send', 'fix'), loop],
        'start>pay pay>send pay>fix:0:error fix>loop loop>send',
      ],
      [
        'is not followed',
        'error_wire_not_followed',
        [...steps('pay', 'send', 'alert'), loop],
        'start>pay start>loop loop>send pay>alert:0:error send>alert:0:error',
      ],
      ['leads to a step that fails too', 'reads_failed_step', reading, rejoined],
      [
        'makes a step wait',
        'waits_when_nothing_fails',
        [
          ...steps('get', 'log', 'pay', 'alert'),
          node({
            id: 'ok',
            name: 'ok',
            node_type: 'orchestr:wait_for_event',
            parameters: { topic: 'approval' },
          }),
        ],
        'start>get get>log start>ok ok>pay pay>alert:0:error alert>log',
      ],
    ])(
      'is told of as at its save, and keeps no version from going live, where it %s',
      (_, code, nodes, edges) => {
        const ir = drawn(nodes, edges);
        const { warnings } = validateForSave(ir, FACTS);
        expect(warnings.map((w) => w.code)).toContain(code);
        expect(liveVerdict(ir)).toEqual({ problem: null, warnings });
      },
    );

    it('is told of for a workflow others call too', () => {
      const tool = { tool_name: 'order', description: 'Takes an order', inputs: [] };
      const { problem, warnings } = liveVerdict(drawn(reading, rejoined, 'orchestr:tool_trigger', tool));
      expect([problem, warnings.map((w) => w.code)]).toEqual([null, ['reads_failed_step']]);
    });

    it('says itself that a run ends there where a save says it of the tool that is why', () => {
      const agent = node({
        id: 'agent',
        name: 'agent',
        node_type: 'orchestr:agent',
        parameters: { model: { provider: 'claude', model: 'claude-opus-4-8' }, input: 'go' },
      });
      const ir = doc({
        nodes: [...steps('pay', 'mail', 'alert'), agent],
        edges: wires('pay>agent agent>pay:0:tool mail>alert:0:error'),
      });
      expect(validateAuthoredIr(ir, FACTS).warnings.map((w) => w.code)).toEqual(['tool_not_given']);
      expect(liveVerdict(ir).warnings.map((w) => [w.code, w.node_id, w.message])).toEqual([
        endsTheRun(
          'mail',
          '"pay" can\'t be an agent\'s tool: it is a step of the flow too. Give the agent its own copy.',
        ),
      ]);
    });
  });

  it('is fine with steps of its own, also shared by steps beside each other, with a loop in them', () => {
    expect(
      warned(steps('pay', 'ship', 'fix', 'tell'), 'start>pay pay>ship pay>fix:0:error fix>tell'),
    ).toEqual([]);
    const shared = 'start>pay pay>ship pay>fix:0:error ship>fix:0:error fix>tell';
    expect(warned(steps('pay', 'ship', 'fix', 'tell'), shared)).toEqual([]);
    const inLane = 'start>pay pay>fix:0:error fix>loop loop>send loop>done:1';
    expect(warned([...steps('pay', 'fix', 'send', 'done'), loop], inLane)).toEqual([]);
  });

  it('says nothing of a step a loop is wired to beside the error output it belongs to', () => {
    expect(warned([...steps('pay', 'fix'), loop], 'start>loop loop>pay loop>fix pay>fix:0:error')).toEqual(
      [],
    );
  });
});

describe('a tool its agent is not given', () => {
  const agent = (id: string, name: string) =>
    node({
      id,
      name,
      node_type: 'orchestr:agent',
      parameters: { model: { provider: 'claude', model: 'claude-opus-4-8' }, input: 'go' },
    });
  const loop = (id: string) =>
    node({ id, name: id, node_type: 'orchestr:loop', parameters: { items: '["a"]' } });
  const nodes = [
    node({ id: 'start', name: 'Start', node_type: 'orchestr:webhook', parameters: {} }),
    node({ id: 'price', name: 'Get price' }),
    node({ id: 'stock', name: 'Get stock' }),
    node({ id: 'mail', name: 'Send mail' }),
    node({ id: 'log', name: 'Log' }),
    agent('agent', 'Agent'),
    agent('other', 'Other agent'),
    loop('each'),
    loop('round'),
  ];
  const drawn = (edges: string) => {
    const wired = wires(edges);
    const used = new Set(wired.flatMap((wire) => [wire.source_node_id, wire.target_node_id]));
    return doc({ nodes: nodes.filter(({ id }) => used.has(String(id))), edges: wired });
  };
  /** The tools the plan gives "Agent", in each place it stands in. */
  const given = (plan: DagPlan): unknown[][] =>
    plan.nodes.flatMap((step) => [
      ...(step.kind === 'agent' && step.id === 'agent'
        ? [step.tools.map((tool) => (tool.kind === 'action' ? tool.stepName : tool.name))]
        : []),
      ...childPlans(step).flatMap(given),
    ]);
  const step = 'it is a step of the flow too';
  /** What a run door says of it. */
  const told = (ir: Record<string, unknown>) => {
    const { errors, warnings } = validateAuthoredIr(ir, FACTS);
    expect(errors).toEqual([]);
    return warnings;
  };
  const refusedAtSave = (ir: Record<string, unknown>) =>
    validateForSave(ir, FACTS).errors.map(({ code, node_id, message }) => [code, node_id, message]);
  const inLoop = 'an agent in a loop has it as a tool too';
  const runsEnd = 'a run ends once an error output has handled a failure';

  it.each([
    ['on an error output', 'start>price price>mail price>agent:0:error agent>mail:0:tool', step],
    [
      'further on along an error output',
      'start>price price>mail price>log:0:error log>agent agent>mail:0:tool',
      step,
    ],
    ['in a loop, the step after it', 'start>each each>agent each>mail:1 agent>mail:0:tool', step],
    ['in a loop in a loop', 'start>round round>each each>agent round>mail:1 agent>mail:0:tool', step],
    [
      'on an error output, the step in a loop',
      'start>price start>each each>mail price>agent:0:error agent>mail:0:tool',
      step,
    ],
    [
      'on an error output, an agent in a loop having it',
      'start>price start>each each>other other>mail:0:tool price>agent:0:error agent>mail:0:tool',
      inLoop,
    ],
  ])('is named as it is saved: the agent %s', (_, edges, why) => {
    const ir = drawn(edges);
    expect(refusedAtSave(ir)).toEqual([]);
    expect(told(ir)).toEqual([
      {
        code: 'tool_not_given',
        node_id: 'agent',
        node_name: 'Agent',
        node_type: 'orchestr:agent',
        message: `"Agent" can't use "Send mail": ${why}. Give "Agent" its own copy.${edges.includes(':error') ? ` Until then ${runsEnd}.` : ''}`,
      },
    ]);
    expect(given(compileForRun(ir as unknown as WorkflowIR))).toEqual([[]]);
  });

  const own = `"Agent" can't use "Get price": ${step}. Give "Agent" its own copy.`;
  const others = 'Give "Other agent" its own copy.';

  it.each([
    ['its only one', 'start>price price>agent agent>price:0:tool', [own], ['price', 'agent']],
    [
      'with another',
      'start>price price>agent agent>price:0:tool agent>mail:0:tool',
      [`${own} Until then the agent gets none of its tools and "Send mail" runs without being asked.`],
      ['price', 'mail', 'agent'],
    ],
    [
      'before a loop with the agent in it',
      'start>price price>each each>log log>agent agent>price:0:tool agent>mail:0:tool',
      [
        `${own} Until then the agent gets none of its tools, "Send mail" runs without being asked, and the steps of a loop run outside it.`,
      ],
      ['price', 'mail', 'log', 'each', 'agent'],
    ],
    [
      'before a loop, its only one',
      'start>price price>each each>agent agent>price:0:tool',
      [`${own} Until then the steps of a loop run outside it.`],
      ['price', 'agent', 'each'],
    ],
    [
      'the first in a loop',
      'start>each each>price price>agent agent>price:0:tool agent>mail:0:tool',
      [`${own} Until then the agent gets none of its tools and "Send mail" runs without being asked.`],
      ['each', 'price', 'mail', 'agent'],
    ],
    [
      'the first on an error output',
      'start>stock stock>price:0:error price>agent agent>price:0:tool agent>mail:0:tool',
      [
        `${own} Until then the agent gets none of its tools, "Send mail" runs without being asked, and ${runsEnd}.`,
      ],
      ['stock', 'price', 'mail', 'agent'],
    ],
    [
      'with a later step of the flow and another',
      'start>price price>log log>agent agent>log:0:tool agent>price:0:tool agent>mail:0:tool',
      [
        `"Agent" can't use "Log": ${step}. Give "Agent" its own copy.`,
        `${own} Until then the agent gets none of its tools and "Send mail" runs without being asked.`,
      ],
      ['price', 'log', 'mail', 'agent'],
    ],
    [
      'the tool of an agent further on too',
      'start>price price>agent agent>other other>price:0:tool agent>price:0:tool agent>mail:0:tool',
      [
        `${own} Until then the agent gets none of its tools and "Send mail" runs without being asked.`,
        `"Other agent" can't use "Get price": ${step}. ${others}`,
      ],
      ['price', 'mail', 'agent', 'other'],
    ],
    [
      'the tool of an agent further on, this one having a later step',
      'start>price price>log log>agent agent>other agent>log:0:tool other>price:0:tool',
      [
        `"Agent" can't use "Log": ${step}. Give "Agent" its own copy.`,
        `"Other agent" can't use "Get price": ${step}. ${others}`,
      ],
      ['price', 'log', 'agent', 'other'],
    ],
    [
      'the tool of an agent further on',
      'start>price price>agent agent>other agent>mail:0:tool other>price:0:tool',
      [
        `"Agent" can't use its tools: "Get price" is a step of the flow and a tool of "Other agent" at once. ${others} Until then "Send mail" runs without being asked.`,
        `"Other agent" can't use "Get price": ${step}. ${others}`,
      ],
      ['price', 'mail', 'agent', 'other'],
    ],
    [
      'the first on an error output, and the tool of an agent further on',
      'start>stock stock>price:0:error price>agent agent>other agent>mail:0:tool other>price:0:tool',
      [
        `"Agent" can't use its tools: "Get price" is a step of the flow and a tool of "Other agent" at once. ${others} Until then "Send mail" runs without being asked.`,
        `"Other agent" can't use "Get price": ${step}. ${others} Until then ${runsEnd}.`,
      ],
      ['stock', 'price', 'mail', 'agent', 'other'],
    ],
    [
      'with one an agent beside it has',
      'start>price price>agent start>other agent>price:0:tool agent>mail:0:tool other>mail:0:tool',
      [`${own} Until then the agent gets none of its tools.`],
      ['price', 'agent', 'other'],
    ],
  ])('leaves the agent without tools where it is the first step: %s', (_, edges, said, runs) => {
    const ir = drawn(edges);
    expect(told(ir).map((w) => [w.code, w.message])).toEqual(said.map((m) => ['tool_not_given', m]));
    const onError = edges.includes(':error');
    expect(refusedAtSave(ir)).toEqual(
      onError
        ? []
        : [
            [
              'invalid_workflow_structure',
              'price',
              '"Get price" can\'t be an agent\'s tool: it is a step of the flow too. Give the agent its own copy.',
            ],
          ],
    );
    const plan = compileForRun(ir as unknown as WorkflowIR);
    expect(given(plan)).toEqual([[]]);
    const steps = (scope: DagPlan): string[] =>
      scope.nodes.flatMap((one) => [one.id, ...childPlans(one).flatMap(steps)]);
    expect(steps(plan).sort()).toEqual([...runs].sort());
  });

  const notFollowed = (from: string, tool: string, holder: string) =>
    `The wire from "${from}" to "${tool}" isn't followed: "${tool}" is a tool of "${holder}" and runs only when the agent asks. If it should run as a step too, give "${holder}" its own copy.`;
  const endsRuns = (from: string, tool: string, holder: string) =>
    notFollowed(from, tool, holder).replace(
      /If it should.*/,
      `Remove the wire. If "${tool}" should run as a step too, give "${holder}" its own copy instead. Until then ${runsEnd}.`,
    );

  it.each([
    [
      'the trigger',
      'start>price start>agent agent>price:0:tool',
      [notFollowed('Start', 'Get price', 'Agent')],
      [['Get price']],
    ],
    [
      'the trigger and an error output',
      'start>price start>mail price>mail:0:error price>agent:0:error agent>mail:0:tool',
      [endsRuns('Start', 'Send mail', 'Agent'), endsRuns('Get price', 'Send mail', 'Agent')],
      [['Send mail']],
    ],
    [
      'the loop around the agent',
      'start>each each>agent each>mail agent>mail:0:tool',
      [notFollowed('each', 'Send mail', 'Agent')],
      [['Send mail']],
    ],
    [
      "the error output the agent's own way begins with",
      'start>price price>mail:0:error price>agent:0:error agent>mail:0:tool',
      [endsRuns('Get price', 'Send mail', 'Agent')],
      [['Send mail']],
    ],
    [
      'that error output, beside a step whose failure is handled too',
      'start>price start>stock price>agent:0:error price>mail:0:error agent>mail:0:tool stock>log:0:error',
      [endsRuns('Get price', 'Send mail', 'Agent')],
      [['Send mail']],
    ],
    [
      'a loop beside an agent that lacks the tool',
      'start>price start>each each>other each>mail other>mail:0:tool price>agent:0:error agent>mail:0:tool',
      [
        endsRuns('each', 'Send mail', 'Other agent'),
        `"Agent" can't use "Send mail": ${step}. Give "Agent" its own copy. Until then ${runsEnd}.`,
      ],
      [[]],
    ],
  ])('is no step, so the wire to it from %s is named', (_, edges, said, has) => {
    const ir = drawn(edges);
    expect(told(ir).map((w) => w.message)).toEqual(said);
    expect(given(compileForRun(ir as unknown as WorkflowIR))).toEqual(has);
  });

  it('is told of again by the edit that makes its wire end runs, though the wire was there before', () => {
    const before =
      'start>each each>agent agent>mail:0:tool start>price price>agent:0:error price>mail:0:error';
    const after = before.replace('start>price', 'each>price');
    expect(told(drawn(before)).map((w) => w.message)).toContain(
      notFollowed('Get price', 'Send mail', 'Agent'),
    );
    const { warnings } = verdictSince(warnedOf(drawn(before), FACTS), drawn(after), FACTS);
    expect(warnings.map((w) => w.message)).toEqual([endsRuns('Get price', 'Send mail', 'Agent')]);
  });

  it('counts the tools that run without being asked where there are many', () => {
    const more = ['a', 'b', 'c', 'd'].map((id) => node({ id, name: id }));
    const ir = drawn('start>price price>agent agent>price:0:tool');
    const edges = [
      ...wires('start>price price>agent agent>price:0:tool'),
      ...wires('agent>a:0:tool agent>b:0:tool agent>c:0:tool agent>d:0:tool'),
    ];
    expect(
      validateAuthoredIr(
        { ...ir, nodes: [...nodes.slice(0, 2), nodes[5]!, ...more], edges },
        FACTS,
      ).warnings.map((w) => w.message),
    ).toEqual([
      `${own} Until then the agent gets none of its tools and "a", "b", and 2 more run without being asked.`,
    ]);
  });

  it('is named once where its wire is drawn twice', () => {
    const ir = drawn('start>price price>agent agent>price:0:tool');
    const [again] = wires('agent>price:0:tool');
    const twice = {
      ...ir,
      edges: [...wires('start>price price>agent agent>price:0:tool'), { ...again, id: 'again' }],
    };
    expect(validateAuthoredIr(twice, FACTS).warnings.map((w) => w.message)).toEqual([own]);
  });

  it.each([
    ['a step that is gone, which still saves', 'start>price price>agent price>gone agent>gone:0:tool', []],
    [
      'the trigger, which is refused',
      'start>price price>agent agent>start:0:tool',
      ['tool_edge_ineligible_target'],
    ],
  ])('is not told of %s', (_, edges, errors) => {
    const report = validateAuthoredIr({ ...drawn(edges), edges: wires(edges) }, FACTS);
    expect(report.errors.map((e) => e.code)).toEqual(errors);
    expect(report.warnings.filter((w) => w.code !== 'dangling_edge')).toEqual([]);
  });

  it('is not taken by a step in a loop that is no agent, whose tool wire no run follows', () => {
    const ir = drawn('start>price start>each each>log log>mail:0:tool price>agent:0:error agent>mail:0:tool');
    expect(validateAuthoredIr(ir, FACTS).warnings.map((w) => w.code)).toEqual(['wire_not_followed']);
    expect(given(compileForRun(ir as unknown as WorkflowIR))).toEqual([['Send mail']]);
  });

  it.each([
    ['on an error output', 'start>price price>mail price>agent:0:error', ` Until then ${runsEnd}.`],
    ['in a loop in a loop', 'start>round round>each each>agent round>mail:1', ''],
  ])('is named alone, beside those the agent has %s', (_, flow, then) => {
    const ir = drawn(`${flow} agent>log:0:tool agent>mail:0:tool agent>stock:0:tool`);
    expect(told(ir).map((w) => w.message)).toEqual([
      `"Agent" can't use "Send mail": ${step}. Give "Agent" its own copy.${then}`,
    ]);
    expect(given(compileForRun(ir as unknown as WorkflowIR))).toEqual([['Log', 'Get stock']]);
  });

  it.each([
    ['its own', 'start>price price>log price>agent:0:error agent>mail:0:tool', 1],
    ['its own, in a loop', 'start>each each>agent each>log:1 agent>mail:0:tool', 1],
    [
      "another agent's in the same loop",
      'start>each each>agent each>other agent>mail:0:tool other>mail:0:tool',
      1,
    ],
    [
      'its own, where two failures lead to it',
      'start>price price>stock price>agent:0:error stock>agent:0:error agent>mail:0:tool',
      1,
    ],
  ])('is not named where the agent has it: %s', (_, edges, places) => {
    const ir = drawn(edges);
    expect(told(ir)).toEqual([]);
    expect(given(compileForRun(ir as unknown as WorkflowIR))).toEqual(
      Array.from({ length: places }, () => ['Send mail']),
    );
  });

  it('is told of the run that ends where the agent has it, and it handles a failure too', () => {
    const ir = drawn('start>price start>stock stock>mail:0:error price>agent:0:error agent>mail:0:tool');
    expect(told(ir).map((w) => [w.code, w.message.split('is drawn: ')[1]])).toEqual([
      [
        'error_outputs_end_the_run',
        '"Send mail" can\'t be an agent\'s tool: it is a step of the flow too. Give the agent its own copy. Change that, and runs go on.',
      ],
    ]);
    expect(given(compileForRun(ir as unknown as WorkflowIR))).toEqual([['Send mail']]);
  });
});

describe('a chat that waits longer than it is waited for', () => {
  const wait = (id: string, seconds: unknown) =>
    node({
      id,
      name: id,
      node_type: 'orchestr:wait_for_duration',
      parameters: { amount: typeof seconds === 'number' ? seconds / 60 : seconds, unit: 'minutes' },
    });
  const decision = (parameters: object = {}, id = 'approve') =>
    node({
      id,
      name: id,
      node_type: 'orchestr:wait_for_event',
      parameters: { topic: 'approval', ...parameters },
    });
  const reply = node({ id: 'reply', name: 'reply' });
  const router = node({
    id: 'if',
    name: 'if',
    node_type: 'orchestr:if',
    parameters: { left: '{{trigger.chatInput}}', op: 'eq', right: 'a' },
  });
  const saved = (nodes: object[], edges: string, trigger = 'orchestr:chat') => {
    const start = node({ id: 'start', name: 'Start', node_type: trigger, parameters: {} });
    return validateAuthoredIr(doc({ nodes: [start, ...nodes], edges: wires(edges) }), FACTS);
  };
  const warned = (...args: Parameters<typeof saved>) => {
    const report = saved(...args);
    expect(report.errors).toEqual([]);
    return report.warnings.filter((w) => w.code === 'chat_waits_too_long').map((w) => w.node_id);
  };

  it('is saved with a warning that names the Wait and says what a visitor gets', () => {
    expect(saved([wait('wait', 30), reply], 'start>wait wait>reply').warnings).toEqual([
      {
        code: 'chat_waits_too_long',
        node_id: 'wait',
        node_name: 'wait',
        node_type: 'orchestr:wait_for_duration',
        message:
          'When this chat reaches "wait", visitors get no reply: a chat replies when its whole run is over, and stops waiting after 30 seconds. The run goes on.',
      },
    ]);
    expect(warned([wait('wait', 29), reply], 'start>wait wait>reply')).toEqual([]);
    expect(warned([wait('wait', 60), reply], 'start>wait wait>reply', 'orchestr:webhook')).toEqual([]);
  });

  it('is warned about beside the reply, on one way of an If, in a loop and on an error output', () => {
    expect(warned([wait('wait', 60), reply], 'start>reply start>wait')).toEqual(['wait']);
    expect(warned([router, wait('wait', 60), reply], 'start>if if>reply if>wait:1')).toEqual(['wait']);
    const loop = node({
      id: 'loop',
      name: 'loop',
      node_type: 'orchestr:loop',
      parameters: { items: '["a"]' },
    });
    expect(warned([loop, wait('wait', 60), reply], 'start>loop loop>wait loop>reply:1')).toEqual(['wait']);
    expect(warned([reply, wait('wait', 60)], 'start>reply reply>wait:0:error')).toEqual(['wait']);
  });

  it('counts the Waits one after another, also into a loop, and not those side by side', () => {
    const two = [wait('one', 20), wait('two', 20), reply];
    const inARow = saved(two, 'start>one one>two two>reply').warnings;
    expect(inARow.map((w) => w.node_id)).toEqual(['two']);
    expect(inARow[0]!.message).toContain('after 30 seconds. The Waits before it count too. The run goes on.');
    expect(warned(two, 'start>one start>two one>reply two>reply')).toEqual([]);
    const loop = node({
      id: 'loop',
      name: 'loop',
      node_type: 'orchestr:loop',
      parameters: { items: '["a"]' },
    });
    expect(warned([...two, loop], 'start>one one>loop loop>two loop>reply:1')).toEqual(['two']);
  });

  it('counts the longest of the ways a step always waits for', () => {
    const met = [wait('one', 20), reply, wait('two', 20)];
    expect(warned(met, 'start>one start>reply one>two reply>two')).toEqual(['two']);
    const chosen = [router, wait('one', 20), reply, wait('two', 20)];
    expect(warned(chosen, 'start>if if>one if>reply:1 one>two reply>two')).toEqual([]);
    expect(warned(chosen, 'start>if start>one if>reply:1 one>two reply>two')).toEqual(['two']);
  });

  it('is quiet where a shorter way can still reply in time, and does not add up the rounds of a loop', () => {
    const ways = [router, wait('one', 20), wait('two', 20), reply];
    expect(warned(ways, 'start>if if>one if>two:1 one>two two>reply')).toEqual([]);
    const loop = node({
      id: 'loop',
      name: 'loop',
      node_type: 'orchestr:loop',
      parameters: { items: '["a", "b", "c"]' },
    });
    expect(warned([loop, wait('wait', 20), reply], 'start>loop loop>wait loop>reply:1')).toEqual([]);
  });

  it('is warned about for a decision that may take longer, not for one given up in time', () => {
    const asked = saved([decision(), reply], 'start>approve approve>reply').warnings;
    expect(asked.map((w) => w.message)).toEqual([
      'When this chat reaches "approve", visitors get a reply only if its decision comes in time: a chat replies when its whole run is over, and stops waiting after 30 seconds. The run goes on.',
    ]);
    const short = decision({ timeout_ms: 20_000 });
    expect(warned([short, reply], 'start>approve approve>reply')).toEqual([]);
    expect(warned([wait('wait', 20), short, reply], 'start>wait wait>approve approve>reply')).toEqual([
      'approve',
    ]);
  });

  it('counts the longest each decision can take, and says when only a decision makes it late', () => {
    const twenty = { timeout_ms: 20_000 };
    const row = [decision(twenty, 'one'), decision(twenty, 'two'), reply];
    const asked = saved(row, 'start>one one>two two>reply').warnings;
    expect(asked.map((w) => [w.node_id, w.message])).toEqual([
      [
        'two',
        'When this chat reaches "two", visitors get a reply only if its decision comes in time: a chat replies when its whole run is over, and stops waiting after 30 seconds. The Waits and decisions before it count too. The run goes on.',
      ],
    ]);
    const after = saved([decision(twenty), wait('wait', 20), reply], 'start>approve approve>wait wait>reply');
    expect(after.warnings.map((w) => [w.node_id, w.message])).toEqual([
      [
        'wait',
        'When this chat reaches "wait", visitors get a reply only if the decision before it comes in time: a chat replies when its whole run is over, and stops waiting after 30 seconds. The run goes on.',
      ],
    ]);
  });

  it('names a Wait that is always too long, not a decision before it', () => {
    const asked = saved([decision(), wait('wait', 60), reply], 'start>approve approve>wait wait>reply');
    expect(asked.warnings.map((w) => w.node_id)).toEqual(['wait']);
    expect(asked.warnings[0]!.message).toContain('visitors get no reply:');
  });

  it('needs no judging for a time that is a reference: such a Wait is refused', () => {
    const report = saved([wait('wait', '{{trigger.minutes}}'), reply], 'start>wait wait>reply');
    expect(report.errors.map((e) => e.message)).toEqual([expect.stringContaining('needs an "amount"')]);
    expect(report.warnings).toEqual([]);
  });
});

describe('a step whose id is a name the run fills in', () => {
  const start = node({ id: 'start', name: 'Start', node_type: 'orchestr:trigger', parameters: {} });
  const loop = node({
    id: 'each',
    name: 'Each order',
    node_type: 'orchestr:loop',
    parameters: { items: '{{trigger.orders}}' },
  });
  const link = (source: string, target: string, port_type = 'main') => ({
    id: `${source}-${target}`,
    source_node_id: source,
    source_port: 0,
    target_node_id: target,
    target_port: 0,
    port_type,
  });
  const always = doc({
    nodes: [start, node({ id: 'trigger', name: 'Send mail' })],
    edges: [link('start', 'trigger')],
  });
  const seldom = doc({
    nodes: [start, node(), node({ id: 'trigger', name: 'Send mail' })],
    edges: [link('start', 'say'), link('say', 'trigger', 'error')],
  });
  const inLoop = doc({
    nodes: [start, loop, node({ id: 'item', name: 'Send mail' })],
    edges: [link('start', 'each'), link('each', 'item')],
  });

  it.each([
    ['trigger', "the name every run keeps the trigger's data under", always],
    ['trigger', "the name every run keeps the trigger's data under", seldom],
    ['item', 'a name the loop "Each order" fills in itself', inLoop],
  ])('called %s is saved with a warning that names it: %s', (id, why, ir) => {
    const report = validateForSave(ir, FACTS);
    expect(report).toMatchObject({ valid: true, errors: [] });
    expect(report.warnings).toEqual([
      {
        code: 'reserved_node_id',
        node_id: id,
        node_name: 'Send mail',
        node_type: 'text.concat',
        message: expect.stringContaining(`"Send mail" can't run, because its id, "${id}", is ${why}. `),
      },
    ]);
  });

  it('keeps a version from going live only where every live run reaches it', () => {
    const { warnings } = validateForSave(always, FACTS);
    expect(liveVerdict(always)).toEqual({ problem: warnings[0], warnings });
    for (const ir of [seldom, inLoop]) {
      expect(liveVerdict(ir)).toEqual({ problem: null, warnings: validateForSave(ir, FACTS).warnings });
    }
    expect(liveVerdict(doc())).toEqual({ problem: null, warnings: [] });
  });
});

describe('a wire from an output its step does not have', () => {
  const equals = (right: string) => ({ left: '{{trigger.kind}}', op: 'eq', right });
  const sources: Record<string, Record<string, unknown>> = {
    'orchestr:if': equals('a'),
    'orchestr:switch': { cases: [equals('a'), equals('b')] },
    'orchestr:loop': { items: '["one"]' },
    'text.concat': { texts: ['before'], separator: '' },
  };
  const wired = (type: string, port: unknown, parameters = sources[type]) =>
    doc({
      nodes: [
        node({ id: 'route', name: 'Route', node_type: type, parameters }),
        node({ id: 'sales', name: 'Tell sales', parameters: { texts: ['reached'], separator: '' } }),
      ],
      edges: [
        { id: 'e', source_node_id: 'route', source_port: port, target_node_id: 'sales', target_port: 0 },
      ],
    });
  const warned = (ir: Record<string, unknown>): string[] => {
    const report = validateAuthoredIr(ir, FACTS);
    expect(report.errors).toEqual([]);
    return report.warnings.filter((w) => w.code === 'wire_not_followed').map((w) => w.message);
  };

  /** Whether a run gets over the wire, whichever way the If or the Switch goes. */
  const followed = async (ir: Record<string, unknown>): Promise<boolean> => {
    let reached = false;
    const interpreter = new DagInterpreter({
      key: 'spy',
      runAction: ({ props }) => {
        reached ||= JSON.stringify(props).includes('reached');
        return Promise.resolve({ output: {} });
      },
      enableTrigger: () => Promise.resolve(),
      pollTrigger: () => Promise.resolve({ events: [], more: false }),
      disableTrigger: () => Promise.resolve(),
    });
    for (const kind of ['a', 'b', 'c']) {
      const plan = compileForRun(ir as unknown as WorkflowIR);
      await interpreter.run(plan, { externalUserId: 'u', initialScope: { trigger: { kind } } });
    }
    return reached;
  };

  it.each(Object.keys(sources))('of %s is warned about exactly when no run follows it', async (type) => {
    const answers = [];
    for (const port of [0, 1, 2, 3, -1, 0.5, '1', null, undefined]) {
      const ir = wired(type, port);
      answers.push([port, warned(ir).length === 0, await followed(ir)]);
    }
    expect(answers).toEqual(answers.map(([port, , runs]) => [port, runs, runs]));
    const lost = answers.filter(([, , runs]) => !runs).length;
    expect(lost).toBe({ 'orchestr:if': 7, 'orchestr:switch': 6 }[type] ?? 0);
  });

  it('is named with both steps and the outputs there are', () => {
    const one = { cases: [equals('a')] };
    expect(validateAuthoredIr(wired('orchestr:switch', 3, one), FACTS).warnings).toEqual([
      {
        code: 'wire_not_followed',
        node_id: 'route',
        node_name: 'Route',
        node_type: 'orchestr:switch',
        message:
          'The wire from output 3 of "Route" to "Tell sales" isn\'t followed: "Route" has outputs 0 to 1.',
      },
    ]);
    expect(warned(wired('orchestr:if', undefined))).toEqual([
      'The wire from "Route" to "Tell sales" isn\'t followed: it doesn\'t say which output it leaves by, and "Route" has outputs 0 to 1.',
    ]);
  });

  it('is not named when it is no wire of the flow, or leads to a step that is gone, which is said already', () => {
    const ir = wired('orchestr:switch', 3);
    const [edge] = ir.edges as Record<string, unknown>[];
    expect(warned({ ...ir, edges: [{ ...edge, port_type: 'tool' }] })).not.toContainEqual(
      expect.stringContaining('from output'),
    );
    expect(warned({ ...ir, edges: [{ ...edge, target_node_id: 'gone' }] })).toEqual([]);
  });

  const asTool = (ir: Record<string, unknown>) => ({
    ...ir,
    edges: (ir.edges as Record<string, unknown>[]).map((edge) => ({ ...edge, port_type: 'tool' })),
  });

  it.each([...Object.keys(sources), 'orchestr:trigger'])(
    'of %s is named when it is a tool wire, and a run goes on as if it were not there',
    async (type) => {
      const ir = asTool(wired(type, 0));
      expect(warned(ir)).toEqual([
        'The tool wire from "Route" to "Tell sales" isn\'t followed: only an AI Agent has tools, so a run goes on as if it weren\'t there.',
      ]);
      expect(compileForRun(ir as unknown as WorkflowIR)).toEqual(
        compileForRun({ ...ir, edges: [] } as unknown as WorkflowIR),
      );
      expect(await followed(ir)).toBe(true);
    },
  );

  it('is not named when an agent has the tool, or the tool wire leads to a step that is gone', () => {
    const agent = asTool(wired('orchestr:agent', 0, { prompt: 'Tell them' }));
    expect(warned(agent)).toEqual([]);
    const [edge] = asTool(wired('orchestr:if', 0)).edges;
    expect(warned({ ...agent, edges: [{ ...edge, target_node_id: 'gone' }] })).toEqual([]);
    const gone = { ...wired('orchestr:if', 0), edges: [{ ...edge, target_node_id: 'gone' }] };
    expect(warned(gone)).toEqual([]);
  });
});

describe('a wire of a loop to a step of a loop inside it', () => {
  const FULL = '["a"]';
  const each = (id: string, items = FULL) =>
    node({ id, name: `Each ${id}`, node_type: 'orchestr:loop', parameters: { items } });
  const until = (id: string) =>
    node({
      id,
      name: `Each ${id}`,
      node_type: 'orchestr:loop',
      parameters: { mode: 'while', condition: { left: 'a', op: 'eq', right: 'b' }, max_iterations: 2 },
    });
  const said = (id: string) => node({ id, name: id, parameters: { texts: [`${id} ran`], separator: '' } });
  const warned = (nodes: object[], edges: string) => {
    const report = validateAuthoredIr(doc({ nodes, edges: wires(edges) }), FACTS);
    expect(report.errors).toEqual([]);
    return report.warnings.map((w) => [w.code, w.node_id, w.message]);
  };
  const notFollowed = (loop: string, step: string, inner: string) => [
    'wire_not_followed',
    loop,
    `The wire from "Each ${loop}" to "${step}" isn't followed: "${step}" is inside the loop "Each ${inner}", so only steps in that loop can lead to it. Remove the wire, or give "Each ${loop}" its own copy of "${step}".`,
  ];

  it('is warned about, to the first step inside or a later one, whatever kind of loop it is', () => {
    const wired = 'order>line line>send order>send';
    expect(warned([each('order'), each('line'), said('send')], wired)).toEqual([
      notFollowed('order', 'send', 'line'),
    ]);
    expect(warned([each('order'), until('line'), said('send')], wired)).toEqual([
      notFollowed('order', 'send', 'line'),
    ]);
    const later = 'order>line line>send send>log order>log';
    expect(warned([each('order'), each('line'), said('send'), said('log')], later)).toEqual([
      notFollowed('order', 'log', 'line'),
    ]);
  });

  it('names the innermost loop the step is in, for every loop around it that has such a wire', () => {
    const three = [each('shop'), each('order'), each('line'), said('send')];
    expect(warned(three, 'shop>order order>line line>send shop>send order>send')).toEqual([
      notFollowed('shop', 'send', 'line'),
      notFollowed('order', 'send', 'line'),
    ]);
  });

  it('is warned about where the loop inside stands on an error output', () => {
    const nodes = [each('order'), said('pay'), each('line'), said('send')];
    expect(warned(nodes, 'order>pay pay>line:0:error line>send order>send')).toEqual([
      notFollowed('order', 'send', 'line'),
    ]);
  });

  it('is never warned about where the step is the loop’s own, comes after it, or is the loop inside itself', () => {
    const nodes = [each('order'), said('pay'), each('line'), said('send'), said('done')];
    expect(warned(nodes, 'order>pay order>line pay>line line>send order>done:1')).toEqual([]);
  });

  it('is never warned about where the step comes after the loop inside, in the rounds of the one around it', () => {
    const [order, line, send, done] = [each('order'), each('line'), said('send'), said('done')];
    expect(warned([order, line, send, done], 'order>line line>send line>done:1')).toEqual([]);
    expect(warned([order, line, done], 'order>line line>done:1')).toEqual([]);
    const three = [each('shop'), order, line, send, done, said('log')];
    expect(warned(three, 'shop>order order>line line>send line>done:1 order>log:1')).toEqual([]);
    expect(warned(three, 'shop>order order>line line>send line>done:1 order>log:1 shop>done')).toEqual([
      notFollowed('shop', 'done', 'order'),
    ]);
  });

  it('is refused where it leaves the loop by its other output, and warned about as a tool wire where it is one', () => {
    const nodes = [each('order'), each('line'), said('send')];
    const after = doc({ nodes, edges: wires('order>line line>send order>send:1') });
    expect(validateAuthoredIr(after, FACTS).errors).toEqual([
      expect.objectContaining({ message: expect.stringContaining('must not merge back into the main flow') }),
    ]);
    expect(warned(nodes, 'order>line line>send order>send:0:tool')).toEqual([
      ['wire_not_followed', 'order', expect.stringContaining('The tool wire from "Each order" to "send"')],
    ]);
  });

  it('is warned about because no run follows it: the step runs only in the rounds of the loop inside', async () => {
    const ran = async (items: string): Promise<number> => {
      let sent = 0;
      const interpreter = new DagInterpreter({
        key: 'spy',
        runAction: ({ props }) => {
          if (JSON.stringify(props).includes('send ran')) sent += 1;
          return Promise.resolve({ output: {} });
        },
        enableTrigger: () => Promise.resolve(),
        pollTrigger: () => Promise.resolve({ events: [], more: false }),
        disableTrigger: () => Promise.resolve(),
      });
      const nodes = [each('order'), each('line', items), said('send')];
      const ir = doc({ nodes, edges: wires('order>line line>send order>send') });
      await interpreter.run(compileForRun(ir as unknown as WorkflowIR), { externalUserId: 'u' });
      return sent;
    };
    expect(await Promise.all([ran('[]'), ran(FULL)])).toEqual([0, 1]);
  });
});

describe('the warnings an edit brings', () => {
  const equals = (right: string) => ({ left: '{{trigger.kind}}', op: 'eq', right });
  const start = (type: string) => node({ id: 'start', name: 'Start', node_type: type, parameters: {} });
  const long = node({
    id: 'wait',
    name: 'Wait for finance',
    node_type: 'orchestr:wait_for_duration',
    parameters: { amount: 2, unit: 'hours' },
  });
  const say = (id: string, text = 'hi') =>
    node({ id, name: id, parameters: { texts: [text], separator: '' } });
  const route = (...cases: string[]) =>
    node({
      id: 'route',
      name: 'Route',
      node_type: 'orchestr:switch',
      parameters: { cases: cases.map(equals) },
    });
  const wire = (source: string, target: string, port = 0, lane = 'main') => ({
    id: `${source}-${target}`,
    source_node_id: source,
    source_port: port,
    target_node_id: target,
    target_port: 0,
    port_type: lane,
  });
  const chat = doc({ nodes: [start('orchestr:chat'), long], edges: [wire('start', 'wait')] });
  const brought = (before: Record<string, unknown>, after: Record<string, unknown>, facts = FACTS) => {
    const { warnings, ref_warnings, may_be_older } = verdictSince(warnedOf(before, facts), after, facts);
    return { warnings: warnings.map((w) => w.message), ref_warnings, may_be_older };
  };
  const NOTHING = { warnings: [], ref_warnings: [], may_be_older: false };

  it('are none for what the document warned of before, also when the step has another name by now', () => {
    const more = {
      ...chat,
      nodes: [start('orchestr:chat'), { ...long, name: 'Finance decides' }, say('reply')],
      edges: [wire('start', 'wait'), wire('wait', 'reply')],
    };
    expect(validateAuthoredIr(more, FACTS).warnings).toHaveLength(1);
    expect(brought(chat, more)).toEqual(NOTHING);
    expect(brought(chat, chat)).toEqual(NOTHING);
  });

  it("name a variable the workspace doesn't have with the edit that first uses it, and with none after", () => {
    const uses = (...steps: ReturnType<typeof say>[]) => ({
      ...chat,
      nodes: [start('orchestr:trigger'), ...steps],
    });
    const used = uses(say('post', '{{$vars.gone}}'));
    expect(brought(uses(say('post')), used).ref_warnings).toEqual([
      expect.stringContaining('this workspace has no variable "gone"'),
    ]);
    expect(brought(used, uses({ ...say('post', 'To {{$vars.gone}}'), name: 'Tell sales' }))).toEqual(NOTHING);
    expect(brought(used, uses(say('post', '{{$vars.gone}}'), say('next')))).toEqual(NOTHING);
  });

  it('name a step that was there before when the edit is what makes a save warn of it', () => {
    const manual = { ...chat, nodes: [start('orchestr:trigger'), long] };
    expect(brought(manual, chat)).toEqual({
      ...NOTHING,
      warnings: [expect.stringContaining('When this chat reaches "Wait for finance", visitors get no reply')],
    });
  });

  it('are about each wire by itself: one that led nowhere before is not named, however it is worded now', () => {
    const steps = ['a', 'b', 'c', 'old'].map((id) => say(id));
    const edges = [wire('route', 'a'), wire('route', 'b', 1), wire('route', 'c', 2), wire('route', 'old', 5)];
    const three = doc({ nodes: [route('x', 'y', 'z'), ...steps], edges });
    const one = { ...three, nodes: [route('x'), ...steps] };
    expect(validateAuthoredIr(three, FACTS).warnings.map((w) => w.message)).toEqual([
      'The wire from output 5 of "Route" to "old" isn\'t followed: "Route" has outputs 0 to 3.',
    ]);
    expect(brought(three, one).warnings).toEqual([
      'The wire from output 2 of "Route" to "c" isn\'t followed: "Route" has outputs 0 to 1.',
    ]);
  });

  it.each([
    ['another output', wire('route', 'old', 6), 'The wire from output 6 of "Route" to "old"'],
    ['another step at its end', wire('route', 'a', 5), 'The wire from output 5 of "Route" to "a"'],
    ['another step at its start', wire('other', 'old', 5), 'The wire from output 5 of "Other" to "old"'],
    ['a tool wire', wire('route', 'old', 5, 'tool'), 'The tool wire from "Route" to "old"'],
  ])('name a wire that leads nowhere in place of one that did: %s', (_, instead, said) => {
    const nodes = [route('x'), { ...route('x'), id: 'other', name: 'Other' }, say('a'), say('old')];
    const before = doc({ nodes, edges: [wire('route', 'old', 5)] });
    expect(brought(before, { ...before, edges: [instead] }).warnings).toEqual([
      expect.stringContaining(`${said} isn't followed`),
    ]);
  });

  const each = node({
    id: 'each',
    name: 'Each',
    node_type: 'orchestr:loop',
    parameters: { items: '["ana"]' },
  });

  it('are about each ignored error wire by itself, and by the wire it is', () => {
    const nodes = [each, say('send'), say('report'), say('log')];
    const loop = [wire('each', 'send'), wire('each', 'report', 1), wire('report', 'log')];
    const toReport = wire('send', 'report', 0, 'error');
    const toLog = wire('send', 'log', 0, 'error');
    const before = doc({ nodes, edges: [...loop, toReport] });
    const ignored = (step: string) => expect.stringContaining(`"${step}" doesn't run when "send" fails`);
    expect(brought(doc({ nodes, edges: loop }), before).warnings).toEqual([ignored('report')]);
    expect(brought(before, doc({ nodes, edges: [...loop, toLog] })).warnings).toEqual([ignored('log')]);
    expect(brought(before, doc({ nodes, edges: [toLog, ...loop, toReport] })).warnings).toEqual([
      ignored('log'),
    ]);
    const renamed = nodes.map((one) => ({ ...one, name: `new ${String(one.name)}` }));
    expect(brought(before, { ...before, nodes: renamed })).toEqual(NOTHING);
  });

  it('are about each tool an agent is not given by itself, whatever the steps are called', () => {
    const agent = node({
      id: 'agent',
      name: 'Agent',
      node_type: 'orchestr:agent',
      parameters: { model: { provider: 'claude', model: 'claude-opus-4-8' }, input: 'go' },
    });
    const nodes = [say('pay'), say('mail'), say('log'), agent];
    const flow = [wire('pay', 'mail'), wire('mail', 'log'), wire('pay', 'agent', 0, 'error')];
    const toMail = wire('agent', 'mail', 0, 'tool');
    const before = doc({ nodes, edges: [...flow, toMail] });
    const lost = (tool: string) => expect.stringContaining(`"Agent" can't use "${tool}"`);
    expect(brought(doc({ nodes, edges: flow }), before).warnings).toEqual([lost('mail')]);
    const both = { ...before, edges: [...flow, wire('agent', 'log', 0, 'tool'), toMail] };
    expect(brought(before, both).warnings).toEqual([lost('log')]);
    const renamed = nodes.map((one) => ({ ...one, name: `new ${String(one.name)}` }));
    expect(brought(before, { ...before, nodes: [...renamed, say('next')] })).toEqual(NOTHING);

    const astray = [wire('pay', 'agent'), wire('agent', 'pay', 0, 'tool')];
    const known = doc({ nodes, edges: [...astray, wire('mail', 'log')] });
    expect(brought(known, { ...known, nodes: renamed })).toEqual(NOTHING);
    const more = doc({ nodes, edges: [...astray, wire('agent', 'log', 0, 'tool')] });
    expect(brought(known, more).warnings).toEqual([
      expect.stringContaining('"log" runs without being asked'),
    ]);
  });

  it('are about a tool again when an edit draws the first error output it makes the runs end with', () => {
    const agent = node({
      id: 'agent',
      name: 'Agent',
      node_type: 'orchestr:agent',
      parameters: { model: { provider: 'claude', model: 'claude-opus-4-8' }, input: 'go' },
    });
    const nodes = [say('pay'), say('mail'), say('alert'), say('log'), agent];
    const flow = [wire('pay', 'agent'), wire('agent', 'pay', 0, 'tool'), wire('mail', 'log')];
    const [none, one, two] = [
      flow,
      [...flow, wire('mail', 'alert', 0, 'error')],
      [...flow, wire('mail', 'alert', 0, 'error'), wire('log', 'alert', 0, 'error')],
    ].map((edges) => doc({ nodes, edges }));
    expect(brought(none!, one!).warnings).toEqual([
      expect.stringContaining('Until then a run ends once an error output has handled a failure.'),
    ]);
    expect(brought(one!, two!)).toEqual(NOTHING);
  });

  it('name an ignored wire that takes the place of an ignored error wire to the same step', () => {
    const nodes = [say('pay'), say('alert'), say('next'), each, say('send')];
    const path = [wire('pay', 'next'), wire('next', 'each'), wire('each', 'send')];
    const before = doc({ nodes, edges: [...path, wire('alert', 'send', 0, 'error')] });
    const after = doc({
      nodes,
      edges: [...path, wire('pay', 'alert', 0, 'error'), wire('alert', 'send')],
    });
    const codes = (ir: Record<string, unknown>) =>
      validateAuthoredIr(ir, FACTS).warnings.map((w) => [w.code, w.node_id]);
    expect([codes(before), codes(after)]).toEqual([
      [['error_wire_not_followed', 'alert']],
      [
        ['error_outputs_end_the_run', 'pay'],
        ['error_wire_not_followed', 'alert'],
      ],
    ]);
    expect(brought(before, after).warnings).toEqual([
      expect.stringContaining('When "pay" fails and its error output has handled it, the run ends there'),
      expect.stringContaining('"send" doesn\'t run after "alert" when "pay" has failed'),
    ]);
  });

  it('name a step whose id is a name the run fills in again when it now fails, or another loop fills it in', () => {
    const other = { ...each, id: 'other', name: 'Other' };
    const nodes = [say('item'), each, other, say('greet')];
    const hidden = doc({ nodes, edges: [wire('item', 'each'), wire('each', 'greet')] });
    expect(validateAuthoredIr(hidden, FACTS).warnings.map((w) => w.message)).toEqual([
      expect.stringContaining('Inside the loop "Each", {{item}} is what the loop fills in'),
    ]);
    const renamed = nodes.map((one) => ({ ...one, name: `new ${String(one.name)}` }));
    expect(brought(hidden, { ...hidden, nodes: renamed })).toEqual(NOTHING);
    const inside = { ...hidden, edges: [wire('each', 'greet'), wire('greet', 'item')] };
    expect(brought(hidden, inside).warnings).toEqual([expect.stringContaining('"item" can\'t run')]);
    const elsewhere = { ...hidden, edges: [wire('item', 'other'), wire('other', 'greet')] };
    expect(brought(hidden, elsewhere).warnings).toEqual([
      expect.stringContaining('Inside the loop "Other", {{item}} is what the loop fills in'),
    ]);
  });

  it('count a reference that points at nothing by the step it is in, whatever that step was called', () => {
    const broken = doc({ nodes: [say('one', '{{gone.x}}')] });
    const renamed = { ...broken, nodes: [{ ...say('one', '{{gone.x}}'), name: 'First' }] };
    expect(brought(broken, renamed)).toEqual(NOTHING);
    const twice = { ...renamed, nodes: [...renamed.nodes, { ...say('two', '{{gone.x}}'), name: 'First' }] };
    expect(brought(broken, twice)).toEqual({
      ...NOTHING,
      ref_warnings: ['"First" references {{gone.x}}, but no step "gone" exists — the run would fail there'],
    });
  });

  it('are all of a new document, and say when older ones may be among them', () => {
    const blank = doc({ nodes: [] });
    expect(brought(blank, chat)).toMatchObject({ warnings: [expect.anything()], may_be_older: false });
    const steps = [start('orchestr:chat'), long, route()];
    const halfDone = { ...chat, nodes: steps };
    expect(brought(chat, halfDone)).toEqual(NOTHING);
    expect(brought(halfDone, { ...halfDone, nodes: [...steps, say('x')] })).toEqual(NOTHING);
    expect(brought(halfDone, chat)).toMatchObject({ warnings: [expect.anything()], may_be_older: true });
    expect(brought(halfDone, doc())).toEqual(NOTHING);
  });

  const CALLING = { ...FACTS, controlTypes: new Set([...FACTS.controlTypes, 'orchestr:call_workflow']) };
  const CIRCLE = doc({ nodes: [say('a'), say('b')], edges: [wire('a', 'b'), wire('b', 'a')] });
  const SECONDS = doc({ nodes: [{ ...long, parameters: { amount: 5, unit: 'seconds' } }] });
  const CALLS_NOTHING = doc({
    nodes: [{ ...say('a'), node_type: 'orchestr:call_workflow', parameters: {} }],
  });

  it('name another last step that takes the place of the one before', () => {
    const chatOf = (last: string) => ({
      ...doc(),
      nodes: [start('orchestr:chat'), say('reply'), say(last)],
      edges: [wire('start', 'reply'), wire('start', last)],
    });
    const one = doc({ nodes: [start('orchestr:chat'), say('reply')], edges: [wire('start', 'reply')] });
    const two = (last: string) => [expect.stringContaining(`"reply" and "${last}"`)];
    expect(brought(one, chatOf('log')).warnings).toEqual(two('log'));
    expect(brought(chatOf('log'), chatOf('note')).warnings).toEqual(two('note'));
    expect(brought(chatOf('log'), chatOf('log'))).toEqual(NOTHING);
  });

  it('are named with every edit until they are put right, judged against what was known before the first', () => {
    const refers = (ref: string) => doc({ nodes: [say('one', `{{${ref}}}`)] });
    const asItCame = warnedOf(refers('one.x'), FACTS);
    const since = (ref: string) => verdictSince(asItCame, refers(ref), FACTS).ref_warnings;
    expect(['gone.x', 'gone.y', 'lost.x', 'trigger.x'].map((ref) => since(ref).length)).toEqual([1, 1, 1, 0]);
  });

  it('are counted when the document gave them before', () => {
    const olderIn = (before: Record<string, unknown>, after: Record<string, unknown>) =>
      verdictSince(warnedOf(before, FACTS), after, FACTS).older_warnings;
    const nodes = [start('orchestr:chat'), long, say('a', '{{gone.x}}')];
    const more = { ...chat, nodes, edges: [wire('start', 'wait'), wire('start', 'a')] };
    expect([olderIn(chat, chat), olderIn(chat, more), olderIn(more, more)]).toEqual([1, 1, 2]);
    expect(olderIn(doc(), doc())).toBe(0);
  });

  it.each([
    ['a wire that closes a circle', CIRCLE],
    ['a Wait in seconds', SECONDS],
    ['a Call workflow with no workflow chosen', CALLS_NOTHING],
    [
      'more steps than a workflow may have',
      doc({ nodes: Array.from({ length: 1_001 }, (_, i) => say(`s${i}`)) }),
    ],
  ])('come with why a save is refused, whether the edit brought it or not: %s', (_, refused) => {
    const { errors } = validateForSave(refused, CALLING);
    expect(errors).toHaveLength(1);
    const since = (before: Record<string, unknown>, after: Record<string, unknown>) =>
      verdictSince(warnedOf(before, CALLING), after, CALLING).errors;
    expect([since(doc(), refused), since(refused, refused), since(refused, doc())]).toEqual([
      errors,
      errors,
      [],
    ]);
  });

  it('come with the refusal of a step that calls its own workflow, once the workflow is known', () => {
    const itself = doc({
      nodes: [{ ...say('a'), node_type: 'orchestr:call_workflow', parameters: { workflow_id: 'w1' } }],
    });
    const errorsOf = (id?: string) => verdictSince(warnedOf(doc(), CALLING, id), itself, CALLING, id).errors;
    expect([errorsOf().length, errorsOf('w2').length, errorsOf('w1').length]).toEqual([0, 0, 1]);
  });

  it('leave out an app trigger that could not be checked before either', () => {
    const steps = [node({ ...start('gmail.new_email'), metadata: { trigger: true } }), say('a')];
    const app = doc({ nodes: steps });
    const more = { ...app, nodes: [...steps, say('b')] };
    expect(validateAuthoredIr(more, UNLISTED).warnings).toHaveLength(1);
    expect(brought(app, more, UNLISTED)).toEqual(NOTHING);
  });
});

describe('what a report says of a large document', () => {
  const NAME = 'Quarterly numbers '.repeat(200);
  const SAID = 'Quarterly numbers '.repeat(5).slice(0, 79) + '…';
  const start = node({ id: 'start', name: 'Start', node_type: 'orchestr:trigger', parameters: {} });
  const reading = (count: number, text: (i: number) => string) =>
    doc({
      nodes: [
        start,
        node({ name: NAME, parameters: { texts: Array.from({ length: count }, (_, i) => text(i)) } }),
      ],
      edges: [
        {
          id: 'e',
          source_node_id: 'start',
          source_port: 0,
          target_node_id: 'say',
          target_port: 0,
          port_type: 'main',
        },
      ],
    });
  const toolWires = (count: number, from: string, to: string) => {
    const wire = { source_node_id: from, source_port: 0, target_node_id: to, target_port: 0 };
    return Array.from({ length: count }, (_, i) => ({ ...wire, id: `w${i}`, port_type: 'tool' }));
  };
  const unknownSteps = (count: number) => reading(count, (i) => `{{gone${i}.x}}`);
  const sizeOf = (value: unknown): number => JSON.stringify(value).length;
  const withNamesToSave = (ir: Record<string, unknown>) => ({
    ...ir,
    nodes: (ir.nodes as { name: string }[]).map((one) => ({ ...one, name: one.name.slice(0, 200) })),
  });

  it('calls a step by the first 80 characters of its name', () => {
    expect(validateAuthoredIr(unknownSteps(1), FACTS).ref_warnings).toEqual([
      `"${SAID}" references {{gone0.x}}, but no step "gone0" exists — the run would fail there`,
    ]);
  });

  it('names the first hundred of its warnings and says how many more there are', () => {
    const { valid, ref_warnings } = validateAuthoredIr(unknownSteps(5_000), FACTS);
    expect(valid).toBe(true);
    expect(ref_warnings).toHaveLength(101);
    expect(ref_warnings.at(-1)).toBe('And 4,900 more.');
    expect(validateAuthoredIr(unknownSteps(100), FACTS).ref_warnings).toHaveLength(100);
  });

  it.each<[string, (count: number) => Record<string, unknown>]>([
    ['steps that are gone', unknownSteps],
    ['variables the workspace has not', (count) => reading(count, (i) => `{{$vars.gone${i}}}`)],
    [
      'wires its steps have no output for',
      (count) => {
        const either = node({
          id: 'if',
          name: NAME,
          node_type: 'orchestr:if',
          parameters: { left: '{{trigger.kind}}', op: 'eq', right: 'a' },
        });
        const wire = { source_node_id: 'if', target_node_id: 'say', target_port: 0, port_type: 'main' };
        const wires = Array.from({ length: count }, (_, i) => ({ ...wire, id: `w${i}`, source_port: i }));
        const first = { ...wire, id: 'e', source_node_id: 'start', source_port: 0, target_node_id: 'if' };
        return doc({ nodes: [start, either, node({ name: NAME })], edges: [first, ...wires] });
      },
    ],
    [
      'wires to a tool an agent cannot call',
      (count) => {
        const agent = node({ id: 'agent', name: NAME, node_type: 'orchestr:agent', parameters: {} });
        const tool = node({ id: 'tool', node_type: `orchestr:${NAME}`, metadata: { trigger: true } });
        return doc({ nodes: [agent, tool], edges: toolWires(count, 'agent', 'tool') });
      },
    ],
    [
      'tool wires from a step that is no agent',
      (count) => {
        const app = node({ id: 'app', name: NAME, node_type: 'slack.send_channel_message', parameters: {} });
        return doc({ nodes: [app, node({ name: NAME })], edges: toolWires(count, 'app', 'say') });
      },
    ],
  ])('stays small with 900 %s', (_, of) => {
    const ir = of(900);
    const { errors, warnings, ref_warnings } = validateAuthoredIr(ir, FACTS);
    expect(errors.length + warnings.length + ref_warnings.length).toBeGreaterThan(90);
    expect(sizeOf({ errors, warnings, ref_warnings })).toBeLessThan(100_000);
    const edited = verdictSince(warnedOf(doc(), FACTS), withNamesToSave(ir), FACTS);
    expect(edited.errors.length + edited.warnings.length + edited.ref_warnings.length).toBeGreaterThan(90);
    expect(sizeOf(edited)).toBeLessThan(100_000);
  });

  it('is as short where only the variables and steps read are looked at, or whether a run can succeed', () => {
    const refs = refWarningsOf(unknownSteps(5_000), FACTS);
    expect(refs).toEqual(validateAuthoredIr(unknownSteps(5_000), FACTS).ref_warnings);
    const loops = Array.from({ length: 150 }, (_, i) => `v${i}`).flatMap((id) => [
      node({
        id: `l-${id}`,
        name: NAME,
        node_type: 'orchestr:loop',
        parameters: { items: '{{trigger.list}}', item_var: id },
      }),
      node({ id, name: NAME }),
    ]);
    const wires = loops.map(({ id }, i) => ({
      id: `w${i}`,
      source_node_id: i % 2 ? loops[i - 1]!.id : 'start',
      source_port: 0,
      target_node_id: id,
      target_port: 0,
      port_type: 'main',
    }));
    const { problem, warnings } = liveVerdict(doc({ nodes: [start, ...loops], edges: wires }));
    expect([problem, warnings.length]).toEqual([null, 101]);
    expect(warnings[0]).toMatchObject({ code: 'reserved_node_id', node_name: SAID });
    expect(sizeOf(warnings)).toBeLessThan(100_000);
  });

  it.each([
    ['a step it reads', '{{$node["Say"].json.x}}'],
    ['a variable', '{{$vars.gone}}'],
  ])('says only that an id is no id, whatever reads %s', (_, text) => {
    const id = 'a'.repeat(5_000);
    const texts = Array.from({ length: 1_000 }, (_one, i) => text.replace('gone', `gone${i}`));
    const ir = doc({
      nodes: [node({ id, name: 'Say' }), node({ id: 'b'.repeat(5_000), name: '', parameters: { texts } })],
    });
    const report = validateForSave(ir, FACTS);
    expect(report.errors.map(({ code }) => code)).toEqual(['invalid_node_id', 'invalid_node_id']);
    expect(sizeOf(report)).toBeLessThan(50_000);
    expect(sizeOf(verdictSince(warnedOf(ir, FACTS), ir, FACTS))).toBeLessThan(50_000);
  });

  it('compiles nothing whose steps have an id that is none', () => {
    const uncompiled = { id: 'each', name: 'Each', node_type: 'orchestr:loop', parameters: { mode: 'none' } };
    expect(codesOf(doc({ nodes: [node(uncompiled)] }))).toEqual(['invalid_workflow_structure']);
    expect(codesOf(doc({ nodes: [node(uncompiled), node({ id: 'not one' })] }))).toEqual(['invalid_node_id']);
  });

  it('counts the whole of a name in what a run has to keep', () => {
    const named = (length: number) => doc({ nodes: [node({ name: 'N'.repeat(length) })] });
    expect(liveVerdict(named(4_000_000)).problem).toBeNull();
    expect(liveVerdict(named(4_200_000)).problem?.code).toBe('plan_too_large');
  });

  it('tells two steps apart whose names begin alike', () => {
    const before = withNamesToSave(unknownSteps(1));
    const next = node({ id: 'next', name: NAME, parameters: { texts: ['{{gone0.x}}'] } });
    const { ref_warnings } = verdictSince(
      warnedOf(before, FACTS),
      withNamesToSave({ ...before, nodes: [...before.nodes, next] }),
      FACTS,
    );
    expect(ref_warnings).toHaveLength(1);
  });
});

describe('how often a document is compiled', () => {
  const step = (id: string, parameters: object = {}, node_type = 'text.concat') =>
    node({ id, name: id, node_type, parameters });
  const wire = (source: string, target: string, port_type = 'main') => ({
    id: `${source}-${port_type}-${target}`,
    source_node_id: source,
    source_port: 0,
    target_node_id: target,
    target_port: 0,
    port_type,
  });
  const drawn = (edges: unknown[], start = 'orchestr:webhook', last: object = {}) =>
    doc({
      nodes: [
        step('start', { tool_name: 'order', description: 'Takes an order', inputs: [] }, start),
        step('pay', { texts: ['{{$vars.channel}} {{ship.text}} {{start.x ?? }}'] }),
        step('ship', { texts: ['{{$vars.gone}}'] }),
        { ...step('fix', { texts: ['{{gone.x}}'] }), ...last },
      ],
      edges,
    });
  const good = [wire('start', 'pay'), wire('pay', 'ship'), wire('pay', 'fix', 'error')];
  const circle = [...good, wire('ship', 'pay')];
  const compilesOf = (judge: () => unknown): number => {
    const checked = jest.spyOn(stepKeyId, 'assertStepKeyId');
    judge();
    const compiles = checked.mock.calls.filter(([id]) => id === 'ship').length;
    checked.mockRestore();
    return compiles;
  };

  it('is once when it is saved, whatever is said of it, and once more for each rule that refuses it', () => {
    const [saved, refused] = [validateForSave(drawn(good), FACTS), validateForSave(drawn(circle), FACTS)];
    expect([saved.valid, saved.ref_warnings.length, refused.valid]).toEqual([true, 4, false]);
    expect(compilesOf(() => validateForSave(drawn(good), FACTS))).toBe(1);
    expect(compilesOf(() => validateForSave(drawn(circle), FACTS))).toBe(2);
    expect(compilesOf(() => validateForSave(drawn(circle), FACTS, 'w1'))).toBe(2);
  });

  it('is twice when it is edited, before and after', () => {
    const edited = (before: Record<string, unknown>, after: Record<string, unknown>) =>
      compilesOf(() => verdictSince(warnedOf(before, FACTS), after, FACTS));
    expect(edited(drawn(good), drawn(good, 'orchestr:chat'))).toBe(2);
    expect(edited(drawn(circle), drawn(circle, 'orchestr:chat'))).toBe(4);
  });

  it('is once when a run starts, and once more where others call it, whose room is another', () => {
    expect(compilesOf(() => compileForRun(drawn(good) as unknown as WorkflowIR))).toBe(1);
    expect(compilesOf(() => liveVerdict(drawn(good)))).toBe(1);
    expect(compilesOf(() => liveVerdict(drawn(good, 'orchestr:tool_trigger')))).toBe(2);
  });

  it('is once for each rule that refuses it where others call it or one step is tried, as nobody asks what it fills in', () => {
    const called = (edges: unknown[]) => (): unknown => {
      try {
        return compileForCall(drawn(edges) as unknown as WorkflowIR, undefined);
      } catch (err) {
        return err;
      }
    };
    expect(called(circle)()).toBeInstanceOf(Error);
    expect(compilesOf(called(circle))).toBe(2);
    expect(compilesOf(called(good))).toBe(2);
  });

  it('is once when only what a step says is refused, for its references too', () => {
    const says = drawn(good, 'orchestr:webhook', { parameters: { texts: ['{{$vars}}'] } });
    expect(validateForSave(says, FACTS).errors).toMatchObject([
      { code: 'names_no_variable', node_id: 'fix' },
    ]);
    expect(compilesOf(() => refWarningsOf(says, FACTS))).toBe(1);
  });

  it("is refused for what stands first, a step that says what can't be or one that can't be built", () => {
    const says = step('says', { texts: ['{{$vars}}'] });
    const odd = step('odd', { mode: 'odd' }, 'orchestr:loop');
    const refusedOf = (first: { id?: unknown }, next: { id?: unknown }) =>
      validateForSave(
        doc({
          nodes: [step('start', {}, 'orchestr:webhook'), first, next],
          edges: [wire('start', String(first.id)), wire(String(first.id), String(next.id))],
        }),
        FACTS,
      ).errors.map(({ message }) => message);
    expect(refusedOf(says, odd)).toEqual([expect.stringContaining('names no variable')]);
    expect(refusedOf(odd, says)).toEqual([expect.stringContaining('unknown mode')]);
  });

  it('is refused where an agent has the workflow itself as a tool', () => {
    const ir = doc({
      nodes: [
        step('start', {}, 'orchestr:webhook'),
        step('ai', { prompt: 'Help' }, 'orchestr:agent'),
        step('me', { workflow_id: 'w1' }, 'orchestr:call_workflow'),
      ],
      edges: [wire('start', 'ai'), wire('ai', 'me', 'tool')],
    });
    const errorsOf = (id: string) => validateForSave(ir, FACTS, id).errors.map(({ message }) => message);
    expect(errorsOf('w2')).toEqual([]);
    expect(errorsOf('w1')).toEqual([expect.stringContaining("can't call its own workflow")]);
  });

  it('reads no further value once one is refused, under each rule', () => {
    const many = Array.from({ length: 50 }, (_, i) => step(`s${i}`, { texts: [`{{$vars.v${i} ?? }}`] }));
    const document = drawn(good);
    const nodes = [...(document.nodes as unknown[]), ...many];
    const read = jest.spyOn(varsRef, 'readFromRun');
    const { errors } = validateForSave({ ...document, nodes }, FACTS);
    const refused = read.mock.results.filter(({ type }) => type === 'throw').length;
    read.mockRestore();
    expect(errors.map(({ message }) => message)).toEqual([expect.stringContaining('$vars.v0 ??')]);
    expect(refused).toBe(2);
  });

  it('leaves what is said of each step to that step, one without settings and an entry that is none included', () => {
    const before = drawn(good, 'orchestr:webhook', { parameters: undefined });
    for (const nodes of [before.nodes as unknown[], [null, ...(before.nodes as unknown[]), 'text']]) {
      const same = verdictSince(warnedOf({ ...before, nodes }, FACTS), { ...before, nodes }, FACTS);
      expect([same.warnings, same.ref_warnings]).toEqual([[], []]);
      const { ref_warnings } = validateForSave({ ...before, nodes }, FACTS);
      expect(ref_warnings).toEqual(validateForSave(before, FACTS).ref_warnings);
      expect(same.older_warnings).toBe(ref_warnings.length);
    }
  });

  it.each([
    ['an empty step', 'nodes', null, 'is empty. Remove it, or give it an "id" and a "node_type".'],
    [
      'a text for a step',
      'nodes',
      'pay',
      'is not an object. Remove it, or give it an "id" and a "node_type".',
    ],
    [
      'an empty connection',
      'edges',
      null,
      'is empty. Remove it, or give it a "source_node_id" and a "target_node_id".',
    ],
  ])('says in words which entry is none: %s', (_, list, entry, said) => {
    const document = drawn(good) as Record<string, unknown> & Record<string, unknown[]>;
    const entries = document[list]!;
    const { valid, errors } = validateForSave({ ...document, [list]: [...entries, entry] }, FACTS);
    expect([valid, errors[0]!.message]).toEqual([false, `Entry ${entries.length + 1} of "${list}" ${said}`]);
    expect(errors.map(({ message }) => message).join()).not.toContain('Cannot read');
  });

  it.each([
    ['a variable', { parameters: { texts: ['{{$vars.gone}}'] } }],
    ['a ?? nothing can read', { parameters: { texts: ['{{start.x ?? }}'] } }],
    ['no settings', { parameters: undefined }],
  ])('says in words that a name is no text, of a step with %s too', (_, settings) => {
    const { errors } = validateForSave(drawn(good, 'orchestr:webhook', { name: 5, ...settings }), FACTS);
    expect(errors[0]).toMatchObject({ code: 'invalid_node_name', node_id: 'fix' });
    expect(errors.map(({ message }) => message).join()).not.toContain('is not a function');
  });

  it('calls a step whose name is no text by its id in what is said of a live version', () => {
    const rejoined = drawn([...good, wire('fix', 'ship')]);
    const nodes = (rejoined.nodes as Record<string, unknown>[]).map((one) =>
      one.id === 'ship' ? { ...one, name: 5, parameters: { texts: ['{{pay.text}}'] } } : one,
    );
    const { problem, warnings } = liveVerdict({ ...rejoined, nodes });
    expect(problem).toBeNull();
    expect(warnings).toMatchObject([{ code: 'reads_failed_step', node_id: 'ship' }]);
    expect(warnings[0]!.message).toContain('"ship"');
  });
});

describe('a setting that a one-click account cannot carry out', () => {
  const event = { calendarId: 'primary', title: 'S', start: '2027-01-04T10:00:00Z' };
  const invite = (settings: Record<string, unknown>) =>
    node({
      id: 'invite',
      name: 'Invite',
      node_type: 'calendar.create_google_calendar_event',
      parameters: { ...event, ...settings },
    });
  const change = (range: unknown) =>
    node({
      id: 'fix',
      name: 'Fix',
      node_type: 'sheets.update_row',
      parameters: { spreadsheetId: 'S', range, values: [['x']] },
    });
  const said = (step: Record<string, unknown>, facts = FACTS): string[] => {
    const { errors, warnings } = validateForSave(doc({ nodes: [step] }), facts);
    expect(errors).toEqual([]);
    return warnings.filter(({ code }) => code === 'fails_on_one_click').map(({ message }) => message);
  };
  const SOME_GUESTS =
    'On a one-click account, "Invite" fails when the event has guests. Set Notify guests to "All guests" or "No one": a managed connection can\'t email only some of the guests of a new event.';
  const NO_CELL =
    'On a one-click account, "Fix" fails. Range must name the sheet and its first cell, such as Sheet1!A2.';

  it.each([[['ann@example.com']], ['ann@example.com'], ['{{trigger.guests}}'], [['{{trigger.guest}}']]])(
    'is told when a new event for %j is to email only guests from outside',
    (attendees) => {
      expect(said(invite({ sendUpdates: 'externalOnly', attendees }))).toEqual([SOME_GUESTS]);
    },
  );

  it('is not told of an event without guests, another choice, or one a reference makes', () => {
    for (const attendees of [undefined, null, '', [], '[]']) {
      expect(said(invite({ sendUpdates: 'externalOnly', attendees }))).toEqual([]);
    }
    for (const sendUpdates of [undefined, null, '', 'all', 'none', '{{trigger.notify}}']) {
      expect(said(invite({ sendUpdates, attendees: ['ann@example.com'] }))).toEqual([]);
    }
  });

  it('is told when a row to update is given without a cell, and not when a reference fills in the range', () => {
    for (const range of ['Sheet1', 'Sheet1!', 'A2:C2']) expect(said(change(range))).toEqual([NO_CELL]);
    for (const range of ['Sheet1!A2', "'My tab'!A2:C2", '{{trigger.tab}}', 'Sheet1!{{trigger.cell}}', '']) {
      expect(said(change(range))).toEqual([]);
    }
  });

  it('is told of a step that no managed action does, whatever its settings', () => {
    const look = node({
      id: 'look',
      name: 'Look up',
      node_type: 'calendar.google_calendar_get_event_by_id',
      parameters: { calendarId: 'primary', eventId: '{{trigger.id}}' },
    });
    expect(said(look)).toEqual([
      'On a one-click account, "Look up" fails. A managed connection can\'t run this action yet: use your own credentials.',
    ]);
    expect(said(look, KEYLESS)).toEqual([]);
    const append = { documentId: 'd1', text: 'Hi' };
    expect(said(node({ node_type: 'docs.append_text', parameters: append }))).toEqual([]);
  });

  it('is not told in a workspace where one-click accounts do not work', () => {
    expect(said(change('Sheet1'), KEYLESS)).toEqual([]);
    expect(said(invite({ sendUpdates: 'externalOnly', attendees: ['ann@example.com'] }), KEYLESS)).toEqual(
      [],
    );
  });

  it('is told of a version that goes live, for each app whose account there is a one-click one', () => {
    const ir = doc({
      nodes: [change('Sheet1'), invite({ sendUpdates: 'externalOnly', attendees: ['a@b.c'] })],
    });
    const toldFor = (...apps: string[]) =>
      runVerdict(ir, (app) => apps.includes(app)).warnings.map(({ code, message }) => [code, message]);
    const [row, guests] = [NO_CELL, SOME_GUESTS].map((message) => ['fails_on_one_click', message]);
    expect(toldFor('sheets', 'calendar')).toEqual([row, guests]);
    expect(toldFor('calendar')).toEqual([guests]);
    expect(toldFor()).toEqual([]);
  });

  it('comes before what does no harm, however much of that there is, and so does a loop without a list', () => {
    const waits = Array.from({ length: 120 }, (_, i) =>
      node({
        id: `w${i}`,
        name: `Wait ${i}`,
        node_type: 'orchestr:wait_for_event',
        parameters: { topic: 'approval', timeout_ms: 'soon' },
      }),
    );
    const loop = node({
      id: 'each',
      name: 'Each',
      node_type: 'orchestr:loop',
      parameters: { items: 'a, b' },
    });
    const ir = doc({ nodes: [...waits, loop, change('Sheet1')] });
    const { warnings } = validateForSave(ir, FACTS);
    expect(
      warnings
        .slice(0, 3)
        .map(({ code }) => code)
        .sort(),
    ).toEqual(['fails_on_one_click', 'loop_without_list', 'time_limit_not_used']);
    expect(warnings[2]).toMatchObject({ code: 'time_limit_not_used', node_id: 'w0' });
    expect(warnings.at(-1)).toMatchObject({ code: 'and_more' });
    expect(liveVerdict(ir).warnings.map(({ node_id }) => node_id)).toEqual(['fix', 'each']);
  });

  it('is told once while the workflow is edited, whatever the step is called then', () => {
    const known = warnedOf(doc({ nodes: [change('Sheet1')] }), FACTS);
    const renamed = verdictSince(known, doc({ nodes: [{ ...change('Sheet1'), name: 'Row' }] }), FACTS);
    expect(renamed).toMatchObject({ warnings: [], older_warnings: 1 });
  });
});

describe('a workflow with a Reply step', () => {
  const step = (id: string, node_type = 'text.concat', parameters?: object) =>
    node({ id, name: id, node_type, ...(parameters && { parameters }) });
  const reply = (id = 'reply') => step(id, 'orchestr:respond', { answer: 'Hello' });
  const router = (id = 'if') =>
    step(id, 'orchestr:if', { left: '{{trigger.chatInput}}', op: 'eq', right: 'a' });
  const wait = (id: string, seconds: number) =>
    step(id, 'orchestr:wait_for_duration', { amount: seconds / 60, unit: 'minutes' });
  const loop = step('loop', 'orchestr:loop', { items: '["a", "b"]' });
  const tool = { tool_name: 'order', description: 'Takes an order', inputs: [] };
  const save = (nodes: object[], edges: string, type = 'orchestr:chat', parameters: object = {}) => {
    const start = step('start', type, parameters);
    return validateAuthoredIr(doc({ nodes: [start, ...nodes], edges: wires(edges) }), FACTS);
  };
  const told = (...args: Parameters<typeof save>): [string, string | undefined, string][] => {
    const report = save(...args);
    expect(report.errors).toEqual([]);
    return report.warnings.map((w) => [w.code, w.node_id, w.message]);
  };
  const codes = (...args: Parameters<typeof save>) => told(...args).map(([code, id]) => `${code} ${id}`);

  it('is fine as drawn on its page: the reply, a day of waiting, an email', () => {
    const steps = [step('answer'), reply(), wait('wait', 86_400), step('email')];
    expect(told(steps, 'start>answer answer>reply reply>wait wait>email')).toEqual([]);
  });

  it('needs what to answer with', () => {
    const { errors } = save([step('reply', 'orchestr:respond', { answer: ' ' })], 'start>reply');
    expect(errors.map((e) => e.message)).toEqual([
      expect.stringContaining('Reply "reply" needs an "answer": what the visitor gets'),
    ]);
  });

  it('warns of a second one after the first, and of two side by side', () => {
    expect(told([reply('one'), reply('two')], 'start>one one>two')).toEqual([
      [
        'two_replies',
        'two',
        '"two" comes after "one", which has answered by then, so nobody gets what "two" says. Remove one of them.',
      ],
    ]);
    expect(told([reply('one'), reply('two')], 'start>one start>two')).toEqual([
      [
        'two_replies',
        'two',
        '"one" and "two" both run, and the one that is ready first answers. Nobody gets what the other says. Keep one, or put them on different ways of an If.',
      ],
    ]);
    expect(codes([router(), reply('one'), reply('two')], 'start>if if>one if>two if>one:1')).toEqual([
      'two_replies two',
    ]);
  });

  it('is quiet with one on each way, before or after the ways meet, a failure being a way too', () => {
    expect(told([router(), reply('one'), reply('two')], 'start>if if>one if>two:1')).toEqual([]);
    const met = [router(), reply('one'), step('other'), reply('two')];
    expect(told(met, 'start>if if>one if>other:1 one>two other>two')).toEqual([]);
    const failing = [step('ask'), reply('one'), reply('sorry')];
    expect(told(failing, 'start>ask ask>one ask>sorry:0:error')).toEqual([]);
  });

  it('warns of one that only comes after others that have answered', () => {
    const met = [router(), reply('one'), reply('two'), reply('three')];
    expect(told(met, 'start>if if>one if>two:1 one>three two>three')).toEqual([
      [
        'two_replies',
        'three',
        '"three" comes after "one" and "two", one of which has always answered by then, so nobody gets what "three" says. Remove it.',
      ],
    ]);
    const past = [router(), reply('one'), reply('two'), step('other'), router('if2'), reply('three')];
    const edges = 'start>if if>one if>if2:1 if2>two if2>other:1 one>three two>three other>three';
    expect(told(past, edges)).toEqual([]);
  });

  describe('that answers with another step', () => {
    const says = (answer: string) => step('reply', 'orchestr:respond', { answer });
    const said = (why: string, what: string) => ['reply_too_soon', 'reply', `"reply" ${why}. ${what}`];
    const wireFrom = (read: string, to = '"reply"') => `Draw a wire from "${read}" to ${to}.`;
    const canFail = (read: string) =>
      `can fail, and then nobody gets an answer: it uses "${read}" but doesn't wait for it`;
    const early = (read: string, to?: string) => said(canFail(read), wireFrom(read, to));
    const another = 'Answer with a step that comes before "reply".';

    it.each([
      ['beside it', 'start>ask start>reply'],
      ['with no wire to it', 'start>ask'],
    ])('is told that it stands %s', (_where, edges) => {
      expect(told([step('ask'), says('Hi: {{ask.text}}')], edges)).toEqual([early('ask')]);
    });

    it('is told of each such step once, a fallback too', () => {
      const steps = [
        step('ask'),
        step('look'),
        step('log'),
        says('{{ask.text}} {{ask.usage}} {{look.a ?? log.b}}'),
      ];
      expect(told(steps, 'start>ask ask>reply start>look start>log')).toEqual([
        early('look'),
        said('may answer without "log": it doesn\'t wait for it', wireFrom('log')),
      ]);
    });

    it('is told nothing where each comes before it, on whichever way, a failure being one', () => {
      expect(told([step('ask'), says('{{ask.text}}')], 'start>ask ask>reply')).toEqual([]);
      // An If returns nothing, which every step that reads one is told.
      expect(told([router(), says('{{if.a}}')], 'start>if start>reply')).toEqual([]);
      const either = [
        router(),
        step('a'),
        step('b'),
        says('{{a ?? b}} {{trigger.chatInput}} {{$vars.name}}'),
      ];
      expect(told(either, 'start>if if>a if>b:1 a>reply b>reply')).toEqual([]);
      const failing = [step('look'), step('ask'), step('sorry'), says('{{look.a}} {{sorry.b ?? ask.text}}')];
      expect(told(failing, 'start>look look>ask ask>sorry:0:error ask>reply sorry>reply')).toEqual([]);
    });

    it('names the step before an If, so that it answers no more often than now', () => {
      expect(
        told(
          [router(), step('ask'), says('{{ask.text}}'), reply('other')],
          'start>ask start>if if>reply if>other:1',
        ),
      ).toEqual([early('ask', '"if", which comes before "reply"')]);
    });

    it('is told to answer with another step where no wire helps', () => {
      const fails = (read: string) =>
        said(`fails, and nobody gets an answer: it never sees what "${read}" returned`, another);
      expect(
        told([loop, step('each'), says('{{each.a}} {{loop}}')], 'start>loop loop>each loop>reply:1'),
      ).toEqual([fails('each')]);
      expect(told([step('ask'), says('{{ask.text}}')], 'start>reply reply>ask')).toEqual([fails('ask')]);
      expect(told([step('ask'), says('{{trigger.a ?? ask.text}}')], 'start>reply reply>ask')).toEqual([
        said('gets nothing from "ask": it never sees what that returned', another),
      ]);
    });

    it("is told that it can't use a step on the other way of an If", () => {
      const nodes = [router(), step('ask'), says('{{ask.text}}'), reply('other')];
      expect(told(nodes, 'start>if if>ask ask>other if>reply:1')).toEqual([
        said('can\'t use "ask": each run does only one of the two', 'Use a step that comes before "reply".'),
      ]);
    });

    it('is told nothing of a Wait, which returns nothing', () => {
      expect(told([wait('wait', 60), says('{{wait.a}}')], 'start>wait start>reply')).toEqual([]);
    });
  });

  it.each([
    ['if', 'start>if if>reply', "doesn't hold", [router(), reply()]],
    ['if', 'start>if if>reply:1 if>save', 'holds', [router(), reply(), step('save')]],
    ['ask', 'start>ask ask>reply ask>save:0:error', 'fails', [step('ask'), reply(), step('save')]],
    ['ask', 'start>ask ask>save ask>reply:0:error', "doesn't fail", [step('ask'), reply(), step('save')]],
  ])('warns of a way without one, at %s: %s', (at, edges, when, nodes) => {
    expect(told(nodes, edges)).toEqual([
      [
        'way_without_reply',
        at,
        `This way has no answer: when "${at}" ${when}, the run comes to no Reply step, and visitors get an empty reply. Add one on that way.`,
      ],
    ]);
  });

  it('names the case of a Switch without one, the last being none of them', () => {
    const cases = ['a', 'b'].map((right) => ({ left: '{{trigger.chatInput}}', op: 'eq', right }));
    const choose = step('choose', 'orchestr:switch', { cases });
    const said = (edges: string) =>
      told([choose, reply('one'), reply('two')], edges).map(([, , text]) => text);
    expect(said('start>choose choose>one choose>two:2')[0]).toContain('when "choose" takes case 2,');
    expect(said('start>choose choose>one choose>two:1')[0]).toContain(
      'when "choose" takes none of its cases,',
    );
    expect(said('start>choose choose>one choose>two:1 choose>two:2')).toEqual([]);
  });

  it('doesn’t ask for one after the reply, whichever way the run then takes', () => {
    expect(told([reply(), router(), step('save')], 'start>reply reply>if if>save')).toEqual([]);
  });

  it('warns of one inside a loop, and only of that', () => {
    expect(told([loop, reply()], 'start>loop loop>reply')).toEqual([
      [
        'reply_in_loop',
        'reply',
        '"reply" is inside the loop "loop", so the first round to get there answers, and nobody gets what the others say. Put it after the loop.',
      ],
    ]);
    expect(told([loop, step('each'), reply()], 'start>loop loop>each loop>reply:1')).toEqual([]);
  });

  it('counts only the time before the reply', () => {
    expect(told([wait('wait', 60), reply()], 'start>wait wait>reply')).toEqual([
      [
        'chat_waits_too_long',
        'wait',
        'When this chat reaches "wait", visitors get no reply: "reply" comes after it, and a chat stops waiting after 30 seconds. The run goes on.',
      ],
    ]);
    expect(told([wait('wait', 60), reply()], 'start>wait start>reply')).toEqual([]);
    expect(codes([reply('one'), wait('wait', 60), reply('two')], 'start>one one>wait wait>two')).toEqual([
      'two_replies two',
    ]);
  });

  it('says that nobody hears it where nobody waits for an answer', () => {
    expect(told([reply()], 'start>reply', 'orchestr:webhook')).toEqual([
      [
        'reply_unheard',
        'reply',
        'Nobody hears "reply": a webhook is answered at once, before the run begins. The run goes on as if the step weren\'t there.',
      ],
    ]);
    expect(told([reply()], 'start>reply', 'orchestr:schedule')[0]![2]).toBe(
      'Nobody hears "reply": only a chat, an agent, an API call or another workflow waits for an answer. The run goes on as if the step weren\'t there.',
    );
    expect(told([reply()], 'start>reply', 'orchestr:tool_trigger', tool)).toEqual([]);
  });

  it('says that a workflow that calls this one waits for a Wait after the reply', () => {
    const steps = [reply(), wait('wait', 60)];
    expect(told(steps, 'start>reply reply>wait', 'orchestr:tool_trigger', tool)).toEqual([
      [
        'reply_then_waits',
        'wait',
        '"wait" waits after "reply" has answered. An agent or an API call has the answer by then, but another workflow that calls this one goes on only once this run is over.',
      ],
    ]);
    expect(told(steps, 'start>wait wait>reply', 'orchestr:tool_trigger', tool)).toEqual([]);
  });

  it('is said nothing of two last steps, nor of a loop at the end', () => {
    expect(told([reply(), step('save'), step('log')], 'start>reply reply>save reply>log')).toEqual([]);
    expect(told([reply(), loop, step('each')], 'start>reply reply>loop loop>each')).toEqual([]);
  });

  it('can’t be an agent’s tool', () => {
    expect(isToolEligibleTarget({ node_type: 'orchestr:respond' })).toBe(false);
  });

  it('works out nothing where there are too many ways to tell', () => {
    const ids = Array.from({ length: 6 }, (_, i) => i);
    const nodes = ids.flatMap((i) => [router(`if${i}`), step(`a${i}`), step(`b${i}`)]);
    const edges = ids.flatMap((i) => [
      ...(i === 0 ? ['start>if0'] : [`a${i - 1}>if${i}`, `b${i - 1}>if${i}`]),
      `if${i}>a${i}`,
      `if${i}>b${i}:1`,
    ]);
    expect(told([...nodes, reply()], `${edges.join(' ')} a5>reply b5>reply`)).toEqual([]);
  });
});

describe('a drawing a run takes otherwise than it looks', () => {
  const step = (id: string, uses = 'hi', node_type = 'text.concat') =>
    node({ id, name: id, node_type, parameters: { texts: [uses] } });
  const loop = (id: string, parameters: object = { items: '["a"]' }) =>
    node({ id, name: id, node_type: 'orchestr:loop', parameters });
  const router = (left = 'a') =>
    node({ id: 'if', name: 'if', node_type: 'orchestr:if', parameters: { left, op: 'eq', right: 'a' } });
  const agent = (id = 'agent') =>
    node({
      ...{ id, name: id, node_type: 'orchestr:agent' },
      parameters: { model: { provider: 'claude', model: 'claude-opus-4-8' }, input: 'go' },
    });
  const reply = (answer: string) =>
    node({ id: 'reply', name: 'reply', node_type: 'orchestr:respond', parameters: { answer } });
  const told = (nodes: object[], edges: string, trigger = 'orchestr:webhook') => {
    const start = node({ id: 'start', name: 'Start', node_type: trigger, parameters: {} });
    const report = validateAuthoredIr(doc({ nodes: [start, ...nodes], edges: wires(edges) }), FACTS);
    expect(report.errors).toEqual([]);
    expect(report.ref_warnings).toEqual([]);
    return report.warnings.map(({ code, node_id, message }) => [code, node_id, message]);
  };

  describe('by a wire from the trigger that does nothing', () => {
    const idle = (to: string, does: string) => [
      'wire_not_followed',
      'start',
      `The wire from "Start" to "${to}" does nothing: "${to}" ${does}. Remove it. To run "${to}" at the start too, wire "Start" to a copy of it.`,
    ];

    it.each([
      ['on an error output', 'start>pay start>log pay>log:0:error', ['"pay"']],
      ['further along one', 'start>pay start>log pay>fix:0:error fix>log', ['"pay"']],
      ['on two', 'start>pay start>log pay>log:0:error start>fix fix>log:0:error', ['"pay" or "fix"']],
    ])('is told of a step %s', (_where, edges, [failing]) => {
      expect(told([step('pay'), step('fix'), step('log')], edges)).toEqual(
        expect.arrayContaining([idle('log', `runs only when ${failing} fails`)]),
      );
    });

    it('names no more than three of many steps that may fail', () => {
      const failing = ['a', 'b', 'c', 'd', 'e'];
      const edges = failing.map((id) => `start>${id} ${id}>log:0:error`).join(' ');
      expect(told([...failing.map((id) => step(id)), step('log')], `${edges} start>log`)).toEqual([
        idle('log', 'runs only when "a", "b", "c" or one of 2 more fails'),
      ]);
    });

    it('is told of a step in a loop, with the loop right around it', () => {
      const nodes = [loop('outer'), loop('inner'), step('log')];
      expect(told(nodes, 'start>outer outer>inner inner>log start>log')).toEqual([
        idle('log', 'runs once per round of "inner"'),
      ]);
    });

    it('is told once of a tool, whose agent runs only after a failure or in a loop', () => {
      const said = (first: object, edges: string) =>
        told([first, agent(), step('log')], edges).map(([, , message]) => message);
      const notFollowed = [
        expect.stringContaining('"log" is a tool of "agent" and runs only when the agent asks'),
      ];
      expect(said(step('pay'), 'start>pay pay>agent:0:error agent>log:0:tool start>log')).toEqual(
        notFollowed,
      );
      expect(said(loop('each'), 'start>each each>agent agent>log:0:tool start>log')).toEqual(notFollowed);
    });

    it('is not told of one that starts its step', () => {
      expect(told([router(), step('log')], 'start>if start>log if>log')).toEqual([]);
      expect(told([step('pay'), step('log')], 'start>pay start>log pay>log')).toEqual([]);
      const both = 'start>pay start>log pay>log pay>fix:0:error fix>log';
      expect(told([step('pay'), step('fix'), step('log')], both)).toEqual([]);
    });
  });

  describe('by a step nothing leads to', () => {
    const alone = (id: string) => [
      'nothing_leads_here',
      id,
      `Nothing leads to "${id}", so it runs at the start of every run. Draw a wire to it from the step it should follow, or delete it.`,
    ];

    it('is told of the first of those that hang together', () => {
      const nodes = [step('pay'), step('nina'), step('mail')];
      expect(told(nodes, 'start>pay')).toEqual([alone('nina'), alone('mail')]);
      expect(told(nodes, 'start>pay nina>mail')).toEqual([alone('nina')]);
    });

    it('is never told of steps that all start on purpose', () => {
      const ids = ['a', 'b', 'c', 'd'];
      const edges = ids.map((id) => `start>${id}`).join(' ');
      const nodes = ids.map((id) => step(id));
      expect(told(nodes, edges)).toEqual([]);
      expect(told([...nodes, step('last')], `${edges} a>last b>last`)).toEqual([]);
    });

    it('is not told while the trigger leads nowhere, nor of a tool', () => {
      expect(told([step('pay'), step('nina')], 'pay>nina')).toEqual([]);
      expect(told([agent(), step('nina')], 'start>agent agent>nina:0:tool')).toEqual([]);
    });

    it('is not told where the step has a warning that says how to connect it', () => {
      const codes = told([step('pay'), step('nina', '{{pay.text}}')], 'start>pay').map(([code]) => code);
      expect(codes).toEqual(['reads_too_soon']);
      const said = told([step('pay'), reply('{{pay.text}}')], 'start>pay', 'orchestr:chat');
      expect(said.map(([code]) => code)).toEqual(['reply_too_soon']);
    });
  });

  describe('by a step that uses another without waiting for it', () => {
    const early = (id: string, uses: string, to = `"${id}"`, from = `"${uses}"`) => [
      'reads_too_soon',
      id,
      `"${id}" can fail: it uses "${uses}" but doesn't wait for it. Draw a wire from ${from} to ${to}.`,
    ];
    const elsewhere = (id: string, why: string) => [
      'reads_too_soon',
      id,
      `"${id}" ${why}. Use a step that comes before "${id}".`,
    ];
    const unseen = (id: string, uses: string) =>
      elsewhere(id, `fails: it never sees what "${uses}" returned`);
    const never = (id: string, uses: string) =>
      elsewhere(id, `can't use "${uses}": each run does only one of the two`);
    const unread = (id: string, uses: string, why: string, instead: string) => [
      'reads_too_soon',
      id,
      `"${id}" fails: it can't read "${uses}"${why}. Use "${instead}" instead${instead === 'agent' ? '.' : ': it has the results of all rounds.'}`,
    ];

    it.each([
      ['beside it', 'start>get start>send'],
      ['behind the same output of an If', 'start>if if>get if>send'],
      ['further along the same way', 'start>if if>a a>get if>send'],
      ['on a way where it always runs as well', 'start>get start>send start>if if>send'],
    ])('says to wire it to a step that stands %s, once', (_where, edges) => {
      const nodes = [router(), step('a'), step('get'), step('send', '{{get.a}} {{get.b ?? "none"}}')];
      const drawn = nodes.filter(({ id }) => edges.includes(`>${String(id)}`));
      expect(told(drawn, edges)).toEqual([early('send', 'get')]);
    });

    it.each([
      ['an If', 'start>get start>if if>send', '"if"'],
      ['two', 'start>get start>if if>other other>pick pick>send', '"if"'],
      ['one that itself stands behind the other step’s', 'start>if if>get if>pick pick>send', '"pick"'],
      ['a failure', 'start>get start>other other>send:0:error', '"other"'],
      ['a step that handles failures', 'start>get start>other other>send other>fix:0:error', '"other"'],
    ])('names the step before %s, so that it runs no more often than now', (_what, edges, to) => {
      const pick = node({ ...router(), id: 'pick', name: 'pick' });
      const nodes = [router(), pick, step('get'), step('other'), step('fix'), step('send', '{{get.a}}')];
      const drawn = nodes.filter(({ id }) => edges.includes(`>${String(id)}`));
      expect(told(drawn, edges)).toEqual([early('send', 'get', `${to}, which comes before "send"`)]);
    });

    it.each([
      ['comes after it', 'start>send send>get', unseen],
      ['stands on the other way of an If', 'start>if if>get if>send:1', never],
      ['stands further along the other way', 'start>if if>a a>get if>send:1', never],
      ['runs only when it fails', 'start>send send>get:0:error', unseen],
      ['runs where the step before it failed', 'start>a a>get:0:error a>send', never],
    ])('says to use another step where the one it uses %s', (_where, edges, said) => {
      const nodes = [router(), step('a'), step('get'), step('send', '{{get.a}}')];
      const drawn = nodes.filter(({ id }) => edges.includes(`>${String(id)}`));
      expect(told(drawn, edges)).toEqual([said('send', 'get')]);
    });

    it.each([
      ['itself', 'start>get start>send get>log:0:error', '"send"'],
      [
        'the step before an If',
        'start>if start>get if>send if>other:1 get>log:0:error',
        '"if", which comes before "send"',
      ],
      ['itself, a step before the one it uses failing', 'start>a a>get start>send a>log:0:error', '"send"'],
      [
        'itself, more than one step handling the failure',
        'start>get start>send get>a:0:error a>log',
        '"send"',
      ],
    ])('names a wire from what handles a failure as well, to %s', (_what, edges, to) => {
      const nodes = [
        router(),
        ...['a', 'get', 'other', 'log'].map((id) => step(id)),
        step('send', '{{get.a ?? 0}}'),
      ];
      const drawn = nodes.filter(({ id }) => edges.includes(`>${String(id)}`));
      const both = `"send" can fail: it uses "get" but doesn't wait for it. Draw wires from "get" and from "log" to ${to}.`;
      expect(told(drawn, edges)).toEqual([['reads_too_soon', 'send', both]]);
    });

    it('names no wire where a failure would keep a step from running all the same', () => {
      const others = ['get', 'log', 'tell'].map((id) => step(id));
      const nodes = [router(), ...others, step('send', '{{get.a ?? 0}}')];
      expect(told(nodes, 'start>get start>send get>if:0:error if>log if>tell:1')).toEqual([
        elsewhere('send', 'can fail: it uses "get" but doesn\'t wait for it'),
      ]);
    });

    it('is told only that a Wait returns nothing, and not to wait for it', () => {
      const pause = node({
        id: 'pause',
        name: 'pause',
        node_type: 'orchestr:wait_for_duration',
        parameters: { amount: 1, unit: 'minutes' },
      });
      const start = node({ id: 'start', name: 'Start', node_type: 'orchestr:webhook', parameters: {} });
      const nodes = [start, pause, step('send', '{{pause.a}}')];
      const report = validateAuthoredIr(doc({ nodes, edges: wires('start>pause start>send') }), FACTS);
      expect([report.warnings, report.ref_warnings]).toEqual([
        [],
        ['"send" references "pause", which produces no output — reference a step before it'],
      ]);
    });

    it('is told of a tool by each agent that has it', () => {
      const second = node({ ...agent(), id: 'second', name: 'second' });
      const nodes = [step('get'), agent(), second, step('look', '{{get.a}}')];
      const tools = 'agent>look:0:tool second>look:0:tool';
      const wire = (to: string) => early('look', 'get', `"${to}", which uses "look"`);
      expect(told(nodes, `start>get get>agent start>second ${tools}`)).toEqual([wire('second')]);
      expect(told(nodes, `start>get get>second start>agent ${tools}`)).toEqual([wire('agent')]);
      expect(told(nodes, `start>get start>agent start>second ${tools}`)).toEqual([wire('agent')]);
      expect(told(nodes, `start>get get>agent get>second ${tools}`)).toEqual([]);
    });

    it('is told before what fails nothing, and after what fails in every run', () => {
      const wait = node({
        id: 'wait',
        name: 'wait',
        node_type: 'orchestr:wait_for_event',
        parameters: { topic: 'approval', timeout_ms: 'soon' },
      });
      const nodes = [wait, step('get'), step('send', '{{get.a}}'), loop('each', { items: 'a, b' })];
      const codes = told(nodes, 'start>wait start>get start>send start>each').map(([code]) => code);
      expect(codes).toEqual(['loop_without_list', 'reads_too_soon', 'time_limit_not_used']);
    });

    it('says that it can fail where no wire helps and the other may be done by chance', () => {
      const nodes = [router(), step('a'), step('get'), step('send', '{{get.a}}')];
      expect(told(nodes, 'start>if if>send if>a if>a:1 a>get')).toEqual([
        [
          'reads_too_soon',
          'send',
          '"send" can fail: it uses "get" but doesn\'t wait for it. Use a step that comes before "send".',
        ],
      ]);
    });

    it('names the output of a loop to draw the wire from', () => {
      const nodes = [loop('each'), step('get'), step('send', '{{each}}')];
      expect(told(nodes, 'start>each each>get start>send')).toEqual([
        early('send', 'each', '"send"', 'the "after" output of "each"'),
      ]);
    });

    it('is told of an If too, and not of what stands behind a ??', () => {
      expect(told([step('get'), router('{{get.a}}')], 'start>get start>if')).toEqual([early('if', 'get')]);
      const nodes = [step('get'), step('other'), step('send', '{{get.a ?? other.b}}')];
      expect(told(nodes, 'start>get start>other get>send')).toEqual([]);
    });

    it('is not told of an If that is read, which has a warning of its own', () => {
      const nodes = [node({ id: 'start', name: 'Start', node_type: 'orchestr:webhook', parameters: {} })];
      const drawn = doc({
        nodes: [...nodes, router(), step('send', '{{if.x}}')],
        edges: wires('start>if start>send'),
      });
      const { warnings, ref_warnings } = validateAuthoredIr(drawn, FACTS);
      expect([warnings, ref_warnings]).toEqual([
        [],
        ['"send" references "if", which produces no output — reference a step before it'],
      ]);
    });

    it('says to wire it to the loop or the agent, where the step is inside of one', () => {
      const inLoop = [step('get'), loop('each'), step('send', '{{get.a}} {{item}}')];
      expect(told(inLoop, 'start>get start>each each>send')).toEqual([
        early('send', 'get', '"each", which "send" is in'),
      ]);
      expect(told(inLoop, 'start>get get>each each>send')).toEqual([]);
      const asTool = [step('get'), agent(), step('send', '{{get.a}}')];
      expect(told(asTool, 'start>get start>agent agent>send:0:tool')).toEqual([
        early('send', 'get', '"agent", which uses "send"'),
      ]);
      expect(told(asTool, 'start>get get>agent agent>send:0:tool')).toEqual([]);
      expect(told([router(), ...inLoop], 'start>get start>if if>each each>send')).toEqual([
        early('send', 'get', '"if", which comes before "send"'),
      ]);
      expect(told([router(), ...asTool], 'start>get start>if if>agent agent>send:0:tool')).toEqual([
        early('send', 'get', '"if", which comes before "send"'),
      ]);
    });

    it('says to use the loop instead of a step in its rounds', () => {
      const rounds = [loop('each'), step('get'), step('send', '{{get.a}} {{each}}')];
      const instead = unread('send', 'get', ' inside "each"', 'each');
      expect(told(rounds, 'start>each each>get each>send:1')).toEqual([instead]);
      const twice = [loop('outer'), loop('inner'), step('get'), step('send', '{{get.a}}')];
      expect(told(twice, 'start>outer outer>inner inner>get inner>send:1')).toEqual([
        unread('send', 'get', ' inside "inner"', 'inner'),
      ]);
      expect(told(twice, 'start>outer outer>inner inner>get outer>send:1')).toEqual([
        unread('send', 'get', ' inside "outer"', 'outer'),
      ]);
    });

    it('says to use the agent instead of its tool', () => {
      const tool = [agent(), step('get'), step('send', '{{get.a}}')];
      const instead = unread('send', 'get', ', a tool of "agent"', 'agent');
      expect(told(tool, 'start>agent agent>get:0:tool agent>send')).toEqual([instead]);
      const inLoop = [loop('each'), ...tool];
      expect(told(inLoop, 'start>each each>agent agent>get:0:tool each>send:1')).toEqual([
        unread('send', 'get', ' inside "each"', 'each'),
      ]);
      const handled = [...tool, step('fix')];
      expect(told(handled, 'start>agent agent>get:0:tool agent>send agent>fix:0:error')).toEqual([instead]);
    });

    it('names no loop or agent that has returned nothing by then either', () => {
      expect(told([loop('each'), step('get', '{{each}}')], 'start>each each>get')).toEqual([
        unseen('get', 'each'),
      ]);
      expect(told([agent(), step('get', '{{agent.text}}')], 'start>agent agent>get:0:tool')).toEqual([
        unseen('get', 'agent'),
      ]);
      const before = [step('send', '{{get.a}}'), loop('each'), step('get')];
      expect(told(before, 'start>send send>each each>get')).toEqual([unseen('send', 'get')]);
      const condition = { left: '1', op: 'eq', right: '1' };
      const again = loop('again', { mode: 'while', condition, max_iterations: 3 });
      expect(told([again, before[0]!, step('get')], 'start>again again>send send>get')).toEqual([
        unseen('send', 'get'),
      ]);
      const tools = [agent(), step('get'), step('send', '{{get.a}}')];
      expect(told(tools, 'start>agent agent>get:0:tool agent>send:0:tool')).toEqual([unseen('send', 'get')]);
    });

    it('is not told of a step behind the agent whose tool it is as well, which is refused for that', () => {
      const start = node({ id: 'start', name: 'Start', node_type: 'orchestr:webhook', parameters: {} });
      const nodes = [start, agent(), step('send', '{{agent.text}}')];
      const edges = wires('start>agent agent>send agent>send:0:tool');
      const { errors, warnings } = validateForSave(doc({ nodes, edges }), FACTS);
      expect(errors.map(({ message }) => message)).toEqual([
        '"send" can\'t be an agent\'s tool: it is a step of the flow too. Give the agent its own copy.',
      ]);
      expect(warnings).toEqual([]);
    });

    it('is not told of what a run has by then', () => {
      const failed = [
        step('pay'),
        step('fix', '{{pay.error.message}}'),
        step('mail', '{{pay.id ?? "none"}}'),
      ];
      expect(told(failed, 'start>pay pay>mail pay>fix:0:error fix>mail')).toEqual([]);
      const twice = [
        loop('outer'),
        loop('inner'),
        step('get'),
        step('send', '{{get.a}} {{item}} {{itemIndex}}'),
      ];
      expect(told(twice, 'start>get get>outer outer>inner inner>send')).toEqual([]);
      const sameName = [loop('each'), step('item'), step('send', '{{item}}')];
      expect(told(sameName, 'start>each start>item each>send')).toEqual([]);
      const condition = { left: '{{get.more}}', op: 'eq', right: 'yes' };
      const again = loop('again', { mode: 'while', condition, max_iterations: 3 });
      expect(told([again, step('get', '{{loopRound}}')], 'start>again again>get')).toEqual([]);
    });
  });
});
