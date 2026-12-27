import * as refLint from './ref-lint';

const lintDataRefs = (...args: Parameters<typeof refLint.lintDataRefs>): string[] =>
  refLint.lintDataRefs(...args).map(({ message }) => message);

function doc(nodes: Array<Record<string, unknown>>): Record<string, unknown> {
  return { version: '1.0', name: 'wf', nodes, edges: [], settings: {}, metadata: {} };
}

function node(
  id: string,
  name: string,
  nodeType: string,
  parameters: Record<string, unknown>,
): Record<string, unknown> {
  return {
    id,
    name,
    node_type: nodeType,
    type_version: 1,
    parameters,
    position: { x: 0, y: 0 },
    metadata: {},
  };
}

describe('lintDataRefs', () => {
  it('accepts refs to trigger, upstream actions, and wait_for_event outputs', () => {
    const ir = doc([
      node('trig1', 'Form trigger', 'orchestr:webhook_trigger', {}),
      node('aaa', 'Fetch row', 'sheets.get_row', { row: '{{trigger.row_id}}' }),
      node('www', 'Approval', 'orchestr:wait_for_event', { topic: 'ok' }),
      node('bbb', 'Notify', 'slack.send_message', {
        text: 'row {{aaa.body.id}} approved by {{www.approver}}',
      }),
    ]);
    expect(lintDataRefs(ir)).toEqual([]);
  });

  it('flags a ref whose root step does not exist', () => {
    const ir = doc([node('aaa', 'Notify', 'slack.send_message', { text: '{{ghost.field}}' })]);
    const warnings = lintDataRefs(ir);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('"Notify"');
    expect(warnings[0]).toContain('{{ghost.field}}');
    expect(warnings[0]).toContain('no step "ghost" exists');
  });

  it('judges each side of ??, and takes no fixed value for a step', () => {
    const uses = (text: string) =>
      lintDataRefs(
        doc([
          node('1st', 'Fetch', 'sheets.get_row', {}),
          node('aaa', 'Notify', 'slack.send_message', { text }),
        ]),
      );
    expect(uses('{{1st.name ?? trigger.name ?? "ghost.name"}}')).toEqual([]);
    expect(uses('{{1st.count ?? 5}}')).toEqual([]);
    expect(uses('{{1st.name ?? ghost.name}}')).toEqual([
      '"Notify" references {{1st.name ?? ghost.name}}, but no step "ghost" exists — so it never gives a value',
    ]);
    expect(uses('{{1st.rows ?? []}}')).toEqual([
      '"Notify" references {{1st.rows ?? []}}, but no step "[]" exists — so it never gives a value',
    ]);
    expect(uses('{{trigger.name??1st.name}}')).toEqual([
      '"Notify" uses {{trigger.name??1st.name}}. Put a space on each side of ??: {{trigger.name ?? 1st.name}}',
    ]);
    expect(uses('{{trigger.Any more??}} {{trigger.What??no}}')).toEqual([]);
  });

  it('gives only the start of a long reference, however it is broken', () => {
    const long = 'x'.repeat(100_000);
    for (const text of [`{{trigger.${long}??1st.name}}`, `{{1st.name ?? ${long} + 1}}`]) {
      const said = lintDataRefs(
        doc([
          node('1st', 'Fetch', 'sheets.get_row', {}),
          node('aaa', 'Notify', 'slack.send_message', { text }),
        ]),
      );
      expect(said.map((warning) => warning.length < 1_000)).toEqual([true]);
      expect(said[0]).toMatch(/^"Notify" uses \{\{.{199}…\}\}/);
    }
  });

  it('reads a step saved without a name like any other, and calls it by its id', () => {
    const nameless = { id: 'aaa', node_type: 'slack.send_message', parameters: { text: '{{ghost.x}}' } };
    const reader = node('bbb', 'Notify', 'slack.send_message', { text: '{{aaa.text}}' });
    expect(lintDataRefs({ nodes: [nameless, reader] })).toEqual([
      '"aaa" references {{ghost.x}}, but no step "ghost" exists — the run would fail there',
    ]);
  });

  it('finds refs nested in arrays and objects, deduped per step+root', () => {
    const ir = doc([
      node('aaa', 'Notify', 'slack.send_message', {
        blocks: [{ text: '{{ghost.a}}' }, { text: '{{ghost.b}}' }],
        other: { deep: 'x-{{ghost.c}}-y' },
      }),
    ]);
    expect(lintDataRefs(ir)).toHaveLength(1);
  });

  it('flags refs to steps that produce no output (IF)', () => {
    const ir = doc([
      node('iff', 'Route it', 'orchestr:if', { left: '{{trigger.x}}', op: 'truthy' }),
      node('aaa', 'Notify', 'slack.send_message', { text: '{{iff.result}}' }),
    ]);
    const warnings = lintDataRefs(ir);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('"Route it"');
    expect(warnings[0]).toContain('produces no output');
  });

  it('suggests {{trigger.…}} when a ref points at the trigger node by id', () => {
    const ir = doc([
      node('trig1', 'Form trigger', 'orchestr:webhook', {}),
      node('aaa', 'Notify', 'slack.send_message', { text: '{{trig1.email}}' }),
    ]);
    const warnings = lintDataRefs(ir);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('{{trigger.…}}');
  });

  it('flags a self-reference', () => {
    const ir = doc([node('aaa', 'Notify', 'slack.send_message', { text: '{{aaa.text}}' })]);
    const warnings = lintDataRefs(ir);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('its own output');
  });

  it('skips reserved and non-native syntax instead of crying wolf', () => {
    const ir = doc([
      node('aaa', 'Call API', 'http.send_request', {
        auth: '{{$auth.token}}',
        legacy: '{{ $json.a.b }}',
        legacyNode: '{{ $node["Other"].json.x }}',
        js: '{{ 1 + 2 }}',
        quoted: '{{ "not a ref" }}',
        empty: '{{}}',
      }),
    ]);
    expect(lintDataRefs(ir)).toEqual([]);
  });

  it('ignores trigger-node parameters and malformed docs', () => {
    const ir = doc([node('trig1', 'Poller', 'sheets.new_row_trigger', { note: '{{ghost.x}}' })]);
    expect(lintDataRefs(ir)).toEqual([]);
    expect(lintDataRefs({})).toEqual([]);
    expect(lintDataRefs({ nodes: 'nope' })).toEqual([]);
    expect(lintDataRefs({ nodes: [{ id: 1 }] })).toEqual([]);
  });

  it('accepts a loop body ref to the item variable and its index (items mode)', () => {
    const ir = doc([
      node('lp', 'Loop', 'orchestr:loop', { mode: 'items', items: '{{trigger.rows}}', item_var: 'item' }),
      node('bbb', 'Notify', 'slack.send_message', { text: '{{item.name}} at #{{itemIndex}}' }),
    ]);
    expect(lintDataRefs(ir)).toEqual([]);
  });

  it('accepts a while-loop body ref to loopRound / loopPrev', () => {
    const ir = doc([
      node('lp', 'Loop', 'orchestr:loop', {
        mode: 'while',
        condition: { left: '{{loopRound}}', op: 'lt', right: '5' },
        max_iterations: 100,
      }),
      node('bbb', 'Notify', 'slack.send_message', { text: 'round {{loopRound}} prev {{loopPrev.value}}' }),
    ]);
    expect(lintDataRefs(ir)).toEqual([]);
  });

  it('accepts a custom item_var and its Index alias', () => {
    const ir = doc([
      node('lp', 'Loop', 'orchestr:loop', { mode: 'items', items: '{{trigger.rows}}', item_var: 'row' }),
      node('bbb', 'Notify', 'slack.send_message', { text: '{{row.id}} #{{rowIndex}}' }),
    ]);
    expect(lintDataRefs(ir)).toEqual([]);
  });

  it('accepts a ref to the loop node output (its per-round array)', () => {
    const ir = doc([
      node('lp', 'Loop', 'orchestr:loop', { mode: 'items', items: '{{trigger.rows}}', item_var: 'item' }),
      node('bbb', 'Notify', 'slack.send_message', { text: '{{lp.length}} rounds' }),
    ]);
    expect(lintDataRefs(ir)).toEqual([]);
  });

  it('flags a ref to a switch, which routes and produces no output', () => {
    const ir = doc([
      node('sw', 'Route', 'orchestr:switch', { cases: [{ left: '{{trigger.x}}', op: 'eq', right: '1' }] }),
      node('bbb', 'Notify', 'slack.send_message', { text: '{{sw.result}}' }),
    ]);
    const warnings = lintDataRefs(ir);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('"Route"');
    expect(warnings[0]).toContain('produces no output');
  });

  it('still flags a genuine unknown-step typo even when a loop exists', () => {
    const ir = doc([
      node('lp', 'Loop', 'orchestr:loop', { mode: 'items', items: '{{trigger.rows}}', item_var: 'item' }),
      node('bbb', 'Notify', 'slack.send_message', { text: '{{ghost.field}}' }),
    ]);
    const warnings = lintDataRefs(ir);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('no step "ghost" exists');
  });

  describe('{{$account…}} — the account a step runs as', () => {
    it('accepts an account field on an app step that runs as a connection', () => {
      const ir = doc([
        node('mail', 'Email me', 'gmail.send_email', {
          connectionId: 'conn-1',
          to: '{{$account.email}}',
          subject: 'Digest for {{ $account.name }}',
        }),
      ]);
      expect(lintDataRefs(ir)).toEqual([]);
    });

    it('flags a field an account does not have', () => {
      const ir = doc([
        node('mail', 'Email me', 'gmail.send_email', { connectionId: 'conn-1', to: '{{$account.address}}' }),
      ]);
      expect(lintDataRefs(ir)).toEqual([
        '"Email me" uses {{$account.address}}, but an account has only an email, handle, id and name',
      ]);
    });

    it('leaves an app step with no account chosen to the account its run decides', () => {
      const ir = doc([node('mail', 'Email me', 'gmail.send_email', { to: '{{$account.email}}' })]);
      expect(lintDataRefs(ir)).toEqual([]);
    });

    it('still flags a field an account does not have on a step with no account chosen', () => {
      const ir = doc([node('mail', 'Email me', 'gmail.send_email', { to: '{{$account.address}}' })]);
      expect(lintDataRefs(ir)).toEqual([
        '"Email me" uses {{$account.address}}, but an account has only an email, handle, id and name',
      ]);
    });

    it('flags it anywhere but an app step — a trigger, a condition, an agent', () => {
      const ir = doc([
        node('trig', 'Webhook', 'orchestr:webhook', { secret: '{{$account.id}}' }),
        node('iff', 'Is it me', 'orchestr:if', { left: '{{$account.email}}', op: 'truthy' }),
        node('agent', 'Agent', 'orchestr:agent', { input: 'Write to {{$account.email}}' }),
      ]);
      expect(lintDataRefs(ir)).toEqual([
        '"Webhook" uses {{$account.id}}, but only an app step that runs as a connected account can',
        '"Is it me" uses {{$account.email}}, but only an app step that runs as a connected account can',
        '"Agent" uses {{$account.email}}, but only an app step that runs as a connected account can — write the value itself, or use it in a separate app step',
      ]);
    });

    it('says where it belongs when a step hands it to another workflow', () => {
      const ir = doc([
        node('call', 'Call', 'orchestr:call_workflow', { input: { to: '{{$account.email}}' } }),
      ]);
      expect(lintDataRefs(ir)).toEqual([
        '"Call" uses {{$account.email}}, but only an app step that runs as a connected account can — use it in the app step of the workflow it calls',
      ]);
    });
  });

  describe("an AI step's system prompt", () => {
    const agent = (system_prompt: string, extra: Record<string, unknown> = {}) =>
      node('agent', 'Agent', 'orchestr:agent', { system_prompt, input: '{{trigger.text}}', ...extra });
    const notFilled = (ref: string) =>
      `"Agent" has {{${ref}}} in its system prompt, where references are not filled in — put it in "Task / user message" instead`;

    it.each([
      ['the trigger', '{{trigger.body.name}}', 'trigger.body.name'],
      ['a step', 'Greet {{ fetch.name }}', 'fetch.name'],
      ['the item of a loop', '{{item.name}}', 'item.name'],
    ])('is not filled, so a reference to %s is named', (_what, prompt, ref) => {
      const ir = doc([
        node('fetch', 'Fetch', 'http.send_request', {}),
        node('loop', 'Loop', 'orchestr:loop', { items: '{{fetch.rows}}' }),
        agent(prompt),
      ]);
      expect(lintDataRefs(ir)).toEqual([notFilled(ref)]);
    });

    it('is named once a step, however many it holds', () => {
      expect(lintDataRefs(doc([agent('{{trigger.a}} {{trigger.b}}')]))).toEqual([notFilled('trigger.a')]);
    });

    it('may hold any other braces: they are its own text', () => {
      const ir = doc([agent('Answer with {{first_name}}, {{agent.text}}, {{}} and {{ a b }}.')]);
      expect(lintDataRefs(ir)).toEqual([]);
    });

    it('leaves the task checked as every other field is', () => {
      expect(lintDataRefs(doc([agent('Be kind.', { input: '{{gone.x}}' })]))).toEqual([
        '"Agent" references {{gone.x}}, but no step "gone" exists — the run would fail there',
      ]);
    });
  });

  it.each([
    [
      node('hook', 'New order', 'orchestr:webhook', { path: '{{$vars.path}}' }),
      `"New order" uses {{$vars.path}}, but a trigger's settings are never filled in — write the value itself there`,
    ],
    [
      node('wait', 'Ask Ben', 'orchestr:wait_for_event', { topic: '{{ $vars.topic }}' }),
      `"Ask Ben" has {{$vars.topic}} in its topic, where references are not filled in — write the topic itself, as nobody can answer it under the value you meant`,
    ],
    [
      node('post', 'Post', 'slack.send_message', { text: '{{$vars.a}}', connectionId: '{{$vars.a}}' }),
      `"Post" uses {{$vars.a}}, but the field it is in is never filled in — write the value itself there`,
    ],
    [
      node('ai', 'Answer', 'orchestr:agent', { system_prompt: 'Be {{$vars.tone}}', input: '{{$vars.task}}' }),
      `"Answer" has {{$vars.tone}} in its system prompt, where references are not filled in — put it in "Task / user message" instead`,
    ],
  ])('warns of a variable where nothing is filled in: %#', (n, warning) => {
    expect(lintDataRefs(doc([n]))).toEqual([warning]);
  });

  it('leaves a variable alone where it is filled in', () => {
    const ir = doc([node('post', 'Post', 'slack.send_message', { text: 'To {{$vars.channel}}' })]);
    expect(lintDataRefs(ir)).toEqual([]);
  });

  describe("a Code step's own code", () => {
    const code = (text: string) => node('sum', 'Sum', 'orchestr:code', { language: 'js', code: text });
    const others = [
      node('hook', 'New order', 'orchestr:webhook', {}),
      node('get_price', 'Get price', 'http.send_request', {}),
      node('get-tax', 'Get tax', 'http.send_request', {}),
      node('loop', 'Loop', 'orchestr:loop', { items: '{{get_price.rows}}' }),
      node('iff', 'Is it new', 'orchestr:if', { left: '{{trigger.x}}', op: 'truthy' }),
    ];
    const warned = (text: string) => lintDataRefs(doc([...others, code(text)]));

    it.each([
      ['a step', '{{get_price.price}}', 'write steps.get_price… instead'],
      ['a step with a value to use without it', '{{get_price ?? 0}}', 'write steps.get_price… instead'],
      ['a step whose id is no name in code', '{{get-tax.rate}}', 'write steps["get-tax"]… instead'],
      ['the trigger', '{{trigger.name}}', 'write trigger… instead'],
      ['the trigger by its id', '{{hook.name}}', 'write trigger… instead'],
      ['the item of a loop', '{{item.name}}', 'write steps.item… instead'],
      ['a variable', '{{$vars.rate}}', 'write $vars… instead'],
      ['an If', '{{iff.result}}', '"Is it new" produces no output, so read a step before it'],
    ])('is not filled, so a reference to %s says what to do instead', (_what, ref, instead) => {
      expect(warned(`return "${ref}";`)).toEqual([
        `"Sum" has ${ref} in its code, where references are not filled in — ${instead}`,
      ]);
    });

    it('is named once a step, however many it holds', () => {
      expect(warned('return "{{gone.x}} {{trigger.a}} {{get_price.b}}";')).toEqual([
        '"Sum" has {{trigger.a}} in its code, where references are not filled in — write trigger… instead',
      ]);
    });

    it('may hold any other braces: they are its own text', () => {
      expect(warned('return "{{gone.x}} {{sum.x}} {{first_name}} {{a??b}} {{}} {{ a b }}";')).toEqual([]);
    });
  });

  it('says nothing of a reference in a field no run fills in', () => {
    const ir = doc([
      node('iff', 'Is it new', 'orchestr:if', { left: 'a', op: 'truthy', right: '{{gone.x}}' }),
    ]);
    expect(lintDataRefs(ir)).toEqual([]);
  });

  describe('the topic of a Wait for event', () => {
    const warned = (topic: unknown, more: object = {}) =>
      lintDataRefs(
        doc([
          node('hook', 'New order', 'orchestr:webhook', {}),
          node('get_price', 'Get price', 'http.send_request', {}),
          node('wait', 'Ask Ben', 'orchestr:wait_for_event', { topic, ...more }),
        ]),
      );

    it.each([
      ['{{get_price.id}}', '{{get_price.id}}'],
      ['order-{{trigger.id}}', '{{trigger.id}}'],
      ['{{get_price.id ?? "none"}}', '{{get_price.id ?? "none"}}'],
      ['{{hook.id}}', '{{hook.id}}'],
      ['{{gone.x}}', '{{gone.x}}'],
      ['{{wait.x}}', '{{wait.x}}'],
      ['{{trigger.id}} {{$vars.topic}} {{gone.x}}', '{{trigger.id}}'],
    ])('is taken as it is written, so a reference in it is warned about once: %s', (topic, ref) => {
      expect(warned(topic)).toEqual([
        `"Ask Ben" has ${ref} in its topic, where references are not filled in — write the topic itself, as nobody can answer it under the value you meant`,
      ]);
    });

    it('may be any text without one', () => {
      for (const topic of ['manager_approval', 'an {approval}', '{{}}', '{{ a b }}', undefined, 5])
        expect(warned(topic)).toEqual([]);
    });

    it('has the one warning there is for an account, and none for what another field holds', () => {
      expect(warned('{{$account.email}}')).toEqual([
        '"Ask Ben" uses {{$account.email}}, but only an app step that runs as a connected account can',
      ]);
      expect(warned('approval', { note: '{{gone.x}}' })).toEqual([]);
      expect(warned('approval', { note: '{{$vars.a}}' })).toEqual([
        '"Ask Ben" uses {{$vars.a}}, but the field it is in is never filled in — write the value itself there',
      ]);
    });
  });
});
