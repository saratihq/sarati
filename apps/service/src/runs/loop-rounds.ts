import type { EntityManager } from 'typeorm';

import { isRecord } from '../common/json-util';
import { nameSaid } from '../common/said';
import { cutText } from '../common/whole-json';
import { writtenIn } from '../compiler/ref-lint';
import type { RuntimeRunEntity } from '../database/entities/runtime-run.entity';
import { rawQuery } from '../database/raw-query';
import type { DagForEachNode, DagNode, DagPlan, DagWhileNode } from '../runtime/dag-plan';
import { childPlans } from '../runtime/event-wait';
import { failureReader } from '../runtime/failed-reads';
import { readingInPlan } from '../runtime/reference-grammar';
import { resolveReference } from '../runtime/reference-resolver';
import { itemRound, TRIGGER_NAME, VARS_NAME, whileRound } from '../runtime/run-names';
import { stepNameIn, type TruncatedValue, truncatedValueOf } from '../runtime/run-recorder.service';

/** What is told of a loop's rounds. */
export interface LoopRounds {
  /** How many its list asks for; null where that can't be read back, and for a loop that repeats until a condition. */
  rounds: number | null;
  /** What each round asked about worked on, in a word, by its place in the list; none for one whose item has no word. */
  words: Record<number, string>;
  /** Every round whose word holds the text looked for; only when one was. */
  found?: number[];
}

/** Which rounds a word is asked for, by their place in the list, and the text to look for in all of them. */
export interface RoundsAsked {
  of: readonly number[];
  text?: string;
}

/** The run read: its row, and what its durable workflow holds whole of what the row and its steps' rows keep the start of. */
export interface RunOfLoops {
  row: Pick<RuntimeRunEntity, 'id' | 'plan' | 'status' | 'vars'>;
  startedWith: () => Promise<{ plan: DagPlan; scope: Record<string, unknown> } | null>;
  stepReturned: (stepKey: string) => Promise<{ value: unknown } | null>;
}

type Loop = DagForEachNode | DagWhileNode;
type Scope = Record<string, unknown>;

/** One stretch of a step key: a round of a loop, or the error lane of a step. */
interface Stretch {
  /** The key up to and with this stretch. */
  path: string;
  loop: Loop | null;
  round: number;
}

// What an item is called by, in the order looked for.
const WORDS = ['name', 'title', 'email', 'subject', 'number', 'id'];

/** The names of the loops that `stepKeys` ran in, by id, as the plan the run was recorded with has them. */
export function loopNames(stepKeys: Iterable<string>, stepNames: unknown): Record<string, string> {
  const names: Record<string, string> = {};
  for (const key of stepKeys) {
    for (const [, id] of key.matchAll(/(?:^|\/)([^/#]+)#\d+(?=\/)/g)) {
      if (Object.hasOwn(names, id!)) continue;
      const name = stepNameIn(stepNames, id!);
      if (name !== null) names[id!] = name;
    }
  }
  return names;
}

/** The rounds of the loop `key` names in a run, read back from its plan and what its steps returned; null when it has no such loop. */
export async function loopRounds(
  em: EntityManager,
  run: RunOfLoops,
  key: string,
  asked: RoundsAsked,
): Promise<LoopRounds | null> {
  const unknown = { rounds: null, words: {}, ...(asked.text === undefined ? {} : { found: [] }) };
  const plan = await planOf(run);
  if (!plan) return unknown;
  const nodes = nodesOf(plan);
  const place = placeOf(nodes, key);
  if (!place) return null;
  if (place.loop.kind === 'while') return unknown;
  const items = await itemsOf(em, run, plan, nodes, place.loop, place.within);
  if (items === null) return { ...unknown, rounds: writtenRounds(place.loop) };
  return {
    rounds: items.length,
    words: Object.fromEntries(
      asked.of.flatMap((round) => {
        const word = wordFor(items[round]);
        return word === null ? [] : [[round, word]];
      }),
    ),
    ...(asked.text === undefined ? {} : { found: roundsWith(items, asked.text) }),
  };
}

// A plan too large for its row is whole in the run's workflow only.
async function planOf({ row, startedWith }: RunOfLoops): Promise<DagPlan | null> {
  if (Array.isArray(row.plan?.nodes)) return row.plan as unknown as DagPlan;
  return row.plan ? ((await startedWith())?.plan ?? null) : null;
}

/** A word for what a round worked on: the item itself, or the first of its fields a person would call it by. */
export function wordFor(item: unknown): string | null {
  const own = printed(item);
  if (own !== null || !isRecord(item)) return own;
  const fields = new Map(Object.entries(item).map(([name, value]) => [name.toLowerCase(), value]));
  return WORDS.map((name) => printed(fields.get(name))).find((word) => word !== null) ?? null;
}

function printed(value: unknown): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const line = cutText(String(value), 1000).replace(/\s+/g, ' ').trim();
  return line === '' ? null : nameSaid(line);
}

function roundsWith(items: readonly unknown[], text: string): number[] {
  const wanted = text.toLowerCase();
  return items.flatMap((item, round) => (wordFor(item)?.toLowerCase().includes(wanted) ? [round] : []));
}

const writtenRounds = (loop: DagForEachNode): number | null =>
  Array.isArray(loop.items) ? loop.items.length : null;

/** The loop `key` names and what it runs within, outermost first; null when the plan has no such place. */
function placeOf(nodes: ReadonlyMap<string, DagNode>, key: string): { loop: Loop; within: Stretch[] } | null {
  const loopAt = (id: string): Loop | null => {
    const node = nodes.get(id);
    return node?.kind === 'forEach' || node?.kind === 'while' ? node : null;
  };
  const parts = key.split('/');
  const loop = loopAt(parts.pop()!);
  if (!loop) return null;
  const within: Stretch[] = [];
  let path = '';
  for (const part of parts) {
    path += `${part}/`;
    const round = /^(.+)#(\d+)$/.exec(part);
    const around = round && loopAt(round[1]!);
    if (round && !around) return null;
    within.push({ path, loop: around, round: Number(round?.[2] ?? 0) });
  }
  return { loop, within };
}

function nodesOf(plan: DagPlan): Map<string, DagNode> {
  const nodes = new Map<string, DagNode>();
  const open = [plan];
  for (let next = open.pop(); next; next = open.pop()) {
    for (const node of next.nodes) {
      nodes.set(node.id, node);
      open.push(...childPlans(node));
    }
  }
  return nodes;
}

/** The list `loop` went through, filled in as the run did; null when something it was made from isn't kept. */
async function itemsOf(
  em: EntityManager,
  run: RunOfLoops,
  plan: DagPlan,
  nodes: ReadonlyMap<string, DagNode>,
  loop: DagForEachNode,
  within: readonly Stretch[],
): Promise<unknown[] | null> {
  const around = within.flatMap((stretch) => (stretch.loop?.kind === 'forEach' ? [stretch.loop] : []));
  const filledIn = new Set(
    within.flatMap(({ loop: outer, round }) => Object.keys(knownIn(outer, null, round))),
  );
  const read = new Set([...around, loop].flatMap(({ items }) => namesReadIn(items)));
  const kept = await keptOf(
    em,
    run,
    nodes,
    [...read].filter((name) => !filledIn.has(name)),
    within,
    loop,
  );
  if (!kept) return null;
  const scope: Scope = { ...kept.get('') };
  for (const { path, loop: outer, round } of within) {
    const list = outer?.kind === 'forEach' ? listOf(plan, outer, scope) : null;
    if (outer?.kind === 'forEach' && !list) return null;
    Object.assign(scope, knownIn(outer, list, round), kept.get(path));
  }
  return listOf(plan, loop, scope);
}

/** What a round of `loop` fills in and can be read back: what the round before a while loop's gave can't. */
function knownIn(loop: Loop | null, list: unknown[] | null, round: number): Scope {
  if (!loop) return {};
  if (loop.kind === 'forEach') return itemRound(loop.itemVar, list?.[round], round);
  return { loopRound: whileRound(round).loopRound };
}

function listOf(plan: DagPlan, loop: DagForEachNode, scope: Scope): unknown[] | null {
  try {
    const list = resolveReference(
      loop.items,
      scope,
      undefined,
      undefined,
      undefined,
      failureReader(plan, loop),
    );
    return Array.isArray(list) ? (list as unknown[]) : null;
  } catch {
    // A list the run could not fill in either: it failed there, and said why.
    return null;
  }
}

/** The first name of everything `items` reads: a step's id, the trigger, the variables, or what a loop fills in. */
function namesReadIn(items: unknown): string[] {
  return writtenIn(items, readingInPlan).flatMap(({ alternatives }) =>
    alternatives.flatMap((one) => ('path' in one ? [one.path[0]?.name ?? ''] : [])),
  );
}

/** What the run keeps under each of `names`, by the path it ran on; null when one ran and what it gave isn't kept whole, or the run may not have come to `loop`. */
async function keptOf(
  em: EntityManager,
  { row, startedWith, stepReturned }: RunOfLoops,
  nodes: ReadonlyMap<string, DagNode>,
  names: readonly string[],
  within: readonly Stretch[],
  loop: DagForEachNode,
): Promise<Map<string, Scope> | null> {
  const start: Scope = {};
  const kept = new Map<string, Scope>([['', start]]);
  const open = new Set(names);
  const keep = (path: string, name: string, value: unknown): void => {
    kept.set(path, Object.assign(kept.get(path) ?? {}, { [name]: value }));
    open.delete(name);
  };
  if (open.has(VARS_NAME) && row.vars) keep('', VARS_NAME, row.vars);
  if (open.has(TRIGGER_NAME)) {
    const scope = (await startedWith())?.scope ?? {};
    if (Object.hasOwn(scope, TRIGGER_NAME)) keep('', TRIGGER_NAME, scope[TRIGGER_NAME]);
  }
  const paths = ['', ...within.map(({ path }) => path)];
  let gaveNothing = false;
  for (const { step_key, node_id, gave } of await stepsGave(em, row.id, [...open], paths)) {
    gaveNothing ||= gave === null;
    const cut = truncatedValueOf(gave);
    const whole = cut && (await stepReturned(step_key));
    if (cut && (!whole || !isWholeOf(cut, whole.value))) return null;
    keep(step_key.slice(0, -node_id.length), node_id, whole ? whole.value : gave);
  }
  for (const [name, value] of Object.entries(await endedWith(em, row, [...open]))) keep('', name, value);
  const cut = Object.values(start).some((value) => truncatedValueOf(value));
  if (cut || [...open].some((name) => !isWork(nodes.get(name)))) return null;
  if (await anyRan(em, row.id, [...open])) return null;
  // Past a step that gave nothing, as one still running, the list falls back only where the run came to the loop.
  const sure = !gaveNothing || row.status === 'completed';
  return sure || (await hasBegun(em, row.id, `${paths.at(-1)}${loop.id}#`)) ? kept : null;
}

/** Whether a step ran in the loop whose rounds' keys begin with `rounds`. */
async function hasBegun(em: EntityManager, runId: string, rounds: string): Promise<boolean> {
  const [found] = await rawQuery<{ begun: boolean }>(
    em,
    'SELECT EXISTS (SELECT 1 FROM runtime_run_steps WHERE run_id = $1 AND starts_with(step_key, $2)) AS begun',
    [runId, rounds],
  );
  return found?.begun === true;
}

/** Whether `value` is what the row kept only the start of. */
function isWholeOf(cut: TruncatedValue, value: unknown): boolean {
  const text = JSON.stringify(value) ?? '';
  return text.length === cut.size_chars && text.startsWith(cut.preview);
}

/** Whether `node` leaves a row when it runs, so that none means it was skipped. */
const isWork = (node: DagNode | undefined): boolean =>
  node !== undefined && !['forEach', 'while', 'parallel'].includes(node.kind);

const stepsGave = (
  em: EntityManager,
  runId: string,
  names: readonly string[],
  paths: readonly string[],
): Promise<Array<{ step_key: string; node_id: string; gave: unknown }>> =>
  names.length === 0
    ? Promise.resolve([])
    : rawQuery(
        em,
        `SELECT step_key, node_id, CASE WHEN continued THEN handed_on ELSE output END AS gave
           FROM runtime_run_steps WHERE run_id = $1 AND step_key = ANY($2)`,
        [runId, paths.flatMap((path) => names.map((name) => `${path}${name}`))],
      );

/** What a completed run ended with under each of `names` that it had. */
async function endedWith(
  em: EntityManager,
  row: RunOfLoops['row'],
  names: readonly string[],
): Promise<Scope> {
  if (row.status !== 'completed' || names.length === 0) return {};
  const found = await rawQuery<{ name: string; value: unknown }>(
    em,
    `SELECT key AS name, value FROM runtime_runs, json_each(outputs)
      WHERE id = $1 AND json_typeof(outputs) = 'object' AND key = ANY($2)`,
    [row.id, names],
  );
  return Object.fromEntries(found.map(({ name, value }) => [name, value]));
}

async function anyRan(em: EntityManager, runId: string, names: readonly string[]): Promise<boolean> {
  if (names.length === 0) return false;
  const [found] = await rawQuery<{ ran: boolean }>(
    em,
    'SELECT EXISTS (SELECT 1 FROM runtime_run_steps WHERE run_id = $1 AND node_id = ANY($2)) AS ran',
    [runId, names],
  );
  return found?.ran === true;
}
