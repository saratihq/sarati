"use client";

import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type ReactNode, type Ref, type RefObject } from "react";
import { Undo2, Redo2 } from "lucide-react";
import type { NodeTypeEntry } from "@/api/client";
import { useWorkflow } from "@/store/useWorkflow";
import { useCanvasHistory } from "@/lib/useCanvasHistory";
import { useCanvasClipboard } from "@/lib/useCanvasClipboard";
import { focusContainer } from "@/lib/focusReturn";
import { useKeepFocus } from "@/lib/useKeepFocus";
import { Button } from "@/components/ui/button";
import ConnectCaptureBanner from "./ConnectCaptureBanner";
import FlowCanvas from "./FlowCanvas";
import IrNodeInspector from "./IrNodeInspector";
import NodeCatalogPanel from "./NodeCatalogPanel";
import EditorRunButton from "./EditorRunButton";
import { NODE_WIDTH } from "./WorkflowNode";

/** Undo/redo pair for the editor chrome — recognition over recall beside Run. */
function HistoryButtons({
  undo,
  redo,
  canUndo,
  canRedo,
}: {
  undo: () => void;
  redo: () => void;
  canUndo: boolean;
  canRedo: boolean;
}) {
  return (
    <div className="flex items-center" data-canvas-history>
      <Button
        variant="ghost"
        size="icon-sm"
        onClick={undo}
        disabled={!canUndo}
        aria-label="Undo"
        title="Undo (⌘Z)"
      >
        <Undo2 size={15} />
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        onClick={redo}
        disabled={!canRedo}
        aria-label="Redo"
        title="Redo (⇧⌘Z)"
      >
        <Redo2 size={15} />
      </Button>
    </div>
  );
}

// `nokey`: React Flow's own keys, Delete above all, never act on the step from in here.
function FloatingPanel({ panel, label, children }: { panel: RefObject<HTMLDivElement | null>; label: string; children: ReactNode }) {
  useKeepFocus(panel);
  return (
    <div ref={panel} role="region" aria-label={label} className="nokey absolute top-0 right-0 h-full flex z-20 rounded-xl">
      {children}
    </div>
  );
}

type Slot = { kind: "inspector"; nodeId: string; byKey?: boolean } | { kind: "catalog" } | null;

// A click on a modal's text also drops focus to the body, so the body counts only with no modal open.
function escapeIsForSurface(
  target: EventTarget | null,
  root: HTMLElement | null,
): boolean {
  if (!root || !(target instanceof Node)) return false;
  if (root.contains(target)) return true;
  return (
    target === document.body &&
    !document.querySelector('[aria-modal="true"]')
  );
}

/** What the page around the canvas can ask of it. */
export interface CanvasHandle {
  /** Selects the step and opens its settings, with focus in them. */
  openStep: (nodeId: string) => void;
}

/** The Review workspace — a real editor: drag, wire ports, add steps, configure in the inspector. */
// `scratch` (build page) speaks building rather than editing; `bare` (compose)
// drops the AI chrome but keeps the manual editing tools.
export default function PreviewPanel({
  scratch = false,
  bare = false,
  belowTrigger,
  ref,
}: {
  scratch?: boolean;
  bare?: boolean;
  /** What stands below the trigger of an otherwise empty canvas; memoize it. */
  belowTrigger?: ReactNode;
  ref?: Ref<CanvasHandle>;
}) {
  const workflowJson = useWorkflow((s) => s.workflowJson);
  const workflowIr = useWorkflow((s) => s.workflowIr);
  const editorMode = useWorkflow((s) => s.editorMode);
  const setStripReady = useWorkflow((s) => s.setStripReady);
  const updateNodePositions = useWorkflow((s) => s.updateNodePositions);
  const addIrNodeFromCatalog = useWorkflow((s) => s.addIrNodeFromCatalog);
  const addWorkflowConnection = useWorkflow((s) => s.addWorkflowConnection);
  const removeWorkflowConnection = useWorkflow(
    (s) => s.removeWorkflowConnection,
  );
  const deleteWorkflowNode = useWorkflow((s) => s.deleteWorkflowNode);

  const rootRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [slot, setSlot] = useState<Slot>(null);

  useEffect(() => {
    setStripReady(true);
  }, [setStripReady]);

  // The canvas edits the IR document directly (workflowJson IS the IR);
  // non-IR documents — empty or loading — stay drag-only.
  const irBacked = useMemo(() => {
    const n = (workflowIr as { nodes?: unknown[] } | null)?.nodes;
    return Array.isArray(n) && n.length > 0;
  }, [workflowIr]);
  const canEditIr =
    irBacked &&
    Array.isArray((workflowJson as { edges?: unknown[] } | null)?.edges);

  // Undo/redo is live only while the canvas is editable, so the shortcut never
  // intercepts ⌘Z on a loading or preview-only surface.
  const { undo, redo, canUndo, canRedo } = useCanvasHistory(canEditIr);

  // Bumping the nonce makes the canvas select exactly `ids`.
  const [selectedNodeIds, setSelectedNodeIds] = useState<string[]>([]);
  const [selectRequest, setSelectRequest] = useState<{
    ids: string[];
    nonce: number;
  }>({ ids: [], nonce: 0 });
  const handleSelectionChange = useCallback(
    (ids: string[]) => setSelectedNodeIds(ids),
    [],
  );
  const selectOnCanvas = useCallback((ids: string[]) => {
    setSelectedNodeIds(ids);
    setSelectRequest((p) => ({ ids, nonce: p.nonce + 1 }));
  }, []);
  useCanvasClipboard(canEditIr, selectedNodeIds, selectOnCanvas);

  const irNodeIds = useMemo(() => {
    const nodes = (workflowJson?.nodes as Array<{ id?: string }>) ?? [];
    // The trigger node is included — it carries its own inspector config as a
    // version-doc node.
    return new Set(nodes.filter((n) => n.id).map((n) => n.id as string));
  }, [workflowJson]);
  const irActiveSelection =
    canEditIr && slot?.kind === "inspector" && irNodeIds.has(slot.nodeId)
      ? slot.nodeId
      : null;
  const catalogOpen = canEditIr && slot?.kind === "catalog";
  const slotOpen = irActiveSelection !== null || catalogOpen;
  const openedByKey = slot?.kind === "inspector" && slot.byKey === true;

  const handleNodeClick = useCallback((id: string) => {
    setSlot({ kind: "inspector", nodeId: id });
  }, []);
  const handleNodeKeyOpen = useCallback((id: string) => {
    setSlot({ kind: "inspector", nodeId: id, byKey: true });
  }, []);
  const openStep = useCallback(
    (id: string) => {
      selectOnCanvas([id]);
      handleNodeKeyOpen(id);
    },
    [selectOnCanvas, handleNodeKeyOpen],
  );
  useImperativeHandle(ref, () => ({ openStep }), [openStep]);
  const closeSlot = useCallback(() => setSlot(null), []);
  // Focus the panel held, or React Flow blurred for the same Escape, goes back to the step; anywhere else it stays.
  const closeInspector = useCallback((nodeId: string) => {
    setSlot(null);
    requestAnimationFrame(() => {
      if (document.activeElement !== document.body) return;
      const steps = rootRef.current?.querySelectorAll<HTMLElement>(".react-flow__node") ?? [];
      Array.from(steps).find((step) => step.dataset.id === nodeId)?.focus();
    });
  }, []);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  // Focus the catalog held goes back to the button that opened it; anywhere else it stays.
  const closeCatalog = useCallback(() => {
    setSlot(null);
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) addButtonRef.current?.focus();
    });
  }, []);
  const coveredWidth = useCallback(() => panelRef.current?.offsetWidth ?? 0, []);
  // On a narrow screen the catalog covers the canvas, so it makes way for the step it added.
  const addFromCatalog = useCallback(
    (entry: NodeTypeEntry) => {
      addIrNodeFromCatalog(entry);
      if (!panelRef.current || panelRef.current.offsetLeft >= NODE_WIDTH) return;
      closeSlot();
      addButtonRef.current?.focus();
    },
    [addIrNodeFromCatalog, closeSlot],
  );
  const toggleCatalog = useCallback(
    () => setSlot((s) => (s?.kind === "catalog" ? null : { kind: "catalog" })),
    [],
  );

  useEffect(() => {
    if (slot?.kind === "inspector" && slot.byKey && panelRef.current) focusContainer(panelRef.current);
  }, [slot]);

  // Inner layers (the field menu, CodeMirror) claim their Escape first via preventDefault.
  useEffect(() => {
    if (!slotOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (!escapeIsForSurface(e.target, rootRef.current)) return;
      e.preventDefault();
      if (irActiveSelection && openedByKey) {
        // Focus goes back to the step still selected, or the arrow keys and Delete would do nothing there.
        closeInspector(irActiveSelection);
        return;
      }
      if (catalogOpen) closeCatalog();
      else setSlot(null);
      selectOnCanvas([]);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [slotOpen, irActiveSelection, openedByKey, catalogOpen, closeCatalog, closeInspector, selectOnCanvas]);

  const handleDeleteNodes = useCallback(
    (names: string[]) => {
      names.forEach(deleteWorkflowNode);
    },
    [deleteWorkflowNode],
  );
  const handleDeleteEdges = useCallback(
    (
      edges: {
        source: string;
        target: string;
        port?: number;
        portType?: "main" | "error" | "tool";
      }[],
    ) => {
      edges.forEach((e) =>
        removeWorkflowConnection(e.source, e.target, e.port, e.portType),
      );
    },
    [removeWorkflowConnection],
  );

  if (!workflowJson) return null;

  const helper = canEditIr
    ? "Drag cards to rearrange · drag port → port to wire steps · Delete removes a selected step or wire"
    : irBacked
      ? "Preview of your workflow — create it on the engine when it looks right."
      : "Click a step to configure it · drag cards to rearrange · drag port → port to wire steps";

  return (
    <div ref={rootRef} className="flex flex-col h-full min-h-0">
      {bare && canEditIr && (
        // pr-3 keeps the toolbar off the edge while the canvas below runs edge-to-edge.
        <div className="relative flex justify-end items-center gap-2 mb-2 pr-3">
          <HistoryButtons
            undo={undo}
            redo={redo}
            canUndo={canUndo}
            canRedo={canRedo}
          />
          <EditorRunButton besidePanel={slotOpen} onOpenStep={openStep} />
          <Button variant="secondary" size="sm" ref={addButtonRef} onClick={toggleCatalog}>
            {catalogOpen ? "Close catalog" : "+ Add step"}
          </Button>
        </div>
      )}
      {/* Canvas state, not AI chrome — it stays in bare mode. */}
      {bare && canEditIr && <ConnectCaptureBanner />}
      {!bare && (
        <>
          <div className="relative flex flex-wrap items-center justify-between gap-3 mb-1.5">
            <div className="min-w-0">
              <h3
                className="text-[17px] font-semibold m-0"
                style={{ color: "var(--orchestr-ink)" }}
              >
                {scratch
                  ? "Build your workflow"
                  : editorMode === "deployed"
                    ? "Edit workflow"
                    : "Review & refine"}
              </h3>
              <p
                className="hidden sm:block text-[12px] m-0 mt-1"
                style={{ color: "var(--orchestr-ink-muted)" }}
              >
                {helper}
              </p>
            </div>
            {canEditIr && (
              <div className="shrink-0 flex items-center gap-2">
                <HistoryButtons
                  undo={undo}
                  redo={redo}
                  canUndo={canUndo}
                  canRedo={canRedo}
                />
                <EditorRunButton besidePanel={slotOpen} onOpenStep={openStep} />
                <Button variant="secondary" size="sm" ref={addButtonRef} onClick={toggleCatalog}>
                  {catalogOpen ? "Close catalog" : "+ Add step"}
                </Button>
              </div>
            )}
          </div>

          {/* Post-generation capture — purely additive; Create/Deploy never gate on it. */}
          {canEditIr && <ConnectCaptureBanner />}
        </>
      )}

      {/* Non-bare hosts don't bound their flex chain, so the row needs a fixed height —
          otherwise a long panel grows the row and the page scrolls instead of the panel.
          Panels float over the canvas's right edge so opening one doesn't shrink it. */}
      <div
        className={`relative ${bare ? "flex-1 min-h-0" : "mt-3"}`}
        style={
          bare
            ? undefined
            : {
                height: Math.max(
                  440,
                  Math.min(
                    620,
                    typeof window !== "undefined"
                      ? window.innerHeight - 300
                      : 500,
                  ),
                ),
              }
        }
      >
        <FlowCanvas
          workflowJson={workflowJson}
          workflowIr={workflowIr}
          editable={canEditIr}
          movable={irBacked && !canEditIr}
          staticEntrance
          fill
          transparent
          onNodeClick={canEditIr ? handleNodeClick : undefined}
          onNodeKeyOpen={canEditIr ? handleNodeKeyOpen : undefined}
          coveredWidth={coveredWidth}
          onCanvasClick={closeSlot}
          belowTrigger={belowTrigger}
          onNodesMoved={updateNodePositions}
          onConnectNodes={addWorkflowConnection}
          onDeleteNodes={handleDeleteNodes}
          onDeleteEdges={handleDeleteEdges}
          onSelectionChange={handleSelectionChange}
          selectNodeIds={selectRequest.ids}
          selectNonce={selectRequest.nonce}
        />
        {slotOpen && (
          <FloatingPanel panel={panelRef} label={irActiveSelection ? "Step settings" : "Step catalog"}>
            {irActiveSelection ? (
              <IrNodeInspector
                key={irActiveSelection}
                nodeId={irActiveSelection}
                onClose={() => closeInspector(irActiveSelection)}
                onOpenStep={openStep}
              />
            ) : (
              <NodeCatalogPanel
                onAdd={addFromCatalog}
                onClose={closeCatalog}
              />
            )}
          </FloatingPanel>
        )}
      </div>
    </div>
  );
}
