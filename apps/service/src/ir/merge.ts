import { DomainError } from '../common/domain-error';
import { nameSaid } from '../common/said';
import {
  applyDiff,
  computeDiff,
  edgeKey,
  holderOf,
  irNodeFromDump,
  nodeChanges,
  nodeDump,
  pathOf,
  sameAt,
  setAt,
  valueAt,
  type IRDiff,
  type IRDiffEntry,
  type Place,
} from './diff';
import { cloneIr, nodeById, type IREdge, type IRNode, type WorkflowIR } from './models';

/**
 * Three-way merge with field-level-within-node conflicts keyed on `(target_id, keys)`, plus an
 * `edit_delete` kind (edited one side, removed the other) so a delete never silently wins.
 * Whatever one side changed is in the merged document or in the conflicts, never in neither.
 * Without resolutions, conflicts block the merge; with them, every conflict must be resolved.
 * Rename detection stays OFF here (presentational only); picking the common ancestor is the caller's job.
 */

export type ConflictKind = 'field' | 'edit_delete';

export interface ConflictEntry {
  node_id: string;
  node_name: string;
  /** Whether another step of either side has this name too; set where a person is asked. */
  name_shared?: boolean;
  /** `field` = same node+field changed both sides; `edit_delete` = edited one side, removed the other. */
  kind: ConflictKind;
  /** null for `edit_delete` (the whole node is in play, not one field). */
  field_path: string | null;
  /** The place `field_path` names, key by key. */
  keys: Place | null;
  /** Only present for `edit_delete`: which side removed the node. */
  deleted_on?: 'source' | 'target';
  /** Only for `edit_delete`, where a person is asked: what accepting the deletion can leave with nothing before it. */
  leads_to?: LedStep[];
  /** `undefined` where that side has no such key. */
  source_value?: unknown;
  target_value?: unknown;
  ancestor_value?: unknown;
}

/** A step that only deletions asked about lead to; without any of them it runs on every start. */
export interface LedStep {
  node_id: string;
  node_name: string;
  name_shared?: boolean;
  /** The others that lead to it: it keeps something before it while one of them stays. */
  also_from: string[];
  /** Picks that keep something before it, each on its own: the version of `node_id`, a step both branches added, that this side gave it, or one written by hand. */
  unless_picked: SidePick[];
}

/** One side's version of a step both branches added; the connections that side gave the step come with it. */
export interface SidePick {
  node_id: string;
  side: 'source' | 'target';
}

export type ResolutionChoice = 'source' | 'target' | 'custom' | 'keep' | 'delete';

export interface MergeResolution {
  node_id: string;
  /** Match key: the conflict's field_path (null for edit_delete). */
  field_path: string | null;
  choice: ResolutionChoice;
  /** Required for the `custom` choice — the operator-authored field value. */
  value?: unknown;
}

export interface MergeResult {
  success: boolean;
  merged: WorkflowIR | null;
  conflicts: ConflictEntry[];
  source_diff: IRDiff | null;
  target_diff: IRDiff | null;
}

const REMOVE_NODE = 'remove_node';
const MODIFY_NODE = 'modify_node';
const RENAME_NODE = 'rename_node';
const ADD_EDGE = 'add_edge';
const REMOVE_EDGE = 'remove_edge';

const NODE_OPS = new Set<string>([REMOVE_NODE, MODIFY_NODE, RENAME_NODE, 'add_node']);
const FIELD_CHOICES = new Set<ResolutionChoice>(['source', 'target', 'custom']);
const EDIT_DELETE_CHOICES = new Set<ResolutionChoice>(['keep', 'delete']);

const isEdgeOp = (op: string): boolean => op === ADD_EDGE || op === REMOVE_EDGE;
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Merge-layer identity key. Edges key on their endpoint TUPLE incl. port_type, never the `id` label
 * (which a main and an error edge share, so id-keying would drop one) — constitution #12/#13.
 */
const keyOf = (e: IRDiffEntry): string => {
  if (isEdgeOp(e.operation)) {
    const d = e.new_value ?? e.old_value;
    if (isRecord(d)) {
      return JSON.stringify([
        'edge',
        d.source_node_id,
        d.source_port,
        d.target_node_id,
        d.target_port,
        d.port_type,
      ]);
    }
  }
  return placeKey(e.target_id, e.keys);
};
const placeKey = (targetId: string, keys: Place | null): string => JSON.stringify([targetId, keys]);
const resolutionKey = (nodeId: string, fieldPath: string | null): string =>
  JSON.stringify([nodeId, fieldPath]);

export function threeWayMerge(
  ancestor: WorkflowIR,
  source: WorkflowIR,
  target: WorkflowIR,
  resolutions?: MergeResolution[],
): MergeResult {
  // Rename detection must stay OFF on merge paths (presentational only).
  const ownSourceDiff = computeDiff(ancestor, source);
  const ownTargetDiff = computeDiff(ancestor, target);
  const sourceDiff = widened(ownSourceDiff, source, ownTargetDiff);
  const targetDiff = widened(ownTargetDiff, target, ownSourceDiff);

  const sourceChanges = new Map<string, IRDiffEntry>();
  for (const e of sourceDiff.entries) sourceChanges.set(keyOf(e), e);
  const targetChanges = new Map<string, IRDiffEntry>();
  for (const e of targetDiff.entries) targetChanges.set(keyOf(e), e);

  // ── field-level conflicts (same (node_id, path) changed differently) ──
  const conflicts: ConflictEntry[] = [];
  const conflictedFieldKeys = new Set<string>();
  // add/add nodes are WHOLE-NODE conflicts, excluded from the auto-apply so neither side's
  // node is silently kept — the resolver rebuilds it from the chosen side.
  const wholeNodeConflictIds = new Set<string>();
  for (const [key, sEntry] of sourceChanges) {
    const tEntry = targetChanges.get(key);
    if (!tEntry) continue;
    // A matching key IS the same edge, so the same edge added/removed on both sides is
    // never a conflict — it combines in the clean/base build.
    if (isEdgeOp(sEntry.operation) && isEdgeOp(tEntry.operation)) continue;
    if (changeAgrees(sEntry, tEntry)) continue;

    // add/add: the WHOLE node differs, so there is no single field to pick —
    // `field_path` is null and the resolver picks a whole side.
    if (sEntry.operation === 'add_node' && tEntry.operation === 'add_node') {
      wholeNodeConflictIds.add(sEntry.target_id);
      conflicts.push({
        node_id: sEntry.target_id,
        node_name: sEntry.target_name ?? tEntry.target_name ?? '',
        kind: 'field',
        field_path: null,
        keys: null,
        source_value: sEntry.new_value,
        target_value: tEntry.new_value,
        ancestor_value: null, // not in the ancestor
      });
      continue;
    }

    conflictedFieldKeys.add(key);
    conflicts.push({
      node_id: sEntry.target_id,
      node_name: sEntry.target_name ?? tEntry.target_name ?? '',
      kind: 'field',
      field_path: sEntry.path,
      keys: sEntry.keys,
      source_value: sEntry.new_value,
      target_value: tEntry.new_value,
      ancestor_value: sEntry.old_value,
    });
  }

  // ── edit_delete conflicts (modified one side, removed the other) ──
  // Removed on BOTH sides is NOT a conflict — it stays clean.
  const removedOnSource = nodeIdsWithOp(sourceDiff, REMOVE_NODE);
  const removedOnTarget = nodeIdsWithOp(targetDiff, REMOVE_NODE);
  const modifiedOnSource = nodeIdsModified(sourceDiff);
  const modifiedOnTarget = nodeIdsModified(targetDiff);
  const editDeleteNodeIds = new Set<string>();

  for (const nodeId of removedOnSource) {
    if (removedOnTarget.has(nodeId)) continue; // both delete → clean
    if (!modifiedOnTarget.has(nodeId)) continue;
    editDeleteNodeIds.add(nodeId);
    conflicts.push(editDeleteConflict(nodeId, 'source', ancestor, source, target));
  }
  for (const nodeId of removedOnTarget) {
    if (removedOnSource.has(nodeId)) continue;
    if (!modifiedOnSource.has(nodeId)) continue;
    editDeleteNodeIds.add(nodeId);
    conflicts.push(editDeleteConflict(nodeId, 'target', ancestor, source, target));
  }

  // ── no conflicts: the clean-merge build (target diff, then non-overlapping source) ──
  if (conflicts.length === 0) {
    const nonOverlappingSource: IRDiff = {
      entries: sourceDiff.entries.filter((e) => !targetChanges.has(keyOf(e))),
      summary: sourceDiff.summary,
      renames: [],
    };
    let merged = applyDiff(ancestor, targetDiff);
    merged = applyDiff(merged, nonOverlappingSource);
    return { success: true, merged, conflicts: [], source_diff: sourceDiff, target_diff: targetDiff };
  }

  // ── conflicts, no resolutions: block ──
  if (!resolutions || resolutions.length === 0) {
    return { success: false, merged: null, conflicts, source_diff: sourceDiff, target_diff: targetDiff };
  }

  // ── resolutions supplied: match each conflict, validate, then build ──
  const byKey = new Map<string, MergeResolution>();
  for (const r of resolutions) byKey.set(resolutionKey(r.node_id, r.field_path ?? null), r);

  const unresolved: ConflictEntry[] = [];
  const applied: AppliedResolution[] = [];
  for (const c of conflicts) {
    const r = byKey.get(resolutionKey(c.node_id, c.field_path));
    if (!r) {
      unresolved.push(c);
      continue;
    }
    assertLegalChoice(c, r);
    assertCustomValue(c, r);
    applied.push({ conflict: c, resolution: r });
  }
  if (unresolved.length > 0) {
    return {
      success: false,
      merged: null,
      conflicts: unresolved,
      source_diff: sourceDiff,
      target_diff: targetDiff,
    };
  }

  // Base = ancestor + targetDiff + non-overlapping sourceDiff, EXCLUDING every conflicted field
  // key and every entry touching a conflicted node, so no side lands silently.
  const excluded = (e: IRDiffEntry): boolean => {
    if (entryTouchesNode(e, editDeleteNodeIds)) return true;
    if (entryTouchesNode(e, wholeNodeConflictIds)) return true;
    if (e.keys !== null && conflictedFieldKeys.has(keyOf(e))) return true;
    return false;
  };
  const targetBaseDiff: IRDiff = {
    entries: targetDiff.entries.filter((e) => !excluded(e)),
    summary: targetDiff.summary,
    renames: [],
  };
  const sourceBaseDiff: IRDiff = {
    entries: sourceDiff.entries.filter((e) => !targetChanges.has(keyOf(e)) && !excluded(e)),
    summary: sourceDiff.summary,
    renames: [],
  };
  let base = applyDiff(ancestor, targetBaseDiff);
  base = applyDiff(base, sourceBaseDiff);

  applyResolutions(base, applied, source, target);

  return { success: true, merged: base, conflicts: [], source_diff: sourceDiff, target_diff: targetDiff };
}

/**
 * `diff` with every change inside a place the other side changed as a whole told as one change of that whole,
 * so that two changes of one place always meet under one key.
 */
function widened(diff: IRDiff, side: WorkflowIR, other: IRDiff): IRDiff {
  const wholes = wholesOf(other);
  const told = new Set<IRDiffEntry>();
  const entries = diff.entries.flatMap((e) => {
    const whole = enclosing(e, wholes);
    if (!whole?.keys) return [e];
    if (told.has(whole)) return [];
    told.add(whole);
    const keys = whole.keys;
    return [
      {
        ...e,
        path: pathOf(keys),
        keys,
        old_value: whole.old_value,
        new_value: valueAt(side, e.target_id, keys),
      },
    ];
  });
  return { ...diff, entries };
}

/** Changes of a place that held keys, as a tree of the steps and keys that lead to them. */
interface Wholes {
  change?: IRDiffEntry;
  inside: Map<string, Wholes>;
}

function wholesOf(diff: IRDiff): Wholes {
  const root: Wholes = { inside: new Map() };
  for (const e of diff.entries) {
    if (e.keys === null || !isRecord(e.old_value)) continue;
    let at = root;
    for (const key of [e.target_id, ...e.keys]) {
      const next = at.inside.get(key) ?? { inside: new Map() };
      at.inside.set(key, next);
      at = next;
    }
    at.change = e;
  }
  return root;
}

function enclosing(e: IRDiffEntry, wholes: Wholes): IRDiffEntry | undefined {
  let at = wholes.inside.get(e.target_id);
  for (const key of e.keys?.slice(0, -1) ?? []) {
    at = at?.inside.get(key);
    if (!at || at.change) return at?.change;
  }
  return undefined;
}

/** Whether both sides did the same: removed the step, added the same one, or left the same at one place. */
function changeAgrees(a: IRDiffEntry, b: IRDiffEntry): boolean {
  if (a.operation !== b.operation) return false;
  if (a.operation === REMOVE_NODE) return true;
  if (a.keys !== null) return sameAt(a.keys, a.new_value, b.new_value);
  if (!isRecord(a.new_value) || !isRecord(b.new_value)) return false;
  return nodeChanges(irNodeFromDump(a.new_value), irNodeFromDump(b.new_value)).length === 0;
}

function nodeIdsWithOp(diff: IRDiff, op: string): Set<string> {
  return new Set(diff.entries.filter((e) => e.operation === op).map((e) => e.target_id));
}

/** Connecting something to a node counts: were it gone, the connection would go too, and what it led to would run on every start. */
function nodeIdsModified(diff: IRDiff): Set<string> {
  return new Set(
    diff.entries.flatMap((e) => {
      if (e.operation === MODIFY_NODE || e.operation === RENAME_NODE) return [e.target_id];
      if (e.operation !== ADD_EDGE || !isRecord(e.new_value)) return [];
      return [String(e.new_value.source_node_id), String(e.new_value.target_node_id)];
    }),
  );
}

function editDeleteConflict(
  nodeId: string,
  deletedOn: 'source' | 'target',
  ancestor: WorkflowIR,
  source: WorkflowIR,
  target: WorkflowIR,
): ConflictEntry {
  const ancestorNode = nodeById(ancestor, nodeId);
  const editingNode = deletedOn === 'source' ? nodeById(target, nodeId) : nodeById(source, nodeId);
  const editedDump = editingNode ? nodeDump(editingNode) : null;
  return {
    node_id: nodeId,
    node_name: nameSaid(editingNode?.name ?? ancestorNode?.name ?? ''),
    kind: 'edit_delete',
    field_path: null,
    keys: null,
    deleted_on: deletedOn,
    // The deleting side is null; the editing side carries the node dump.
    source_value: deletedOn === 'source' ? null : editedDump,
    target_value: deletedOn === 'target' ? null : editedDump,
    ancestor_value: ancestorNode ? nodeDump(ancestorNode) : null,
  };
}

/** A diff entry "touches" a node when it is a node op on it, or an edge with it as an endpoint. */
function entryTouchesNode(e: IRDiffEntry, nodeIds: Set<string>): boolean {
  if (NODE_OPS.has(e.operation)) return nodeIds.has(e.target_id);
  if (e.operation === ADD_EDGE || e.operation === REMOVE_EDGE) {
    const dump = (e.new_value ?? e.old_value) as Record<string, unknown> | null;
    if (dump && typeof dump === 'object') {
      const s = dump.source_node_id;
      const t = dump.target_node_id;
      return (typeof s === 'string' && nodeIds.has(s)) || (typeof t === 'string' && nodeIds.has(t));
    }
  }
  return false;
}

/** A refusal of the choice made for one conflict; `details.conflict` says which. */
function choiceRefused(
  { node_id, field_path }: ConflictEntry,
  message: string,
  status = 400,
  code?: string,
): DomainError {
  return new DomainError(message, status, { ...(code ? { code } : {}), conflict: { node_id, field_path } });
}

function assertLegalChoice(conflict: ConflictEntry, resolution: MergeResolution): void {
  const legal = conflict.kind === 'field' ? FIELD_CHOICES : EDIT_DELETE_CHOICES;
  if (!legal.has(resolution.choice)) {
    const allowed = [...legal].join(' | ');
    throw choiceRefused(
      conflict,
      `Illegal resolution choice '${resolution.choice}' for ${conflict.kind} conflict on node ` +
        `'${conflict.node_id}'${conflict.field_path ? ` (${conflict.field_path})` : ''} — expected one of: ${allowed}`,
    );
  }
}

/** A step's name and type are never empty, whoever writes them. */
const NAMING = new Set(['name', 'node_type']);
const isText = (value: unknown): boolean => typeof value === 'string' && value.trim() !== '';

function assertCustomValue(conflict: ConflictEntry, { choice, value }: MergeResolution): void {
  if (choice !== 'custom' || conflict.keys === null) return;
  const at = `'${conflict.node_name || conflict.node_id}' (${conflict.field_path})`;
  if (value === undefined) {
    throw choiceRefused(
      conflict,
      `The custom choice for ${at} has no value, so nothing was merged. Send one in 'value'; null counts.`,
    );
  }
  if (NAMING.has(conflict.keys[0]!) && !isText(value)) {
    throw choiceRefused(
      conflict,
      `The custom choice for ${at} has to be a text that isn't empty, so nothing was merged.`,
    );
  }
}

function applyFieldResolution(base: WorkflowIR, conflict: ConflictEntry, resolution: MergeResolution): void {
  const value =
    resolution.choice === 'source'
      ? conflict.source_value
      : resolution.choice === 'target'
        ? conflict.target_value
        : resolution.value;
  const holder = holderOf(base, conflict.node_id, conflict.keys ?? []);
  if (!holder || !conflict.keys || !setAt(holder, conflict.keys, value)) {
    throw choiceRefused(
      conflict,
      `The choice for '${conflict.node_name || conflict.node_id}' (${conflict.field_path}) can't be applied, so nothing was merged`,
      422,
      'change_not_applicable',
    );
  }
}

type AppliedResolution = { conflict: ConflictEntry; resolution: MergeResolution };

function applyResolutions(
  base: WorkflowIR,
  applied: AppliedResolution[],
  source: WorkflowIR,
  target: WorkflowIR,
): void {
  const nodeLevel = applied.filter(({ conflict }) => conflict.field_path == null);
  // The base holds the ancestor's version of an edit_delete node and neither version of an add/add one.
  const resolved = new Set(nodeLevel.map(({ conflict }) => conflict.node_id));
  base.nodes = base.nodes.filter((n) => !resolved.has(n.id));
  base.edges = base.edges.filter((e) => !resolved.has(e.source_node_id) && !resolved.has(e.target_node_id));
  // Every resolved node is in place before any wiring is restored, so the result never depends on conflict order.
  for (const { conflict, resolution } of nodeLevel) {
    const node = resolvedNode(conflict, resolution, source, target);
    if (node) base.nodes.push(node);
  }
  const present = new Set(base.nodes.map((n) => n.id));
  const wired = new Set(base.edges.map((e) => JSON.stringify(edgeKey(e))));
  const wiring = new Map([source, target].map((side) => [side, edgesAtNode(side)]));
  for (const { conflict, resolution } of nodeLevel) {
    const own = wiringOf(conflict, resolution, source, target).flatMap(
      (side) => wiring.get(side)?.get(conflict.node_id) ?? [],
    );
    addEdges(base, own, present, wired);
  }
  for (const { conflict, resolution } of applied) {
    if (conflict.field_path != null) applyFieldResolution(base, conflict, resolution);
  }
}

function resolvedNode(
  conflict: ConflictEntry,
  resolution: MergeResolution,
  source: WorkflowIR,
  target: WorkflowIR,
): IRNode | null {
  if (resolution.choice === 'delete') return null;
  if (resolution.choice === 'custom') {
    if (!isWholeNode(resolution.value)) {
      throw choiceRefused(
        conflict,
        `A custom resolution of node '${conflict.node_id}' must be the whole node, with its name and node_type`,
      );
    }
    return { ...irNodeFromDump(resolution.value), id: conflict.node_id };
  }
  const node = nodeById(chosenSide(conflict, resolution, source, target), conflict.node_id);
  return node ? cloneIr<IRNode>(node) : null;
}

// An authored node keeps the wiring either side gave it, as a clean merge keeps edges added on either side.
function wiringOf(
  conflict: ConflictEntry,
  resolution: MergeResolution,
  source: WorkflowIR,
  target: WorkflowIR,
): WorkflowIR[] {
  if (resolution.choice === 'delete') return [];
  if (resolution.choice === 'custom') return [source, target];
  return [chosenSide(conflict, resolution, source, target)];
}

function chosenSide(
  conflict: ConflictEntry,
  resolution: MergeResolution,
  source: WorkflowIR,
  target: WorkflowIR,
): WorkflowIR {
  if (conflict.kind === 'edit_delete') return conflict.deleted_on === 'source' ? target : source;
  return resolution.choice === 'source' ? source : target;
}

function isWholeNode(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && [...NAMING].every((key) => isText(value[key]));
}

function edgesAtNode(side: WorkflowIR): Map<string, IREdge[]> {
  const found = new Map<string, IREdge[]>();
  for (const e of side.edges) {
    for (const id of new Set([e.source_node_id, e.target_node_id])) {
      const known = found.get(id);
      if (known) known.push(e);
      else found.set(id, [e]);
    }
  }
  return found;
}

function addEdges(base: WorkflowIR, edges: IREdge[], present: ReadonlySet<string>, wired: Set<string>): void {
  for (const e of edges) {
    const key = JSON.stringify(edgeKey(e));
    if (wired.has(key) || !present.has(e.source_node_id) || !present.has(e.target_node_id)) continue;
    wired.add(key);
    base.edges.push(cloneIr<IREdge>(e));
  }
}
