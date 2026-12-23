import type { WorkflowIR } from '../ir/models';
import type { DagNode, DagPlan } from '../runtime/dag-plan';
import { failureReader } from '../runtime/failed-reads';
import { resolveReference } from '../runtime/reference-resolver';
import { findReferences, replaceReferences, wholeReference } from '../runtime/reference-scan';
import { VARS_NAME } from '../runtime/run-names';
import { compileWorkflowIrDag } from './compile-ir-dag';
import { varsUsedBy } from './vars-used';

const FAILED = { __errored: true, error: { message: 'no' } };
const outputs: Record<string, unknown> = {
  trigger: { email: 'me@example.com', 'Any more??': 'no' },
  A: { text: 'hello', count: 0, none: null },
  F: { text: 'other', count: 2 },
  X: FAILED,
  G: { ...FAILED, text: 'half' },
  L: [{ A: { text: 'one' } }, { A: FAILED }],
  loopPrev: { A: FAILED },
  order: { name: 'pen' },
  [VARS_NAME]: { region: 'EU' },
};

/** What v0.2.38, before `??` had a meaning, read `text` as, kept here as it was; it throws where the step failed then. */
function before(text: string): unknown {
  const lookup = (content: string): unknown => {
    const [step, ...path] = content
      .split('.')
      .map((part) => part.trim())
      .filter((part) => part !== '');
    if (step === undefined || !Object.hasOwn(outputs, step)) throw new Error('unknown step');
    let current: unknown = outputs[step];
    for (const key of path) {
      if (current === null || current === undefined) return undefined;
      current = (current as Record<string, unknown>)[key];
    }
    return current;
  };
  const isText = (content: string): boolean => content.trim().startsWith('$');
  const whole = wholeReference(text);
  if (whole && !isText(whole.content)) return lookup(whole.content);
  return replaceReferences(text, findReferences(text), ({ start, end, content }) => {
    const value = isText(content) ? text.slice(start, end) : lookup(content);
    if (typeof value === 'string') return value;
    return value === undefined || value === null ? '' : JSON.stringify(value);
  });
}

const documentWith = (text: string): WorkflowIR =>
  ({
    version: '1',
    name: 'w',
    nodes: [
      { id: 'C', name: 'C', node_type: 'text.concat', type_version: 1, parameters: { text }, metadata: {} },
    ],
    edges: [],
    settings: {},
    metadata: {},
  }) as unknown as WorkflowIR;

/** A plan as live versions have them, each failure handled inside its step. */
const plan = {
  id: 'p',
  nodes: ['A', 'X', 'G', 'C'].map((id) => ({
    kind: 'action',
    id,
    guards: [],
    ...(id === 'C' ? {} : { onErrorBranch: { id: `${id}-lane`, nodes: [] } }),
  })) as unknown as DagNode[],
} satisfies DagPlan;

function now(text: string): unknown {
  const [step] = compileWorkflowIrDag(documentWith(text)).nodes as unknown as Array<{
    props: { text: string };
  }>;
  const reader = failureReader(plan, { id: 'C' });
  return resolveReference(step!.props.text, outputs, undefined, undefined, undefined, reader);
}

const FIRST = `A.text|A.gone|A.none|A|X.text|X|G.text|L.1.A.text|loopPrev.A.text|trigger.email|trigger.Any more??|order.name|Z.text|A.count + 1|$account.email|$now|"x"|5||`;
const LATER = `F.text|A|X.text|G.text|loopPrev.A.text|order.name|Z.text|friend|null|true|[]|{|"none"|'none'|"none|0|1.5||F.count + 1|$account.email|$now|$vars|$vars.|$vars.a.b|$vars.region|.$vars.region|vars$|vars$.region|{$vars.region`;

describe('a reference written before ?? had a meaning', () => {
  const texts = FIRST.split('|').flatMap((first) =>
    ['', ...LATER.split('|').map((one) => ` ?? ${one}`)].flatMap((second, i) =>
      (i === 0 ? [''] : ['', ...LATER.split('|').map((one) => ` ?? ${one}`)]).flatMap((third) => [
        `{{${first}${second}${third}}}`,
        `Dear {{${first}${second}${third}}},`,
      ]),
    ),
  );

  it('fails no step that it did not fail then, and what it gave stays', () => {
    const wrong: string[] = [];
    let ran = 0;
    for (const text of texts) {
      let was: unknown;
      try {
        was = before(text);
      } catch {
        continue;
      }
      ran += 1;
      try {
        const is = now(text);
        const gave = was !== undefined && !(text.startsWith('Dear') && was === 'Dear ,');
        if (gave && JSON.stringify(is) !== JSON.stringify(was)) wrong.push(`${text} gives ${String(is)}`);
      } catch (err) {
        wrong.push(`${text}: ${(err as Error).message}`);
      }
    }
    expect(wrong.slice(0, 10)).toEqual([]);
    expect(ran).toBeGreaterThan(10_000);
  });

  it('asks for the value of a variable only where it is read, and hands out none another way', () => {
    for (const text of texts) {
      const asked = varsUsedBy(documentWith(text)).length > 0;
      let is: unknown;
      try {
        is = now(text);
      } catch {
        continue;
      }
      if (asked) expect(text).toMatch(/ \?\? \$vars\.region\}\}/);
      if (JSON.stringify(is)?.includes('EU')) expect([text, asked]).toEqual([text, true]);
    }
  });
});
