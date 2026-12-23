import { describe, expect, it } from "vitest";
import type { DiffEntry, DiffResponse } from "@/api/client";
import { buildNodeDiffDetail, buildUnifiedGraph, firstChange, summarizeDiff, type UnifiedEdge, type UnifiedNode } from "@/lib/diffHelpers";

const diff = (entries: DiffEntry[], renames?: DiffResponse["renames"]): DiffResponse => ({
  from_version: 1,
  to_version: 2,
  entries,
  summary: "",
  renames,
});

const irNode = (name: string, x: number, y: number, extra: Record<string, unknown> = {}) => ({
  id: name.toLowerCase(),
  name,
  node_type: "gmail.send_message",
  position: { x, y },
  parameters: {},
  ...extra,
});

const irDoc = (nodes: unknown[], edges: Array<[string, string]> = []) => ({
  nodes,
  edges: edges.map(([s, t]) => ({ id: `e-${s}-${t}`, source_node_id: s, target_node_id: t })),
});

describe("edge identity", () => {
  // A concatenated key would make "a"→"bc" and "ab"→"c" the same edge, and the diff would
  // silently report one unchanged wire instead of one removed and one added.
  it("cannot collide across a differently-split pair of node ids", () => {
    const nodes = [irNode("A", 0, 0), irNode("BC", 200, 0), irNode("AB", 0, 200), irNode("C", 200, 200)];
    const base = irDoc(nodes, [["a", "bc"]]);
    const head = irDoc(nodes, [["ab", "c"]]);
    const graph = buildUnifiedGraph(base, head, diff([]));

    expect(graph.base.edges).toMatchObject([
      { source: "a", target: "bc", status: "removed", isGhost: false },
      { source: "ab", target: "c", status: "added", isGhost: true },
    ]);
  });

  it("is directional", () => {
    const nodes = [irNode("A", 0, 0), irNode("B", 200, 0)];
    const graph = buildUnifiedGraph(irDoc(nodes, [["a", "b"]]), irDoc(nodes, [["b", "a"]]), diff([]));
    expect(graph.head.edges.map((e) => [e.source, e.target, e.status])).toEqual([
      ["a", "b", "removed"],
      ["b", "a", "added"],
    ]);
  });

  const wire = (port: number, portType = "main") => ({
    id: "any",
    source_node_id: "check",
    source_port: port,
    target_node_id: "mail",
    target_port: 0,
    port_type: portType,
  });
  const lines = (edges: UnifiedEdge[]) =>
    edges.map((e) => `${e.portType} ${e.port} ${e.status}${e.isGhost ? " ghost" : ""}`).sort();
  const compared = (base: unknown[], head: unknown[]) => {
    const nodes = [irNode("Check", 0, 0), irNode("Mail", 300, 0)];
    return buildUnifiedGraph({ nodes, edges: base }, { nodes, edges: head }, diff([]));
  };

  it.each([
    ["from one output to another", wire(0), wire(1), "main 0", "main 1"],
    ["from the normal output to the error one", wire(0), wire(0, "error"), "main 0", "error 0"],
    ["from the error output to a tool", wire(0, "error"), wire(0, "tool"), "error 0", "tool 0"],
    ["to another input", wire(0), { ...wire(0), target_port: 1 }, "main 0", "main 0"],
  ])("draws a connection moved %s as one removed and one added", (_, before, after, was, is) => {
    const graph = compared([before], [after]);
    expect(lines(graph.base.edges)).toEqual([`${was} removed`, `${is} added ghost`].sort());
    expect(lines(graph.head.edges)).toEqual([`${was} removed ghost`, `${is} added`].sort());
  });

  it("draws both connections where two steps have a normal and an error one, and only the change to one of them", () => {
    const graph = compared([wire(0), wire(0, "error")], [wire(1), wire(0, "error")]);
    expect(lines(graph.base.edges)).toEqual(["error 0 unchanged", "main 0 removed", "main 1 added ghost"]);
    expect(lines(graph.head.edges)).toEqual(["error 0 unchanged", "main 0 removed ghost", "main 1 added"]);
  });

  it.each([
    ["names no output", {}],
    ["has null for its output, input and kind", { source_port: null, target_port: null, port_type: null }],
  ])("takes a connection that %s for one from the first normal output, as the server does", (_, ports) => {
    const bare = { id: "any", source_node_id: "check", target_node_id: "mail", ...ports };
    expect(lines(compared([bare], [wire(0)]).head.edges)).toEqual(["main 0 unchanged"]);
  });
});

describe("summarizeDiff", () => {
  it("counts nodes and edges by operation", () => {
    const summary = summarizeDiff(
      diff([
        { operation: "add_node", target_id: "1", target_name: "New" },
        { operation: "remove_node", target_id: "2", target_name: "Gone" },
        { operation: "add_edge", target_id: "e1" },
        { operation: "add_edge", target_id: "e2" },
        { operation: "remove_edge", target_id: "e3" },
      ]),
    );
    expect(summary).toEqual({ added: 1, removed: 1, modified: 0, edgeAdded: 2, edgeRemoved: 1 });
  });

  it("counts a node modified ONCE however many fields changed on it", () => {
    const summary = summarizeDiff(
      diff([
        { operation: "modify_node", target_id: "1", target_name: "Send", path: "parameters.to" },
        { operation: "modify_node", target_id: "1", target_name: "Send", path: "parameters.subject" },
        { operation: "rename_node", target_id: "1", target_name: "Send", old_value: "S", new_value: "Send" },
      ]),
    );
    expect(summary.modified).toBe(1);
  });

  it("counts two steps of one name as two", () => {
    const change = { operation: "modify_node", target_name: "Send", path: "parameters.to" };
    expect(summarizeDiff(diff([{ ...change, target_id: "1" }, { ...change, target_id: "2" }])).modified).toBe(2);
  });

  it("returns zeroes for an empty diff", () => {
    expect(summarizeDiff(diff([]))).toEqual({ added: 0, removed: 0, modified: 0, edgeAdded: 0, edgeRemoved: 0 });
  });
});

describe("buildNodeDiffDetail", () => {
  it("returns null when the node has no entries", () => {
    expect(buildNodeDiffDetail(diff([]), "1")).toBeNull();
  });

  it("classifies each change by section", () => {
    const detail = buildNodeDiffDetail(
      diff([
        { operation: "modify_node", target_id: "1", target_name: "Send", path: "parameters.to", new_value: "b" },
        { operation: "modify_node", target_id: "1", target_name: "Send", path: "credentials.slack", old_value: "x" },
        { operation: "modify_node", target_id: "1", target_name: "Send", path: "node_type", old_value: "a", new_value: "b" },
      ]),
      "1",
    );
    expect(detail?.changes.map((c) => [c.section, c.kind])).toEqual([
      ["parameters", "added"],
      ["credentials", "removed"],
      ["type", "modified"],
    ]);
  });

  it("counts null as a value inside a JSON field only", () => {
    const at = (path: string, sides: Partial<DiffEntry>) => ({ operation: "modify_node", target_id: "1", target_name: "Send", path, ...sides });
    const detail = buildNodeDiffDetail(
      diff([
        at("parameters.data.owner", { old_value: "x", new_value: null }),
        at("parameters.data.team", { new_value: null }),
        at("parameters.data.note", { old_value: null }),
        at("parameters.subject", { old_value: "x", new_value: null }),
      ]),
      "1",
    );
    expect(detail?.changes.map((c) => c.kind)).toEqual(["modified", "added", "removed", "removed"]);
  });

  it("reports a move as a delta rather than raw coordinates", () => {
    const detail = buildNodeDiffDetail(
      diff([
        {
          operation: "modify_node",
          target_id: "1",
          target_name: "Send",
          path: "position",
          old_value: { x: 10, y: 20 },
          new_value: { x: 40, y: 15 },
        },
      ]),
      "1",
    );
    expect(detail?.positionDelta).toEqual({ dx: 30, dy: -5 });
    // A pure move is not a content change, so the summary status stays unchanged.
    expect(detail?.status).toBe("unchanged");
  });

  it("gives a renamed step its old name beside the new one", () => {
    const detail = buildNodeDiffDetail(
      diff([{ operation: "rename_node", target_id: "1", target_name: "Send email", old_value: "Send", new_value: "Send email" }]),
      "1",
    );
    expect(detail).toMatchObject({ key: "1", name: "Send email", oldName: "Send", status: "modified" });
  });

  it("holds one step's changes only, though another has its name, and knows the name is shared", () => {
    const change = { operation: "modify_node", target_name: "Send", name_shared: true };
    const both = diff([
      { ...change, target_id: "1", path: "parameters.to", old_value: "a", new_value: "b" },
      { ...change, target_id: "2", path: "parameters.subject", old_value: "c", new_value: "d" },
      { operation: "modify_node", target_id: "3", target_name: "Log", path: "parameters.text", new_value: "e" },
    ]);
    const detail = (key: string) => buildNodeDiffDetail(both, key)!;
    expect(detail("1").changes.map((c) => c.path)).toEqual(["parameters.to"]);
    expect(detail("2").changes.map((c) => c.path)).toEqual(["parameters.subject"]);
    expect([detail("1"), detail("2"), detail("3")].map((d) => [d.name, d.nameShared])).toEqual([
      ["Send", true],
      ["Send", true],
      ["Log", false],
    ]);
  });

  it("keeps add/remove status ahead of a co-reported modification", () => {
    const added = buildNodeDiffDetail(
      diff([
        { operation: "add_node", target_id: "1", target_name: "New" },
        { operation: "modify_node", target_id: "1", target_name: "New", path: "parameters.to", new_value: "x" },
      ]),
      "1",
    );
    expect(added?.status).toBe("added");
  });

  it("ignores a connection with the same id", () => {
    const detail = buildNodeDiffDetail(
      diff([
        { operation: "add_edge", target_id: "1" },
        { operation: "modify_node", target_id: "1", target_name: "Send", path: "parameters.to", new_value: "x" },
      ]),
      "1",
    );
    expect(detail?.changes).toHaveLength(1);
  });
});

describe("buildUnifiedGraph", () => {
  it("marks each side's exclusives and ghosts them onto the other canvas", () => {
    const base = irDoc([irNode("A", 0, 0), irNode("B", 200, 0)], [["a", "b"]]);
    const head = irDoc([irNode("A", 0, 0), irNode("B", 200, 0), irNode("C", 600, 0)], [["a", "b"], ["b", "c"]]);
    const graph = buildUnifiedGraph(base, head, diff([{ operation: "add_node", target_id: "c", target_name: "C" }]));

    expect(graph.head.nodes.find((n) => n.name === "C")).toMatchObject({ status: "added", isGhost: false });
    expect(graph.base.nodes.find((n) => n.name === "C")).toMatchObject({ status: "added", isGhost: true });
    expect(graph.base.edges.find((e) => e.target === "c")).toMatchObject({ status: "added", isGhost: true });
    expect(graph.head.edges.find((e) => e.target === "c")).toMatchObject({ status: "added", isGhost: false });
  });

  describe("where a comparison opens", () => {
    const row = (...names: string[]) => names.map((name) => irNode(name, "ABCDE".indexOf(name) * 300, 0));
    const chain = (...names: string[]) => names.slice(1).map((name, i): [string, string] => [names[i]!.toLowerCase(), name.toLowerCase()]);
    const opensOn = (base: Record<string, unknown>, head: Record<string, unknown>, entries: DiffEntry[] = []) =>
      firstChange(buildUnifiedGraph(base, head, diff(entries)))?.name;
    const all = irDoc(row("A", "B", "C", "D"), chain("A", "B", "C", "D"));
    const changed = (id: string) => ({ operation: "modify_node", target_id: id, target_name: id, path: "parameters.to" }) as DiffEntry;

    it("is the changed step furthest left, wherever it stands in the list", () => {
      expect(opensOn(all, irDoc(row("D", "C", "B", "A"), chain("A", "B", "C", "D")), [changed("d"), changed("c")])).toBe("C");
    });

    it("is the step a moved connection leaves", () => {
      expect(opensOn(all, irDoc(row("A", "B", "C", "D"), [["a", "b"], ["b", "d"], ["c", "d"]]))).toBe("B");
    });

    it("is the nearest step before one that only one of the versions has, connected or not", () => {
      const without = irDoc(row("A", "B", "D"), chain("A", "B", "D"));
      expect(opensOn(without, all)).toBe("B");
      expect(opensOn(all, without)).toBe("B");
      const [short, loose] = [irDoc(row("A", "B"), chain("A", "B")), irDoc(row("A", "B", "D"), chain("A", "B"))];
      expect(opensOn(short, loose)).toBe("B");
      expect(opensOn(loose, short)).toBe("B");
    });

    it("is that step itself with none before it", () => {
      expect(opensOn(irDoc(row("B", "C")), irDoc(row("A", "B", "C")))).toBe("A");
    });

    it("is nowhere in particular when nothing changed", () => {
      expect(opensOn(all, all)).toBeUndefined();
    });
  });

  it("suppresses a ghost that would land on top of a real node", () => {
    const base = irDoc([irNode("Old", 300, 300)]);
    const head = irDoc([irNode("New", 320, 300)]);
    const graph = buildUnifiedGraph(base, head, diff([]));
    expect(graph.head.nodes.filter((n) => n.isGhost)).toEqual([]);
    expect(graph.base.nodes.filter((n) => n.isGhost)).toEqual([]);
  });

  const send = (id: string, name: string, x: number) => ({ ...irNode(name, x, 0), id });
  const drawn = (side: { nodes: UnifiedNode[]; edges: UnifiedEdge[] }) => [
    ...side.nodes.map((n) => `${n.key} "${n.name}" ${n.status}${n.isGhost ? " ghost" : ""}`),
    ...side.edges.map((e) => `${e.source} → ${e.target} ${e.status}${e.isGhost ? " ghost" : ""}`),
  ];

  it("draws every step where two have one name, each with its own change and its own connections", () => {
    const steps = [irNode("Start", 0, 0), send("mail_1", "Send email", 300), send("mail_2", "Send email", 600)];
    const graph = buildUnifiedGraph(
      irDoc(steps, [["start", "mail_1"], ["mail_1", "mail_2"]]),
      irDoc(steps, [["start", "mail_1"], ["start", "mail_2"]]),
      diff([{ operation: "modify_node", target_id: "mail_2", target_name: "Send email", path: "parameters.to", new_value: "b" }]),
    );
    expect(drawn(graph.base)).toEqual([
      'start "Start" unchanged',
      'mail_1 "Send email" unchanged',
      'mail_2 "Send email" modified-old',
      "start → mail_1 unchanged",
      "mail_1 → mail_2 removed",
      "start → mail_2 added ghost",
    ]);
    expect(drawn(graph.head)).toEqual([
      'start "Start" unchanged',
      'mail_1 "Send email" unchanged',
      'mail_2 "Send email" modified-new',
      "start → mail_1 unchanged",
      "mail_1 → mail_2 removed ghost",
      "start → mail_2 added",
    ]);
  });

  it.each([
    ["in its place", 300, [], []],
    ["elsewhere", 900, ['mail_2 "Send email" added ghost', "start → mail_2 added ghost"], ['mail_1 "Send email" removed ghost', "start → mail_1 removed ghost"]],
  ])("draws a step replaced by one of its name %s as one removed and one added", (_, x, onBase, onHead) => {
    const graph = buildUnifiedGraph(
      irDoc([irNode("Start", 0, 0), send("mail_1", "Send email", 300)], [["start", "mail_1"]]),
      irDoc([irNode("Start", 0, 0), send("mail_2", "Send email", x)], [["start", "mail_2"]]),
      diff([
        { operation: "add_node", target_id: "mail_2", target_name: "Send email" },
        { operation: "remove_node", target_id: "mail_1", target_name: "Send email" },
      ]),
    );
    expect(drawn(graph.base).sort()).toEqual(['mail_1 "Send email" removed', 'start "Start" unchanged', "start → mail_1 removed", ...onBase].sort());
    expect(drawn(graph.head).sort()).toEqual(['mail_2 "Send email" added', 'start "Start" unchanged', "start → mail_2 added", ...onHead].sort());
  });

  it.each([
    ["under its own id", "mail_1", undefined],
    ["and in the new version under another id", "mail_2", [{ old_id: "mail_1", old_name: "Send", new_id: "mail_2", new_name: "Send email" }]],
  ])("draws a step renamed %s as one step, its connections kept", (_, headId, renames) => {
    const graph = buildUnifiedGraph(
      irDoc([irNode("Start", 0, 0), send("mail_1", "Send", 300)], [["start", "mail_1"]]),
      irDoc([irNode("Start", 0, 0), send(headId, "Send email", 900)], [["start", headId]]),
      diff([{ operation: "rename_node", target_id: headId, target_name: "Send email", old_value: "Send", new_value: "Send email" }], renames),
    );
    const start = 'start "Start" unchanged';
    expect(drawn(graph.base)).toEqual([start, `${headId} "Send" modified-old`, `start → ${headId} unchanged`]);
    expect(drawn(graph.head)).toEqual([start, `${headId} "Send email" modified-new`, `start → ${headId} unchanged`]);
  });

  it("leaves a position-only change unchanged — the offset already shows it", () => {
    const base = irDoc([irNode("A", 0, 0)]);
    const head = irDoc([irNode("A", 400, 0)]);
    const graph = buildUnifiedGraph(
      base,
      head,
      diff([
        {
          operation: "modify_node",
          target_id: "a",
          target_name: "A",
          path: "position",
          old_value: { x: 0, y: 0 },
          new_value: { x: 400, y: 0 },
        },
      ]),
    );
    expect(graph.base.nodes[0].status).toBe("unchanged");
    expect(graph.head.nodes[0].status).toBe("unchanged");
  });

  it("reads the legacy {nodes, connections} graph as well as IR", () => {
    const legacy = {
      nodes: [
        { name: "A", type: "gmail.send_message", position: [0, 0], parameters: {} },
        { name: "B", type: "gmail.send_message", position: [200, 0], parameters: {} },
      ],
      connections: { A: { main: [[{ node: "B" }]] } },
    };
    const graph = buildUnifiedGraph(legacy, legacy, diff([]));
    expect(graph.base.nodes.map((n) => [n.name, n.position])).toEqual([
      ["A", { x: 0, y: 0 }],
      ["B", { x: 200, y: 0 }],
    ]);
    expect(graph.base.edges).toMatchObject([{ source: "A", target: "B", port: 0, status: "unchanged", isGhost: false }]);
  });

  it("tells the outputs of a legacy step apart", () => {
    const legacy = (main: Array<Array<{ node: string }>>) => ({
      nodes: [{ name: "A", type: "if", position: [0, 0] }, { name: "B", type: "gmail", position: [200, 0] }],
      connections: { A: { main } },
    });
    const graph = buildUnifiedGraph(legacy([[{ node: "B" }]]), legacy([[], [{ node: "B" }]]), diff([]));
    expect(graph.head.edges).toMatchObject([
      { port: 0, status: "removed", isGhost: true },
      { port: 1, status: "added", isGhost: false },
    ]);
  });

  it("survives an absent side and a null diff", () => {
    const graph = buildUnifiedGraph(undefined, undefined, null);
    expect(graph).toEqual({ base: { nodes: [], edges: [] }, head: { nodes: [], edges: [] } });
  });

  it("draws a step without a name, and its connection", () => {
    const doc = {
      nodes: [{ id: "n0", node_type: "gmail.send_message", position: { x: 0, y: 0 } }, irNode("B", 200, 0)],
      edges: [{ id: "e", source_node_id: "n0", target_node_id: "b" }],
    };
    const graph = buildUnifiedGraph(doc, doc, diff([]));
    expect(graph.base.nodes.map((n) => [n.key, n.name])).toEqual([["n0", "Node 0"], ["b", "B"]]);
    expect(graph.base.edges).toMatchObject([{ source: "n0", target: "b", status: "unchanged", isGhost: false }]);
  });
});
