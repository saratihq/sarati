import { DomainError } from '../common/domain-error';
import { nameSaid } from '../common/said';
import {
  cloneIr,
  deepEqual,
  edgePortType,
  emptySettings,
  MAIN_PORT_TYPE,
  type IREdge,
  type IRNode,
  type Position,
  type WorkflowIR,
  type WorkflowSettings,
} from './models';

/**
 * Structural diff between two WorkflowIRs. Ordering is deterministic (node ids sorted, edge keys
 * sorted tuple-wise, dict paths sorted). Rename detection is PRESENTATIONAL ONLY — it must never
 * feed applyDiff/merge, where a collapsed rename would silently no-op against the ancestor.
 * It reads both documents through the dump normalizers below, because it must answer for whatever
 * is IN the database: throwing on a stored document breaks the diff view AND invariant #3, whose
 * no-diff check would then fall through and mint a version.
 */

export const IRDiffOperation = {
  ADD_NODE: 'add_node',
  REMOVE_NODE: 'remove_node',
  MODIFY_NODE: 'modify_node',
  RENAME_NODE: 'rename_node',
  ADD_EDGE: 'add_edge',
  REMOVE_EDGE: 'remove_edge',
  MODIFY_SETTINGS: 'modify_settings',
} as const;
export type IRDiffOperationType = (typeof IRDiffOperation)[keyof typeof IRDiffOperation];

/** A place inside a step or the document's settings, key by key from there. */
export type Place = readonly string[];

export interface IRDiffEntry {
  operation: IRDiffOperationType;
  target_id: string;
  /** For a person to read, so a long name's start: two steps can have the same one. */
  target_name: string | null;
  /** `keys` as text, by `pathOf`. */
  path: string | null;
  /** The place that changed; null when the whole step or connection did. */
  keys: Place | null;
  /** `undefined` where that side has no such key, which inside a value is not the same as null. */
  old_value?: unknown;
  new_value?: unknown;
}

/** A step shown as renamed although the new version has it under another id. */
export interface RenamePair {
  old_id: string;
  old_name: string;
  new_id: string;
  new_name: string;
}

export interface IRDiff {
  entries: IRDiffEntry[];
  summary: string;
  renames: RenamePair[];
}

function entry({
  target_name = null,
  ...partial
}: Partial<IRDiffEntry> & Pick<IRDiffEntry, 'operation' | 'target_id'>): IRDiffEntry {
  return {
    target_name: target_name && nameSaid(target_name),
    path: null,
    keys: null,
    old_value: null,
    new_value: null,
    ...partial,
  };
}

/** Stable tuple key for matching edges across versions — edge identity is the endpoints, not the id. */
/** The endpoint fields an edge is identified by; ports and lane default the way the engine reads them. */
export interface EdgeEndpoints {
  source_node_id: string;
  source_port?: number;
  target_node_id: string;
  target_port?: number;
  port_type?: string;
}

/** Edge identity is the endpoint TUPLE, never the `id` label (invariant #13) — defined here alone. */
export function edgeKey(edge: EdgeEndpoints): [string, number, string, number, string] {
  return [
    edge.source_node_id,
    edge.source_port ?? 0,
    edge.target_node_id,
    edge.target_port ?? 0,
    edgePortType(edge),
  ];
}

/** Two edges are the same edge when their endpoint tuples match. */
export function sameEdgeEndpoints(a: EdgeEndpoints, b: EdgeEndpoints): boolean {
  const [as, ap, at, atp, ax] = edgeKey(a);
  const [bs, bp, bt, btp, bx] = edgeKey(b);
  return as === bs && ap === bp && at === bt && atp === btp && ax === bx;
}

function compareEdgeKeys(a: ReturnType<typeof edgeKey>, b: ReturnType<typeof edgeKey>): number {
  for (let i = 0; i < a.length; i++) {
    const av = a[i]!;
    const bv = b[i]!;
    if (av === bv) continue;
    if (typeof av === 'number' && typeof bv === 'number') return av - bv;
    return String(av) < String(bv) ? -1 : 1;
  }
  return 0;
}

/** What a record holds under a key of its own; `undefined` when it has none. */
function own(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/** Whether a place holds the same on both sides: a whole field without a value may be missing or null, inside a value the two differ. */
export function sameAt(keys: Place, a: unknown, b: unknown): boolean {
  const isWholeField = keys.length <= 2;
  return (isWholeField && (a ?? null) === null && (b ?? null) === null) || deepEqual(a, b);
}

/** A place as text, `parameters.data['user.name'].id`, as a reference writes it: no two places read the same. */
export function pathOf(keys: Place): string {
  return keys
    .map((key) => (NEEDS_BRACKETS.test(key) ? `[${quoted(key)}]` : `.${key}`))
    .join('')
    .replace(/^\./, '');
}

// Around a plain name a reference drops spaces.
const NEEDS_BRACKETS = /^$|^\s|\s$|[.[\]]/;

/** A key between single quotes: `\'` and `\\` escaped, a double quote as it is, the rest as in JSON. */
function quoted(key: string): string {
  const inside = JSON.stringify(key).slice(1, -1).replaceAll('\\"', '"').replaceAll("'", "\\'");
  return `'${inside}'`;
}

interface FieldChange {
  keys: Place;
  old_value: unknown;
  new_value: unknown;
}

/** Room for the places a list of changes repeats, in characters; once it is used up, what changed inside a long place is one change of the whole. */
interface Room {
  left: number;
}

const roomForPlaces = (): Room => ({ left: 10_000_000 });
const LONG_PLACE = 200;

const lengthOf = (at: Place): number => at.reduce((sum, key) => sum + key.length + 1, 0);

/** Every place under `at` that differs, keys sorted; a list is one value. */
function diffRecords(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  at: Place,
  room: Room,
): FieldChange[] {
  const allKeys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  return allKeys.flatMap((key) => {
    const keys = [...at, key];
    const [old, now] = [own(before, key), own(after, key)];
    if (sameAt(keys, old, now)) return [];
    const length = lengthOf(keys);
    const isTold = (): boolean => room.left > 0 || length <= LONG_PLACE;
    if (isPlainRecord(old) && isPlainRecord(now) && isTold()) {
      const inside = diffRecords(old, now, keys, room);
      if (isTold()) return inside;
    }
    room.left -= length;
    return [{ keys, old_value: old, new_value: now }];
  });
}

function modified(node: { id: string; name: string }, change: FieldChange): IRDiffEntry {
  return entry({
    operation: IRDiffOperation.MODIFY_NODE,
    target_id: node.id,
    target_name: node.name,
    path: pathOf(change.keys),
    ...change,
  });
}

/** A step's account; an empty one is none. */
function accountOf({ credentials }: IRNode): IRNode['credentials'] {
  return credentials && Object.keys(credentials).length > 0 ? credentials : null;
}

/** Every change from one version of a step to another, its new name first. */
export function nodeChanges(before: IRNode, after: IRNode, room = roomForPlaces()): IRDiffEntry[] {
  const renamed =
    before.name === after.name
      ? []
      : [
          entry({
            operation: IRDiffOperation.RENAME_NODE,
            target_id: after.id,
            target_name: after.name,
            path: 'name',
            keys: ['name'],
            old_value: before.name,
            new_value: after.name,
          }),
        ];
  const whole = (
    [
      ['credentials', accountOf(before), accountOf(after)],
      ['position', before.position, after.position],
      ['node_type', before.node_type, after.node_type],
      ['type_version', before.type_version, after.type_version],
    ] as const
  ).flatMap(([key, old, now]) =>
    deepEqual(old, now) ? [] : [{ keys: [key], old_value: old, new_value: now }],
  );
  const changes = [
    ...diffRecords(before.parameters, after.parameters, ['parameters'], room),
    ...whole,
    ...diffRecords(before.metadata, after.metadata, ['metadata'], room),
  ];
  return [...renamed, ...changes.map((change) => modified(after, change))];
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** A node's canvas coordinates; a stored node that carries none sits at the origin. */
function positionOf(source: { position?: unknown }): Position {
  const pos = isPlainRecord(source.position) ? source.position : {};
  return { x: numOr0(pos.x), y: numOr0(pos.y) };
}

/** Full node payload as a plain record — the shape carried in add/remove diff entries. */
export function nodeDump(node: IRNode): Record<string, unknown> {
  return {
    id: node.id,
    name: node.name,
    node_type: node.node_type,
    type_version: node.type_version,
    parameters: isPlainRecord(node.parameters) ? node.parameters : {},
    position: positionOf(node),
    credentials: node.credentials ?? null,
    metadata: isPlainRecord(node.metadata) ? node.metadata : {},
  };
}

/** A connection as a person knows it, by its two steps, and by where it leaves the first when that isn't its first output. */
function nameOfEdge(edge: IREdge, steps: ReadonlyMap<string, IRNode>): string {
  const nameOf = (id: string): string => nameSaid(steps.get(id)?.name || id);
  const output = edge.source_port ? ` (output ${edge.source_port + 1})` : '';
  const lane = edge.port_type === MAIN_PORT_TYPE ? output : ` (${edge.port_type})`;
  return `${nameOf(edge.source_node_id)}${lane} → ${nameOf(edge.target_node_id)}`;
}

function edgeDump(edge: IREdge): Record<string, unknown> {
  return {
    id: edge.id,
    source_node_id: edge.source_node_id,
    source_port: edge.source_port,
    target_node_id: edge.target_node_id,
    target_port: edge.target_port,
    port_type: edge.port_type,
  };
}

/** Numbers values so that two get one number exactly when they are `deepEqual`. */
function contentNumbering(): (value: unknown) => number {
  const numbers = new Map<string, number>();
  return (value) => {
    const text = JSON.stringify(value, (_key, v: unknown) =>
      isPlainRecord(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v,
    );
    const number = numbers.get(text) ?? numbers.size;
    numbers.set(text, number);
    return number;
  };
}

/** The name of the step an entry adds or removes. */
function wholeName({ new_value, old_value }: IRDiffEntry): unknown {
  const node = new_value ?? old_value;
  return isPlainRecord(node) ? node.name : null;
}

/** High-precision add+remove pairing — presentation only, never fed to applyDiff/merge. */
function detectRenamePairs(entries: IRDiffEntry[]): { entries: IRDiffEntry[]; renames: RenamePair[] } {
  const added = entries.filter((e) => e.operation === IRDiffOperation.ADD_NODE);
  const removed = entries.filter((e) => e.operation === IRDiffOperation.REMOVE_NODE);
  // A step replaced by one of its name wasn't renamed: they are two steps, as a merge has them.
  const [addedNames, removedNames] = [added, removed].map((side) => new Set(side.map(wholeName)));
  const adds = added.filter((e) => !removedNames!.has(wholeName(e)));
  const removes = removed.filter((e) => !addedNames!.has(wholeName(e)));
  if (adds.length === 0 || removes.length === 0) return { entries, renames: [] };

  const removesByType = new Map<unknown, IRDiffEntry[]>();
  for (const rem of removes) {
    if (!isPlainRecord(rem.old_value)) continue;
    const type = rem.old_value.node_type;
    const bucket = removesByType.get(type) ?? [];
    bucket.push(rem);
    removesByType.set(type, bucket);
  }

  const contentId = contentNumbering();
  const paramsOf = new Map(
    [...adds.map((e) => [e, e.new_value] as const), ...removes.map((e) => [e, e.old_value] as const)].map(
      ([e, node]) => [
        e,
        contentId(isPlainRecord(node) && isPlainRecord(node.parameters) ? node.parameters : {}),
      ],
    ),
  );
  const matched: Array<[IRDiffEntry, IRDiffEntry]> = [];
  const usedRemoveIds = new Set<string>();

  for (const add of adds) {
    if (!isPlainRecord(add.new_value)) continue;
    const newPos = isPlainRecord(add.new_value.position) ? add.new_value.position : {};
    const newParams = isPlainRecord(add.new_value.parameters) ? add.new_value.parameters : {};

    for (const rem of removesByType.get(add.new_value.node_type) ?? []) {
      if (usedRemoveIds.has(rem.target_id)) continue;
      const oldValue = isPlainRecord(rem.old_value) ? rem.old_value : {};
      const oldPos = isPlainRecord(oldValue.position) ? oldValue.position : {};
      const samePosition =
        Math.abs(numOr0(newPos.x) - numOr0(oldPos.x)) < 5 &&
        Math.abs(numOr0(newPos.y) - numOr0(oldPos.y)) < 5;
      // `{} == {}` must NOT count as a rename signal.
      const sameParams = Object.keys(newParams).length > 0 && paramsOf.get(add) === paramsOf.get(rem);
      if (samePosition || sameParams) {
        matched.push([add, rem]);
        usedRemoveIds.add(rem.target_id);
        break;
      }
    }
  }

  if (matched.length === 0) return { entries, renames: [] };

  const matchedAddIds = new Set(matched.map(([a]) => a.target_id));
  const matchedRemoveIds = new Set(matched.map(([, r]) => r.target_id));
  const surviving = entries.filter(
    (e) =>
      !(e.operation === IRDiffOperation.ADD_NODE && matchedAddIds.has(e.target_id)) &&
      !(e.operation === IRDiffOperation.REMOVE_NODE && matchedRemoveIds.has(e.target_id)),
  );

  const renames: RenamePair[] = [];
  const room = roomForPlaces();
  for (const [add, rem] of matched) {
    const newValue = isPlainRecord(add.new_value) ? add.new_value : {};
    const oldValue = isPlainRecord(rem.old_value) ? rem.old_value : {};
    const oldName = typeof oldValue.name === 'string' ? oldValue.name : '';
    const newName = typeof newValue.name === 'string' ? newValue.name : '';
    renames.push({ old_id: rem.target_id, old_name: oldName, new_id: add.target_id, new_name: newName });

    surviving.push(
      entry({
        operation: IRDiffOperation.RENAME_NODE,
        target_id: add.target_id,
        target_name: newName,
        path: 'name',
        keys: ['name'],
        old_value: oldName,
        new_value: newName,
      }),
    );

    const oldParams = isPlainRecord(oldValue.parameters) ? oldValue.parameters : {};
    const newParams = isPlainRecord(newValue.parameters) ? newValue.parameters : {};
    const renamed = { id: add.target_id, name: newName };
    for (const change of diffRecords(oldParams, newParams, ['parameters'], room)) {
      surviving.push(modified(renamed, change));
    }

    const oldPos = isPlainRecord(oldValue.position) ? oldValue.position : {};
    const newPos = isPlainRecord(newValue.position) ? newValue.position : {};
    if (!deepEqual(oldPos, newPos)) {
      surviving.push(modified(renamed, { keys: ['position'], old_value: oldPos, new_value: newPos }));
    }
  }

  return { entries: surviving, renames };
}

function numOr0(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

/** Every node of a stored document, normalized and keyed by id; a non-object entry is not a node. */
function normalizedNodes(ir: WorkflowIR): Map<string, IRNode> {
  const nodes = new Map<string, IRNode>();
  for (const raw of Array.isArray(ir.nodes) ? ir.nodes : []) {
    if (isPlainRecord(raw)) {
      const node = irNodeFromDump(raw);
      nodes.set(node.id, node);
    }
  }
  return nodes;
}

/** Every edge of a stored document, normalized (so an absent lane is `main`, decided once). */
function normalizedEdges(ir: WorkflowIR): IREdge[] {
  const edges: IREdge[] = [];
  for (const raw of Array.isArray(ir.edges) ? ir.edges : []) {
    if (isPlainRecord(raw)) edges.push(irEdgeFromDump(raw));
  }
  return edges;
}

/** A stored document's settings; an absent block is the default one, never a crash. */
function normalizedSettings(ir: WorkflowIR): WorkflowSettings {
  const raw: Record<string, unknown> = isPlainRecord(ir.settings) ? ir.settings : {};
  const fallback = emptySettings();
  return {
    execution_order: typeof raw.execution_order === 'string' ? raw.execution_order : fallback.execution_order,
    extra: isPlainRecord(raw.extra) ? raw.extra : fallback.extra,
  };
}

/** The ids of the steps of either version that have each name, as an entry says it. */
export function stepIdsByName(oldIr: WorkflowIR, newIr: WorkflowIR): Map<string, Set<string>> {
  const idsOf = new Map<string, Set<string>>();
  for (const { id, name } of [...normalizedNodes(oldIr).values(), ...normalizedNodes(newIr).values()]) {
    const said = name && nameSaid(name);
    if (said) idsOf.set(said, (idsOf.get(said) ?? new Set()).add(id));
  }
  return idsOf;
}

/** The ids of the steps whose name another step has too, in either version. */
export function stepsSharingAName(oldIr: WorkflowIR, newIr: WorkflowIR): Set<string> {
  return new Set(
    [...stepIdsByName(oldIr, newIr).values()].filter((ids) => ids.size > 1).flatMap((ids) => [...ids]),
  );
}

export function computeDiff(
  oldIr: WorkflowIR,
  newIr: WorkflowIR,
  options: { detectRenames?: boolean } = {},
): IRDiff {
  const entries: IRDiffEntry[] = [];

  const oldNodes = normalizedNodes(oldIr);
  const newNodes = normalizedNodes(newIr);

  for (const nid of [...newNodes.keys()].filter((id) => !oldNodes.has(id)).sort()) {
    const node = newNodes.get(nid)!;
    entries.push(
      entry({
        operation: IRDiffOperation.ADD_NODE,
        target_id: nid,
        target_name: node.name,
        new_value: nodeDump(node),
      }),
    );
  }

  for (const nid of [...oldNodes.keys()].filter((id) => !newNodes.has(id)).sort()) {
    const node = oldNodes.get(nid)!;
    entries.push(
      entry({
        operation: IRDiffOperation.REMOVE_NODE,
        target_id: nid,
        target_name: node.name,
        old_value: nodeDump(node),
      }),
    );
  }

  const room = roomForPlaces();
  for (const nid of [...oldNodes.keys()].filter((id) => newNodes.has(id)).sort()) {
    for (const change of nodeChanges(oldNodes.get(nid)!, newNodes.get(nid)!, room)) entries.push(change);
  }

  const steps = new Map([...oldNodes, ...newNodes]);
  const oldEdges = new Map(normalizedEdges(oldIr).map((e) => [JSON.stringify(edgeKey(e)), e]));
  const newEdges = new Map(normalizedEdges(newIr).map((e) => [JSON.stringify(edgeKey(e)), e]));

  const addedKeys = [...newEdges.entries()]
    .filter(([k]) => !oldEdges.has(k))
    .sort((a, b) => compareEdgeKeys(edgeKey(a[1]), edgeKey(b[1])));
  for (const [, edge] of addedKeys) {
    entries.push({
      ...entry({ operation: IRDiffOperation.ADD_EDGE, target_id: edge.id, new_value: edgeDump(edge) }),
      target_name: nameOfEdge(edge, steps),
    });
  }

  const removedKeys = [...oldEdges.entries()]
    .filter(([k]) => !newEdges.has(k))
    .sort((a, b) => compareEdgeKeys(edgeKey(a[1]), edgeKey(b[1])));
  for (const [, edge] of removedKeys) {
    entries.push({
      ...entry({ operation: IRDiffOperation.REMOVE_EDGE, target_id: edge.id, old_value: edgeDump(edge) }),
      target_name: nameOfEdge(edge, steps),
    });
  }

  const oldSettings = normalizedSettings(oldIr);
  const newSettings = normalizedSettings(newIr);
  for (const change of diffRecords({ ...oldSettings }, { ...newSettings }, ['settings'], room)) {
    entries.push(
      entry({
        operation: IRDiffOperation.MODIFY_SETTINGS,
        target_id: 'settings',
        path: pathOf(change.keys),
        ...change,
      }),
    );
  }

  let finalEntries = entries;
  let renames: RenamePair[] = [];
  if (options.detectRenames) {
    const result = detectRenamePairs(entries);
    finalEntries = result.entries;
    renames = result.renames;
  }

  const adds = finalEntries.filter((e) => e.operation === IRDiffOperation.ADD_NODE).length;
  const removes = finalEntries.filter((e) => e.operation === IRDiffOperation.REMOVE_NODE).length;
  const modifies = finalEntries.filter(
    (e) => e.operation === IRDiffOperation.MODIFY_NODE || e.operation === IRDiffOperation.RENAME_NODE,
  ).length;
  const edgeChanges = finalEntries.filter(
    (e) => e.operation === IRDiffOperation.ADD_EDGE || e.operation === IRDiffOperation.REMOVE_EDGE,
  ).length;

  const parts: string[] = [];
  if (adds) parts.push(`${adds} node(s) added`);
  if (removes) parts.push(`${removes} node(s) removed`);
  if (modifies) parts.push(`${modifies} node modification(s)`);
  if (edgeChanges) parts.push(`${edgeChanges} connection change(s)`);
  const summary = parts.length ? parts.join('; ') : 'No changes';

  return { entries: finalEntries, summary, renames };
}

function unapplicable(e: IRDiffEntry): DomainError {
  const where = [e.target_name ?? e.target_id, e.path].filter(Boolean).join(' · ');
  return new DomainError(`A change can't be applied, so nothing was merged: ${where}`, 422, {
    code: 'change_not_applicable',
  });
}

/** Apply diff entries to a base IR; a node removal cascades to its edges, and an entry that can't be applied throws. */
export function applyDiff(base: WorkflowIR, diff: IRDiff): WorkflowIR {
  const result = cloneIr(base);
  const nodesById = new Map(result.nodes.map((n) => [n.id, n]));
  const removedEdges = new Set<string>();

  for (const e of diff.entries) {
    switch (e.operation) {
      case IRDiffOperation.ADD_NODE: {
        if (!isPlainRecord(e.new_value)) throw unapplicable(e);
        const node = irNodeFromDump(e.new_value);
        result.nodes.push(node);
        nodesById.set(node.id, node);
        break;
      }
      case IRDiffOperation.REMOVE_NODE: {
        result.nodes = result.nodes.filter((n) => n.id !== e.target_id);
        nodesById.delete(e.target_id);
        result.edges = result.edges.filter(
          (edge) => edge.source_node_id !== e.target_id && edge.target_node_id !== e.target_id,
        );
        break;
      }
      case IRDiffOperation.RENAME_NODE: {
        const node = nodesById.get(e.target_id);
        if (!node || typeof e.new_value !== 'string') throw unapplicable(e);
        node.name = e.new_value;
        break;
      }
      case IRDiffOperation.MODIFY_NODE:
      case IRDiffOperation.MODIFY_SETTINGS: {
        const holder = e.operation === IRDiffOperation.MODIFY_NODE ? nodesById.get(e.target_id) : result;
        if (!holder || !e.keys || !setAt(holder, e.keys, e.new_value)) throw unapplicable(e);
        break;
      }
      case IRDiffOperation.ADD_EDGE: {
        if (!isPlainRecord(e.new_value)) throw unapplicable(e);
        result.edges.push(irEdgeFromDump(e.new_value));
        break;
      }
      case IRDiffOperation.REMOVE_EDGE: {
        // Remove by the endpoint TUPLE, not the `id` label: a `main` and an `error` edge between
        // the same nodes share an id, so filtering by id would collapse both (constitution #12/#13).
        if (isPlainRecord(e.old_value)) {
          removedEdges.add(JSON.stringify(edgeKey(irEdgeFromDump(e.old_value))));
        } else {
          // Legacy entry with no edge dump — fall back to the id label.
          result.edges = result.edges.filter((edge) => edge.id !== e.target_id);
        }
        break;
      }
    }
  }
  // In one pass, since a diff never adds a connection it also removes.
  if (removedEdges.size > 0) {
    result.edges = result.edges.filter((edge) => !removedEdges.has(JSON.stringify(edgeKey(edge))));
  }
  return result;
}

/** What a place is counted from: the document for its settings, else the step. */
export function holderOf(ir: WorkflowIR, targetId: string, keys: Place): object | undefined {
  return keys[0] === 'settings' ? ir : ir.nodes.find((n) => n.id === targetId);
}

export function valueAt(ir: WorkflowIR, targetId: string, keys: Place): unknown {
  return keys.reduce<unknown>(
    (at, key) => (isPlainRecord(at) ? own(at, key) : undefined),
    holderOf(ir, targetId, keys),
  );
}

/** Puts `value` at a place, or removes its key when `undefined`; false when something other than a record is in the way. */
export function setAt(holder: object, keys: Place, value: unknown): boolean {
  let record = holder as Record<string, unknown>;
  // Up to here a stored value that is no record reads as an empty one, so it is written as one too.
  const wholeFields = keys[0] === 'settings' ? 2 : 1;
  for (const [depth, key] of keys.slice(0, -1).entries()) {
    const held = own(record, key) ?? {};
    const next = isPlainRecord(held) ? held : depth < wholeFields ? {} : null;
    if (!next) return false;
    put(record, key, next);
    record = next;
  }
  const last = keys[keys.length - 1]!;
  if (value === undefined) delete record[last];
  else put(record, last, value);
  return true;
}

// An assignment to a key named `__proto__` sets no key at all.
function put(record: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(record, key, { value, writable: true, enumerable: true, configurable: true });
}

function strOf(v: unknown): string {
  return typeof v === 'string' ? v : v === null || v === undefined ? '' : JSON.stringify(v);
}

export function irNodeFromDump(dump: Record<string, unknown>): IRNode {
  return {
    id: strOf(dump.id),
    name: strOf(dump.name),
    node_type: strOf(dump.node_type),
    type_version: typeof dump.type_version === 'number' ? dump.type_version : 1,
    parameters: isPlainRecord(dump.parameters) ? dump.parameters : {},
    position: positionOf(dump),
    credentials: isPlainRecord(dump.credentials) ? dump.credentials : null,
    metadata: isPlainRecord(dump.metadata) ? dump.metadata : {},
  };
}

/** Normalizes a stored edge; the lane rule itself lives on `edgePortType` (models.ts). */
export function irEdgeFromDump(dump: Record<string, unknown>): IREdge {
  return {
    id: strOf(dump.id),
    source_node_id: strOf(dump.source_node_id),
    source_port: typeof dump.source_port === 'number' ? dump.source_port : 0,
    target_node_id: strOf(dump.target_node_id),
    target_port: typeof dump.target_port === 'number' ? dump.target_port : 0,
    port_type: edgePortType(dump),
  };
}
