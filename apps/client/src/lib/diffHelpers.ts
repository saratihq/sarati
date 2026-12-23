import type { DiffEntry, DiffResponse } from "@/api/client";
import { hasValue, kindAt } from "@/lib/changedValue";
import * as irGraph from "@/lib/irGraph";

/** Per-side node diff status; `modified-old` renders on BASE, `modified-new` on HEAD. */
export type NodeDiffStatus = "unchanged" | "added" | "removed" | "modified-old" | "modified-new";

export interface NodeParamChange {
  kind: "added" | "removed" | "modified";
  path: string;
  section: "parameters" | "credentials" | "position" | "name" | "type" | "other";
  oldValue?: unknown;
  newValue?: unknown;
}

export interface NodeDiffDetail {
  /** The step's id, in HEAD where the two sides have it under different ones. */
  key: string;
  name: string;
  /** Another step has the name too, so the name alone doesn't say which one this is. */
  nameShared: boolean;
  oldName?: string;
  /** Drawer-summary status — uses the simpler 3-state form. */
  status: "added" | "removed" | "modified" | "unchanged";
  positionDelta?: { dx: number; dy: number };
  changes: NodeParamChange[];
}

function classifyChange(entry: DiffEntry): NodeParamChange | null {
  if (!entry.path) return null;

  const path = entry.path;
  let section: NodeParamChange["section"] = "other";
  if (path.startsWith("parameters")) section = "parameters";
  else if (path.startsWith("credentials")) section = "credentials";
  else if (path.startsWith("position") || path === "position") section = "position";
  else if (path === "name") section = "name";
  else if (path === "node_type" || path === "type_version") section = "type";

  const hasOld = hasValue(entry.old_value, kindAt(path));
  const hasNew = hasValue(entry.new_value, kindAt(path));

  let kind: NodeParamChange["kind"];
  if (hasOld && !hasNew) kind = "removed";
  else if (!hasOld && hasNew) kind = "added";
  else kind = "modified";

  return {
    kind,
    path,
    section,
    oldValue: entry.old_value,
    newValue: entry.new_value,
  };
}

const isStepEntry = (entry: DiffEntry) => entry.operation.endsWith("_node");

/** Drawer detail for the step with this key; null when there's nothing to show. */
export function buildNodeDiffDetail(diff: DiffResponse, key: string): NodeDiffDetail | null {
  const entries = diff.entries.filter((e) => isStepEntry(e) && e.target_id === key);
  if (entries.length === 0) return null;

  let status: NodeDiffDetail["status"] = "unchanged";
  let positionDelta: { dx: number; dy: number } | undefined;
  let oldName: string | undefined;
  const changes: NodeParamChange[] = [];

  for (const entry of entries) {
    if (entry.operation === "add_node") status = "added";
    else if (entry.operation === "remove_node") status = "removed";
    else if (entry.operation === "rename_node") {
      if (status === "unchanged") status = "modified";
      if (typeof entry.old_value === "string") oldName = entry.old_value;
      changes.push({
        kind: "modified",
        path: "name",
        section: "name",
        oldValue: entry.old_value,
        newValue: entry.new_value,
      });
    } else if (entry.operation === "modify_node") {
      if (entry.path === "position") {
        const ov = (entry.old_value ?? {}) as { x?: number; y?: number };
        const nv = (entry.new_value ?? {}) as { x?: number; y?: number };
        positionDelta = {
          dx: (nv.x ?? 0) - (ov.x ?? 0),
          dy: (nv.y ?? 0) - (ov.y ?? 0),
        };
      } else if (status === "unchanged") {
        status = "modified";
      }
      const change = classifyChange(entry);
      if (change) changes.push(change);
    }
  }

  return {
    key,
    name: entries[0].target_name || key,
    nameShared: entries.some((e) => e.name_shared),
    oldName,
    status,
    positionDelta,
    changes,
  };
}

export type EdgeDiffStatus = "unchanged" | "added" | "removed";

interface ParsedNode {
  key: string;
  name: string;
  position: { x: number; y: number };
  type: string;
  parameters: Record<string, unknown>;
}

/** A connection: its two steps, by key, and the output of the first it leaves from. */
interface ParsedEdge {
  key: string;
  source: string;
  target: string;
  port: number;
  /** `main`, `error` or `tool`. */
  portType: string;
}

/** Keyed as the server tells connections apart, so one moved to another output is one removed and one added here too. */
function parsedEdge(source: string, target: string, output?: number | null, lane?: string | null, input?: number | null): ParsedEdge {
  const port = output ?? 0;
  const portType = lane ?? "main";
  return { key: JSON.stringify([source, port, target, input ?? 0, portType]), source, target, port, portType };
}

const rawNodesOf = (json: Record<string, unknown> | undefined) => (json?.nodes as Array<Record<string, unknown>>) ?? [];

// Index-keyed fallback name, so a nameless node resolves identically in parseNodes and parseEdges.
function nodeName(n: Record<string, unknown>, i: number): string {
  return (n.name as string) || `Node ${i}`;
}

/** What tells a step from the others: its id, which two steps never share as they can a name. Only the legacy graph has steps without one. */
function nodeId(n: Record<string, unknown>, i: number): string {
  return (n.id as string) || nodeName(n, i);
}

/**
 * Parse a version's workflow_json into nodes by key. Handles both shapes: IR (`{x,y}` position,
 * `node_type`) and the legacy `[x,y]`/`type` graph.
 */
function parseNodes(json: Record<string, unknown> | undefined, keyOf: (id: string) => string): Map<string, ParsedNode> {
  const out = new Map<string, ParsedNode>();
  const isIr = irGraph.isIrDocument(json);
  rawNodesOf(json).forEach((n, i) => {
    const key = keyOf(nodeId(n, i));
    let position: { x: number; y: number };
    let type: string;
    if (isIr) {
      const pos = (n.position as { x?: number; y?: number }) || {};
      position = {
        x: typeof pos.x === "number" ? pos.x : 250 + i * 200,
        y: typeof pos.y === "number" ? pos.y : 300,
      };
      type = (n.node_type as string) || "";
    } else {
      const pos = Array.isArray(n.position) && n.position.length === 2 ? (n.position as number[]) : [250 + i * 200, 300];
      position = { x: pos[0], y: pos[1] };
      type = (n.type as string) || "";
    }
    out.set(key, { key, name: nodeName(n, i), position, type, parameters: (n.parameters as Record<string, unknown>) || {} });
  });
  return out;
}

function parseEdges(json: Record<string, unknown> | undefined, keyOf: (id: string) => string): ParsedEdge[] {
  if (irGraph.isIrDocument(json)) {
    return irGraph
      .getIrEdges(json!)
      .map((e) => parsedEdge(keyOf(e.source_node_id), keyOf(e.target_node_id), e.source_port, e.port_type, e.target_port));
  }

  // Legacy graph: a `connections` map that names its steps.
  const idOf = new Map(rawNodesOf(json).map((n, i) => [nodeName(n, i), nodeId(n, i)]));
  const keyNamed = (name: string) => keyOf(idOf.get(name) ?? name);
  const connections = (json?.connections as Record<string, { main?: Array<Array<{ node: string }>> }>) || {};
  const out: ParsedEdge[] = [];
  for (const [source, conn] of Object.entries(connections)) {
    if (!conn?.main) continue;
    conn.main.forEach((wires, port) => {
      if (!Array.isArray(wires)) return;
      for (const c of wires) {
        if (typeof c?.node === "string") out.push(parsedEdge(keyNamed(source), keyNamed(c.node), port));
      }
    });
  }
  return out;
}

function distance(a: { x: number; y: number }, b: { x: number; y: number }): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** A node as rendered on one side of the diff; ghosts are placeholders that keep the two canvases aligned. */
export interface UnifiedNode {
  /** One key for a step on both sides: its id, in HEAD where the two sides have it under different ones. */
  key: string;
  name: string;
  position: { x: number; y: number };
  type: string;
  parameters: Record<string, unknown>;
  status: NodeDiffStatus;
  /** True = render as dashed placeholder. Status is informational only when set. */
  isGhost: boolean;
}

export interface UnifiedEdge extends ParsedEdge {
  status: EdgeDiffStatus;
  /** True = render as faded dashed line; the edge doesn't exist on this side. */
  isGhost: boolean;
}

export interface UnifiedGraph {
  base: { nodes: UnifiedNode[]; edges: UnifiedEdge[] };
  head: { nodes: UnifiedNode[]; edges: UnifiedEdge[] };
}

// Suppress a ghost within this radius of a real node — roughly half a node's width, so a node replaced
// in-position doesn't render both new and ghost.
const GHOST_OVERLAP_PX = 80;

/**
 * Build a render-ready unified graph: each canvas gets its real content plus ghost placeholders for the
 * other side's exclusives. An edge renders only when both its endpoints exist on that side.
 */
export function buildUnifiedGraph(
  baseJson: Record<string, unknown> | undefined,
  headJson: Record<string, unknown> | undefined,
  diff: DiffResponse | null,
): UnifiedGraph {
  const renamedTo = new Map((diff?.renames ?? []).map((r) => [r.old_id, r.new_id]));
  const inHeadTerms = (id: string) => renamedTo.get(id) ?? id;
  const asIs = (id: string) => id;
  const baseNodes = parseNodes(baseJson, inHeadTerms);
  const headNodes = parseNodes(headJson, asIs);

  // A move alone is not a change here: it is already visible as the node's own offset.
  const isMove = (e: DiffEntry) => e.path === "position" || Boolean(e.path?.startsWith("position."));
  const modified = new Set((diff?.entries ?? []).filter((e) => isStepEntry(e) && !isMove(e)).map((e) => e.target_id));

  const real = (n: ParsedNode, others: Map<string, ParsedNode>, alone: NodeDiffStatus, changed: NodeDiffStatus): UnifiedNode => {
    const shared = modified.has(n.key) ? changed : "unchanged";
    return { ...n, status: others.has(n.key) ? shared : alone, isGhost: false };
  };
  // One side's own steps as placeholders on the other, unless something already sits in their place.
  const ghosts = (own: Map<string, ParsedNode>, others: Map<string, ParsedNode>, status: NodeDiffStatus): UnifiedNode[] =>
    [...own.values()]
      .filter((n) => !others.has(n.key))
      .filter((n) => ![...others.values()].some((o) => distance(o.position, n.position) < GHOST_OVERLAP_PX))
      .map((n) => ({ ...n, status, isGhost: true }));

  const baseSide = [
    ...[...baseNodes.values()].map((n) => real(n, headNodes, "removed", "modified-old")),
    ...ghosts(headNodes, baseNodes, "added"),
  ];
  const headSide = [
    ...[...headNodes.values()].map((n) => real(n, baseNodes, "added", "modified-new")),
    ...ghosts(baseNodes, headNodes, "removed"),
  ];

  const baseWires = new Map(parseEdges(baseJson, inHeadTerms).map((e) => [e.key, e]));
  const headWires = new Map(parseEdges(headJson, asIs).map((e) => [e.key, e]));
  // An edge the other side alone has is a ghost here; one between two ghosts still shows the missing structure.
  const wiresOn = (side: UnifiedNode[], own: Map<string, ParsedEdge>): UnifiedEdge[] => {
    const drawn = new Set(side.map((n) => n.key));
    return [...new Map([...baseWires, ...headWires])]
      .filter(([, e]) => drawn.has(e.source) && drawn.has(e.target))
      .map(([key, e]) => {
        const status = !headWires.has(key) ? "removed" : baseWires.has(key) ? "unchanged" : "added";
        return { ...e, status, isGhost: !own.has(key) };
      });
  };

  return {
    base: { nodes: baseSide, edges: wiresOn(baseSide, baseWires) },
    head: { nodes: headSide, edges: wiresOn(headSide, headWires) },
  };
}

/** Where a comparison opens: the leftmost step that changed or that a changed connection leaves, or the nearest one before it where a version lacks it. */
export function firstChange({ base, head }: UnifiedGraph): UnifiedNode | undefined {
  const rewired = new Set([...base.edges, ...head.edges].filter((e) => e.status !== "unchanged").map((e) => e.source));
  const steps = [...head.nodes].sort((a, b) => a.position.x - b.position.x || a.position.y - b.position.y);
  const at = steps.findIndex((n) => n.status !== "unchanged" || rewired.has(n.key));
  const isInBoth = steps[at]?.status !== "added" && steps[at]?.status !== "removed";
  return isInBoth ? steps[at] : (steps[at - 1] ?? steps[at]);
}

/** Top-line counters used by the diff page header chip row. */
export function summarizeDiff(diff: DiffResponse): {
  added: number;
  removed: number;
  modified: number;
  edgeAdded: number;
  edgeRemoved: number;
} {
  let added = 0;
  let removed = 0;
  let edgeAdded = 0;
  let edgeRemoved = 0;
  const modifiedKeys = new Set<string>();

  for (const e of diff.entries) {
    if (e.operation === "add_node") added++;
    else if (e.operation === "remove_node") removed++;
    else if (e.operation === "modify_node" || e.operation === "rename_node") {
      modifiedKeys.add(e.target_id);
    } else if (e.operation === "add_edge") edgeAdded++;
    else if (e.operation === "remove_edge") edgeRemoved++;
  }
  return { added, removed, modified: modifiedKeys.size, edgeAdded, edgeRemoved };
}
