import { actions, type ManifestProp } from '@sarati/actions-sdk';

import { AGENT_PROVIDER_LABEL, type AgentProvider } from '../runtime/agent';
import {
  CODE_LANGUAGE_CHOICES,
  CODE_LANGUAGES,
  type CodeLanguage,
  DEFAULT_CODE_LANGUAGE,
} from '../runtime/run-plan';

/**
 * The built-in engine's control nodes (`orchestr:*`) — the SINGLE SOURCE OF TRUTH for their
 * parameter schema; the palette and the compose catalog both derive from it (spec-guarded).
 */

/** The AI Agent's models are the text steps' own, vendor by vendor, so the two never offer different ones. */
const TEXT_STEP_MODELS: ReadonlyArray<{ provider: AgentProvider; field: ManifestProp | undefined }> = [
  { provider: 'claude', field: actions.ai.claudeGenerateText.toManifest().props.model },
  { provider: 'openai', field: actions.ai.openaiGenerateText.toManifest().props.model },
  { provider: 'gemini', field: actions.ai.geminiGenerateText.toManifest().props.model },
  { provider: 'mistral', field: actions.ai.mistralGenerateText.toManifest().props.model },
];

const AGENT_MODEL_OPTIONS = TEXT_STEP_MODELS.flatMap(({ provider, field }) =>
  (field?.options ?? []).map(({ label, value }) => ({
    label,
    value: { provider, model: value },
    group: AGENT_PROVIDER_LABEL[provider],
  })),
);

const CODE_LANGUAGE_LABELS: Record<CodeLanguage, string> = { js: 'JavaScript', ts: 'TypeScript' };

/** One configurable parameter on a control node. */
export type ControlNodeParam = {
  type: string;
  description: string;
  required: boolean;
  /** Seed value `defaultParamsFromSchema` writes onto a freshly-placed node. */
  defaultValue?: unknown;
  /** Advisory documented default (surfaced to the model; not seeded). */
  default?: unknown;
  /** The values it is offered with, in the editor's dropdown and to the composer. */
  options?: ReadonlyArray<{ label: string; value: unknown; group?: string }>;
  /** Read when the workflow is saved, so data from an earlier step can't fill it. */
  literal?: true;
};

/** A runtime control construct's catalog schema — the single source both surfaces derive from. */
export type ControlNodeSchema = {
  name: string;
  type: string;
  category: 'control';
  /** What the editor tells people; agents read the compose catalog's own words. */
  description: string;
  auth: 'none';
  parameters: Record<string, ControlNodeParam>;
};

export const CONTROL_NODE_SCHEMAS: readonly ControlNodeSchema[] = [
  {
    name: 'If',
    type: 'orchestr:if',
    category: 'control',
    description:
      "Branches the run: one way when a condition holds, another when it doesn't. Use it when a step should run only sometimes.",
    auth: 'none',
    parameters: {
      left: {
        type: 'string',
        description: 'Left value — a literal or a {{step.path}} reference',
        required: true,
      },
      op: {
        type: 'string',
        description: 'One of: eq, ne, gt, gte, lt, lte, contains, truthy, falsy',
        required: true,
        // Seeded so the editor's displayed operator and the deploy gate agree from node one.
        defaultValue: 'eq',
      },
      right: { type: 'string', description: 'Right value (omit for truthy/falsy)', required: false },
    },
  },
  {
    name: 'Switch',
    type: 'orchestr:switch',
    category: 'control',
    description:
      "Branches the run more than two ways and takes the first whose condition holds. Use it when the two ways of If aren't enough.",
    auth: 'none',
    parameters: {
      cases: {
        type: 'array',
        description:
          'Ordered list of conditions, one per output. Each is {left, op (eq|ne|gt|gte|lt|lte|contains|truthy|falsy), right}. Case i is output i (source_port i); the default/fallback is the next output (source_port = cases.length).',
        required: true,
      },
    },
  },
  {
    name: 'Reply',
    type: 'orchestr:respond',
    category: 'control',
    description:
      'Answers whoever asked, a chat visitor, an agent or an API call, and the run goes on. Use it where the answer is ready before the work is done.',
    auth: 'none',
    parameters: {
      answer: {
        type: 'longText',
        description: 'What the visitor gets, e.g. {{answer.text}}',
        required: true,
      },
    },
  },
  {
    name: 'Wait',
    type: 'orchestr:wait_for_duration',
    category: 'control',
    description:
      'Pauses the run for minutes, hours or days, then carries on. Use it for a reminder, or a follow-up three days later.',
    auth: 'none',
    parameters: {
      amount: { type: 'number', description: 'How long to wait, e.g. 3', required: true, literal: true },
      unit: {
        type: 'string',
        description: 'One of: minutes, hours, days',
        required: true,
        options: ['minutes', 'hours', 'days'].map((value) => ({ label: value, value })),
        literal: true,
      },
    },
  },
  {
    name: 'Wait for event',
    type: 'orchestr:wait_for_event',
    category: 'control',
    description:
      'Pauses the run until a person decides or another system answers, or the time is up. Use it for an approval before something goes out.',
    auth: 'none',
    parameters: {
      topic: {
        type: 'string',
        description: 'Event name the run waits for, e.g. manager_approval',
        required: true,
        literal: true,
      },
      timeout_ms: {
        type: 'number',
        description: 'How long to wait, in milliseconds',
        required: false,
        literal: true,
      },
    },
  },
  {
    name: 'Code',
    type: 'orchestr:code',
    category: 'control',
    description:
      'Runs your code on what the steps before it gave, and hands on what you return. Use it to transform data in a way no other step does.',
    auth: 'none',
    parameters: {
      language: {
        type: 'string',
        description: `Snippet language: ${CODE_LANGUAGE_CHOICES} (TypeScript is type-stripped before it runs). Default "${DEFAULT_CODE_LANGUAGE}".`,
        required: false,
        default: DEFAULT_CODE_LANGUAGE,
        options: CODE_LANGUAGES.map((value) => ({ label: CODE_LANGUAGE_LABELS[value], value })),
      },
      code: {
        type: 'string',
        description:
          'The snippet — an (async) function body. Read inputs via `steps`/`trigger` and `return` the output, e.g. `return { total: steps.calc.a + steps.calc.b };`',
        required: true,
      },
    },
  },
  {
    name: 'Loop',
    type: 'orchestr:loop',
    category: 'control',
    description:
      'Repeats steps, once for each item of a list or as long as a condition holds. Use it when many things need the same steps.',
    auth: 'none',
    parameters: {
      mode: {
        type: 'string',
        description:
          'Loop driver: "items" (iterate a collection, default) or "while" (repeat while a condition holds).',
        required: false,
      },
      items: {
        type: 'string',
        description:
          'items mode: expression resolving to an array, e.g. {{fetch_rows.rows}}, or the list itself as JSON, e.g. ["ana", "ben"] (required in items mode). Text a step returns is never read as a list, even if it looks like one.',
        required: false,
      },
      item_var: {
        type: 'string',
        description:
          'items mode: name bound to each element in the body (default "item"; index is <item_var>Index).',
        required: false,
      },
      condition: {
        type: 'object',
        description:
          'while mode: {left, op, right} (the same shape as IF) tested AFTER each round; the loop repeats while it holds (required in while mode).',
        required: false,
      },
      max_iterations: {
        type: 'number',
        description:
          'while mode: a positive integer hard cap on rounds — the required infinite-loop guard; reaching it stops the loop cleanly (required in while mode).',
        required: false,
      },
    },
  },
  {
    name: 'AI Agent',
    type: 'orchestr:agent',
    category: 'control',
    description:
      "Gives a task to an AI model, which calls the steps you connect as tools until it has an answer. Use it when you can't lay out the way to the answer beforehand.",
    auth: 'none',
    parameters: {
      system_prompt: {
        type: 'longText',
        description:
          'Instructions that steer the agent every turn — its role, how to use its tools, and when to stop. References like {{step.field}} are not filled in here; put them in input.',
        required: false,
      },
      input: {
        type: 'longText',
        description:
          'The task/user message the agent works on, usually a trigger field (e.g. {{trigger.message}}). Leave empty to hand the agent the whole trigger payload.',
        required: false,
      },
      model: {
        type: 'object',
        description:
          'The model to run, as { provider, model }: provider is one of openai|claude|gemini|mistral and model is that provider\'s model id, best one of the options (default { provider: "claude", model: "claude-opus-4-8" }).',
        required: false,
        options: AGENT_MODEL_OPTIONS,
      },
      connectionId: {
        type: 'string',
        description:
          "Optional — the model's account. With none chosen the model runs as the runner's only active account for the provider on a Default run, and a promoted run always runs as that environment's account for the provider (the same account the <provider>.generate_text LLM nodes use), chosen or not. Set it only to pin a Default run to an account the person picked.",
        required: false,
      },
      max_steps: {
        type: 'number',
        description:
          'Hard cap on model + tool rounds before the agent must answer — the infinite-loop guard; a positive integer (default 25, max 100).',
        required: false,
        default: 25,
      },
    },
  },
  {
    name: 'Call workflow',
    type: 'orchestr:call_workflow',
    category: 'control',
    description:
      'Runs another workflow and hands on its result. Use it for work that several workflows share.',
    auth: 'none',
    parameters: {
      workflow_id: {
        type: 'string',
        description: 'The workflow this step runs (its id). Cannot be the workflow you are editing.',
        required: true,
      },
      input: {
        type: 'object',
        description:
          "What the target workflow receives as its firing event — an object whose keys are the inputs it declares, read inside it as {{trigger.<key>}}. Values may reference this workflow's steps (e.g. {{trigger.email}}). Ignored when the node is wired as an agent tool: the model produces the input then.",
        required: false,
      },
    },
  },
];
