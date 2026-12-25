/** A document that saves, with a data reference broken in every way a save warns of. */
export const BROKEN_REFERENCES: Record<string, unknown> = {
  version: '1.0',
  name: 'every reference',
  edges: [
    {
      id: 'e1',
      source_node_id: 'start',
      target_node_id: 'price',
      port_type: 'main',
      source_port: 0,
      target_port: 0,
    },
    {
      id: 'e2',
      source_node_id: 'price',
      target_node_id: 'dear',
      port_type: 'main',
      source_port: 0,
      target_port: 0,
    },
    {
      id: 'e3',
      source_node_id: 'dear',
      target_node_id: 'say',
      port_type: 'main',
      source_port: 0,
      target_port: 0,
    },
    {
      id: 'e4',
      source_node_id: 'say',
      target_node_id: 'count',
      port_type: 'main',
      source_port: 0,
      target_port: 0,
    },
    {
      id: 'e5',
      source_node_id: 'count',
      target_node_id: 'ask',
      port_type: 'main',
      source_port: 0,
      target_port: 0,
    },
    {
      id: 'e6',
      source_node_id: 'ask',
      target_node_id: 'mail',
      port_type: 'main',
      source_port: 0,
      target_port: 0,
    },
    {
      id: 'e7',
      source_node_id: 'mail',
      target_node_id: 'helper',
      port_type: 'main',
      source_port: 0,
      target_port: 0,
    },
  ],
  settings: {
    execution_order: 'v1',
    extra: {},
  },
  metadata: {},
  nodes: [
    {
      id: 'start',
      name: 'Start',
      node_type: 'orchestr:webhook',
      type_version: 1,
      position: {
        x: 0,
        y: 0,
      },
      metadata: {},
      parameters: {
        path: '{{$vars.channel}}',
      },
    },
    {
      id: 'price',
      name: 'Get price',
      node_type: 'text.concat',
      type_version: 1,
      position: {
        x: 1,
        y: 0,
      },
      metadata: {},
      parameters: {
        texts: ['{{gone.x}}', '{{start.body}}', '{{price.text}}', '{{trigger.a ?? lost.b}}'],
        separator: '{{$account.email}}',
      },
    },
    {
      id: 'dear',
      name: 'Is it dear',
      node_type: 'orchestr:if',
      type_version: 1,
      position: {
        x: 2,
        y: 0,
      },
      metadata: {},
      parameters: {
        left: '{{price.text??3}}',
        op: 'gt',
        right: '{{$account.name}}',
      },
    },
    {
      id: 'say',
      name: 'Say',
      node_type: 'text.concat',
      type_version: 1,
      position: {
        x: 3,
        y: 0,
      },
      metadata: {},
      parameters: {
        texts: ['{{dear.then}}', '{{price.text ?? }}', '{{$vars.chanel}}'],
        separator: '',
      },
    },
    {
      id: 'count',
      name: 'Count',
      node_type: 'orchestr:code',
      type_version: 1,
      position: {
        x: 4,
        y: 0,
      },
      metadata: {},
      parameters: {
        language: 'js',
        code: "return '{{price.text}}'",
      },
    },
    {
      id: 'ask',
      name: 'Ask',
      node_type: 'orchestr:wait_for_event',
      type_version: 1,
      position: {
        x: 5,
        y: 0,
      },
      metadata: {},
      parameters: {
        topic: 'ok-{{price.text}}',
        timeout_ms: 60000,
      },
    },
    {
      id: 'mail',
      name: 'Send mail',
      node_type: 'slack.send_channel_message',
      type_version: 1,
      position: {
        x: 6,
        y: 0,
      },
      metadata: {},
      parameters: {
        channel: 'C1',
        text: '{{$account.address}} {{gone.y}}',
      },
    },
    {
      id: 'helper',
      name: 'Helper',
      node_type: 'orchestr:agent',
      type_version: 1,
      position: {
        x: 7,
        y: 0,
      },
      metadata: {},
      parameters: {
        system_prompt: 'Be kind to {{price.text}}',
        user_message: 'Hi',
        model: {
          provider: 'claude',
          model: 'claude-sonnet-5-6',
        },
      },
    },
  ],
};

/** What a save says of them, in order, each with its step. */
export const SAID_OF_THEM: [node_id: string, message: string][] = [
  [
    'start',
    '"Start" uses {{$vars.channel}}, but a trigger\'s settings are never filled in — write the value itself there',
  ],
  ['price', '"Get price" references {{gone.x}}, but no step "gone" exists — the run would fail there'],
  ['price', '"Get price" references the trigger step by id — use {{trigger.…}} instead'],
  ['price', '"Get price" references its own output, which doesn\'t exist yet when it runs'],
  [
    'price',
    '"Get price" references {{trigger.a ?? lost.b}}, but no step "lost" exists — so it never gives a value',
  ],
  ['dear', '"Is it dear" uses {{$account.name}}, but only an app step that runs as a connected account can'],
  ['dear', '"Is it dear" uses {{price.text??3}}. Put a space on each side of ??: {{price.text ?? 3}}'],
  ['say', '"Say" references "Is it dear", which produces no output — reference a step before it'],
  [
    'count',
    '"Count" has {{price.text}} in its code, where references are not filled in — write steps.price… instead',
  ],
  [
    'ask',
    '"Ask" has {{price.text}} in its topic, where references are not filled in — write the topic itself, as nobody can answer it under the value you meant',
  ],
  ['mail', '"Send mail" uses {{$account.address}}, but an account has only an email, handle, id and name'],
  ['mail', '"Send mail" references {{gone.y}}, but no step "gone" exists — the run would fail there'],
  [
    'helper',
    '"Helper" has {{price.text}} in its system prompt, where references are not filled in — put it in "Task / user message" instead',
  ],
  [
    'say',
    '"Say" uses {{price.text ??}}, which can\'t be read. After ?? comes another reference or, as the last one, a number or a text in double quotes.',
  ],
  [
    'price',
    '"Get price" uses {{$account.email}}, but its action signs in to nothing, so nothing can fill it',
  ],
  [
    'say',
    '"Say" uses {{$vars.chanel}}, but this workspace has no variable "chanel" — add it, or write the value itself',
  ],
];
