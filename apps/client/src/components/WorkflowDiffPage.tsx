"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useParams, useSearchParams, useRouter, usePathname } from "next/navigation";
import type { Viewport } from "@xyflow/react";
import * as api from "@/api/client";
import type { DiffResponse, WorkflowVersionSummary, BranchSummary } from "@/api/client";
import FlowCanvas from "./FlowCanvas";
import TwoFingerCanvas from "./TwoFingerCanvas";
import ParamDiffDrawer from "./ParamDiffDrawer";
import { SaratiLoader } from "./SaratiLogo";
import { Button } from "@/components/ui/button";
import { InlineError } from "@/components/ui/inline-error";
import { PageHeader } from "@/components/ui/page-header";
import { useDocumentTitle } from "@/lib/useDocumentTitle";
import { useRetryHandBack } from "@/lib/useRetryHandBack";
import { DIFF_COLORS } from "@/lib/constants";
import { isNarrowScreen } from "@/lib/addedStepView";
import { toast } from "@/lib/toast";
import { buildNodeDiffDetail, buildUnifiedGraph, firstChange, summarizeDiff, type NodeDiffDetail } from "@/lib/diffHelpers";

/** The branch a version of `listed`'s list is on: the one it was cut from can have been deleted since. */
function branchOf(version: WorkflowVersionSummary, listed: string): string {
  return version.branch_name ?? (version.is_fork_point ? "deleted branch" : listed);
}

function VersionLabel({ version, branchName }: { version: WorkflowVersionSummary; branchName: string }) {
  return (
    <div className="hidden lg:flex items-center gap-2 min-w-0">
      <span className="text-[12px] font-mono truncate" style={{ color: "var(--orchestr-ink-subtle)" }}>
        {branchOf(version, branchName)}
      </span>
      <span className="text-[14px] font-semibold" style={{ color: "var(--orchestr-ink)" }}>
        v{version.version_number}
      </span>
      {version.commit_message && (
        <span className="text-[11px] min-w-0 truncate max-w-[200px]" style={{ color: "var(--orchestr-ink-muted)" }}>
          {version.commit_message}
        </span>
      )}
    </div>
  );
}

/** One side's version: a list of `branch`'s versions, where one that is another branch's is named with that branch. */
function VersionPicker({
  side,
  versions,
  chosen,
  branch,
  onPick,
}: {
  side: "Base" | "Head";
  versions: WorkflowVersionSummary[];
  chosen: WorkflowVersionSummary | null;
  branch: string;
  onPick: (version: WorkflowVersionSummary) => void;
}) {
  const nameOf = (v: WorkflowVersionSummary) => {
    const on = branchOf(v, branch);
    return `${on === branch ? "" : `${on} `}v${v.version_number}`;
  };
  return (
    <div className="flex items-center gap-2 min-w-0">
      <span className="text-[10px] uppercase tracking-wider" style={{ color: "var(--orchestr-ink-subtle)" }}>
        {side}
      </span>
      <select
        aria-label={side}
        className="text-[12px] px-2 py-1 rounded bg-transparent min-w-0 max-lg:flex-1"
        style={{
          border: "1px solid var(--orchestr-line)",
          color: "var(--orchestr-ink)",
        }}
        value={chosen?.id ?? ""}
        onChange={(e) => {
          const picked = versions.find((v) => v.id === e.target.value);
          if (picked) onPick(picked);
        }}
      >
        {versions.map((v) => (
          <option key={v.id} value={v.id} style={{ background: "var(--orchestr-surface-card)" }}>
            {nameOf(v)}
            {v.commit_message ? ` — ${v.commit_message.slice(0, 40)}` : ""}
          </option>
        ))}
      </select>
      {chosen && <VersionLabel version={chosen} branchName={branch} />}
    </div>
  );
}

function CountChip({ value, label, color }: { value: number; label: string; color: string }) {
  if (value === 0) return null;
  return (
    <div
      className="flex items-center gap-1.5 px-2.5 py-1 rounded-full"
      style={{
        background: `color-mix(in srgb, ${color} 9%, transparent)`,
        border: `1px solid color-mix(in srgb, ${color} 33%, transparent)`,
      }}
    >
      <span className="text-[11px] font-semibold" style={{ color }}>
        {value}
      </span>
      <span className="text-[10px] uppercase tracking-wider" style={{ color: `${color}` }}>
        {label}
      </span>
    </div>
  );
}

/** The version of a branch's list that an address names: by id, or by number, where the branch's own come first. */
function findVersion(versions: WorkflowVersionSummary[], address: string | null): WorkflowVersionSummary | null {
  return versions.find((v) => v.id === address) ?? versions.find((v) => String(v.version_number) === address) ?? null;
}

/** What an address names `version` by: its number, or its id where that number finds another of `versions`, as the one a branch was cut from can share a number with the branch's own. */
function addressOf(versions: WorkflowVersionSummary[], version: WorkflowVersionSummary): string {
  const number = String(version.version_number);
  return findVersion(versions, number) === version ? number : version.id;
}

/** Which of `names` the workflow no longer has, asked once a load of them `failed`; none when that failed for another reason, or when nobody can tell. */
async function goneBranches(failed: unknown, workflowId: string, names: string[]): Promise<string[]> {
  if (!api.isGone(failed)) return [];
  const listed = await api.listBranches(workflowId).catch(() => null);
  return listed ? names.filter((name) => !listed.branches.some((b) => b.name === name)) : [];
}

export default function WorkflowDiffPage() {
  const routeParams = useParams();
  const workflowId = routeParams?.id ? String(routeParams.id) : undefined;
  const params = useSearchParams();
  const pathname = usePathname();
  const router = useRouter();
  useDocumentTitle("Compare");

  // useSearchParams is read-only, so query writes go through router.replace
  // with a rebuilt query.
  const setParams = useCallback(
    (next: URLSearchParams) => {
      const qs = next.toString();
      router.replace(qs ? `${pathname}?${qs}` : pathname);
    },
    [router, pathname],
  );

  // `branch` is the single-branch shorthand both sides fall back to;
  // `from_branch`/`to_branch` enable the cross-branch diff reviews use.
  const branchName = params.get("branch") || "main";
  const baseBranch = params.get("from_branch") || branchName;
  const headBranch = params.get("to_branch") || branchName;
  const baseParam = params.get("base");
  const headParam = params.get("head");
  const isCrossBranch = baseBranch !== headBranch;


  const [baseVersions, setBaseVersions] = useState<WorkflowVersionSummary[]>([]);
  const [headVersions, setHeadVersions] = useState<WorkflowVersionSummary[]>([]);
  const [branches, setBranches] = useState<BranchSummary[]>([]);
  const [diff, setDiff] = useState<DiffResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<{ message: string; of: "versions" | "diff" } | null>(null);
  const content = useRef<HTMLDivElement>(null);
  const handBack = useRetryHandBack(failure === null, () => content.current);

  const [focusedNodeKey, setFocusedNodeKey] = useState<string | null>(null);
  // Bumped by the drawer's "jump to node" — the head canvas recenters on the
  // focused node, and the shared viewport carries the base canvas along.
  const [focusNonce, setFocusNonce] = useState(0);

  // Shared viewport for split-diff scroll/zoom sync — null until the first
  // interaction so each side fits-view independently on mount.
  const [sharedViewport, setSharedViewport] = useState<Viewport | null>(null);
  const handleViewportChange = useCallback((vp: Viewport) => setSharedViewport(vp), []);

  // Fetch branches once per workflow — they don't change with the dropdowns.
  useEffect(() => {
    if (!workflowId) return;
    let cancelled = false;
    api
      .listBranches(workflowId)
      .then((res) => !cancelled && setBranches(res.branches))
      // Non-fatal: a failure just empties the dropdown, where the page's own
      // `failure` would replace a perfectly good diff.
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [workflowId]);

  // Versions (one or two lists depending on cross-branch).
  const askedVersions = useRef(0);
  const loadVersions = async () => {
    if (!workflowId) return;
    const ask = ++askedVersions.current;
    let opensAnother = false;
    try {
      const listed = api.listVersions(workflowId, baseBranch);
      const [bv, hv] = await Promise.all([listed, isCrossBranch ? api.listVersions(workflowId, headBranch) : listed]);
      if (ask !== askedVersions.current) return;
      setFailure(null);
      setBaseVersions(bv.versions);
      setHeadVersions(hv.versions);
      // `listVersions` also returns the inherited fork point, so auto-pick
      // prefers the branch's own newest commit and falls back to it only when
      // the branch has nothing of its own.
      if (hv.versions.length === 0) return;
      const nativeHead = hv.versions
        .filter((v) => !v.is_fork_point)
        .sort((a, b) => b.version_number - a.version_number);
      const nativeBase = bv.versions
        .filter((v) => !v.is_fork_point)
        .sort((a, b) => b.version_number - a.version_number);
      const allHead = [...hv.versions].sort((a, b) => b.version_number - a.version_number);
      const allBase = [...bv.versions].sort((a, b) => b.version_number - a.version_number);
      // A branch's only save has nothing before it there, so it is compared with the version the branch was cut from.
      const forkPoint = hv.versions.find((v) => v.is_fork_point);
      if (!isCrossBranch && baseParam === null && nativeHead.length === 1 && forkPoint?.fork_source_branch) {
        const next = new URLSearchParams(params);
        next.set("from_branch", forkPoint.fork_source_branch);
        next.set("to_branch", headBranch);
        next.set("base", String(forkPoint.version_number));
        next.set("head", String(nativeHead[0].version_number));
        setParams(next);
        return;
      }
      const newestHead = nativeHead[0] ?? allHead[0];
      const newestBase = nativeBase[0] ?? allBase[0] ?? newestHead;
      const previousOnHead = nativeHead[1] ?? allHead.find((v) => v !== newestHead) ?? newestHead;
      const head = findVersion(hv.versions, headParam) ?? newestHead;
      const base = findVersion(bv.versions, baseParam) ?? (isCrossBranch ? newestBase : previousOnHead);
      const hParam = addressOf(hv.versions, head);
      const bParam = addressOf(bv.versions, base);
      if (hParam !== headParam || bParam !== baseParam) {
        const next = new URLSearchParams(params);
        next.set("base", bParam);
        next.set("head", hParam);
        setParams(next);
      }
    } catch (e) {
      const gone = await goneBranches(e, workflowId, [headBranch, baseBranch]);
      if (ask !== askedVersions.current) return;
      if (gone.length === 0) {
        setFailure({ message: e instanceof Error ? e.message : "Failed to load", of: "versions" });
        return;
      }
      // Without the branch it was compared with, a branch is still there to look at.
      const open = gone.includes(headBranch) ? "main" : headBranch;
      toast.info(`There is no branch “${gone[0]}” now; this is ${open}`);
      opensAnother = true;
      setParams(new URLSearchParams(open === "main" ? "" : { branch: open }));
    } finally {
      if (ask === askedVersions.current && !opensAnother) setLoading(false);
    }
  };
  useEffect(() => {
    // Loading reset for a fetch — a side effect, not derivable state.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setLoading(true);
    void loadVersions();
    return () => {
      askedVersions.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workflowId, baseBranch, headBranch, isCrossBranch]);

  const baseVersion = useMemo(() => findVersion(baseVersions, baseParam), [baseVersions, baseParam]);
  const headVersion = useMemo(() => findVersion(headVersions, headParam), [headVersions, headParam]);

  const baseId = baseVersion?.id;
  const headId = headVersion?.id;
  const baseNumber = baseVersion?.version_number;
  const headNumber = headVersion?.version_number;

  // A phone's canvases open on the first change, so each pair of versions is drawn anew there, once its own diff is known.
  const pair = `${baseId}|${headId}`;
  const [lastPair, setLastPair] = useState(pair);
  if (pair !== lastPair) {
    setLastPair(pair);
    if (isNarrowScreen()) {
      setDiff(null);
      setSharedViewport(null);
    }
  }

  // The diff, whenever base/head change (version mode only).
  const askedDiff = useRef(0);
  const loadDiff = useCallback(async () => {
    if (!workflowId || baseNumber === undefined || headNumber === undefined || !baseId || !headId) return;
    const ask = ++askedDiff.current;
    try {
      const found = baseId === headId
        ? { from_version: baseNumber, to_version: headNumber, entries: [], summary: "No changes" }
        : await api.getVersionDiff(workflowId, baseNumber, headNumber, {
            branch: isCrossBranch ? undefined : baseBranch,
            fromBranch: isCrossBranch ? baseBranch : undefined,
            toBranch: isCrossBranch ? headBranch : undefined,
            // The version a branch was cut from is listed on it, but its number is another branch's.
            fromVersionId: baseId,
            toVersionId: headId,
          });
      if (ask !== askedDiff.current) return;
      setDiff(found);
      setFailure(null);
    } catch (e) {
      if (ask !== askedDiff.current) return;
      setFailure({ message: e instanceof Error ? e.message : "Failed to load diff", of: "diff" });
    }
  }, [workflowId, baseNumber, headNumber, baseId, headId, baseBranch, headBranch, isCrossBranch]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- loadDiff() sets state for what it answers
    void loadDiff();
    return () => {
      askedDiff.current += 1;
    };
  }, [loadDiff]);

  const baseJson = baseVersion?.workflow_json;
  const headJson = headVersion?.workflow_json;

  // One unified graph — each canvas renders its slice plus ghost placeholders
  // for the other side's exclusives.
  const unified = useMemo(() => buildUnifiedGraph(baseJson, headJson, diff), [baseJson, headJson, diff]);
  const summary = useMemo(() => (diff ? summarizeDiff(diff) : null), [diff]);
  const opensOn = useMemo(() => firstChange(unified), [unified]);
  const isDrawn = diff !== null || !isNarrowScreen();

  const focusedDetail: NodeDiffDetail | null = useMemo(() => {
    if (!focusedNodeKey || !diff) return null;
    return buildNodeDiffDetail(diff, focusedNodeKey);
  }, [focusedNodeKey, diff]);

  const focusedNodeType = [...unified.head.nodes, ...unified.base.nodes].find((n) => n.key === focusedNodeKey)?.type;

  const handleNodeClick = useCallback(
    (nodeKey: string) => {
      if (!diff) return;
      const detail = buildNodeDiffDetail(diff, nodeKey);
      if (!detail) return; // unchanged nodes — no drawer
      // Added/removed nodes get no drawer — the canvas badge already tells the
      // whole story, and the drawer is for changes *within* an existing node.
      if (detail.status === "added" || detail.status === "removed") return;
      if (detail.status === "unchanged") return;
      setFocusedNodeKey(nodeKey);
    },
    [diff],
  );

  const handleVersionChange = (which: "base" | "head", address: string) => {
    const next = new URLSearchParams(params);
    next.set(which, address);
    setParams(next);
  };

  const handleBranchChange = (name: string) => {
    const next = new URLSearchParams(params);
    next.set("branch", name);
    next.delete("base");
    next.delete("head");
    setParams(next);
  };

  const backToOverview = () =>
    router.push(`/workflows/${workflowId}/overview${branchName !== "main" ? `?branch=${encodeURIComponent(branchName)}` : ""}`);

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center" style={{ background: "var(--orchestr-surface)" }}>
        <SaratiLoader size={48} />
      </div>
    );
  }

  if (failure) {
    return (
      <div className="min-h-screen" style={{ background: "var(--orchestr-surface)" }}>
        <PageHeader title="Compare versions" backLabel="Back to workflow" onBack={backToOverview} />
        <main className="px-6 py-6">
          <InlineError
            message={failure.message}
            retry={{ handBack, load: failure.of === "versions" ? loadVersions : loadDiff }}
          />
        </main>
      </div>
    );
  }

  // Cross-branch needs one version per side; same-branch needs two.
  const insufficient =
    isCrossBranch ? baseVersions.length === 0 || headVersions.length === 0 : baseVersions.length < 2;
  if (insufficient) {
    return (
      <div
        ref={content}
        className="min-h-screen flex flex-col items-center justify-center gap-3"
        style={{ background: "var(--orchestr-surface)" }}
      >
        <div className="text-[14px]" style={{ color: "var(--orchestr-ink-muted)" }}>
          {isCrossBranch ? (
            <>
              Need at least one version on each of <span style={{ color: "var(--orchestr-ink)" }}>{baseBranch}</span>{" "}
              and <span style={{ color: "var(--orchestr-ink)" }}>{headBranch}</span> to compare.
            </>
          ) : (
            <>
              Need at least two versions on branch <span style={{ color: "var(--orchestr-ink)" }}>{branchName}</span> to
              compare.
            </>
          )}
        </div>
        <Button variant="secondary" size="sm" onClick={backToOverview}>
          ← Back to overview
        </Button>
      </div>
    );
  }

  const compared = (
    <>
      <div className="lg:ml-2 flex items-center gap-2 max-lg:min-w-0">
        {isCrossBranch ? (
          <span className="text-[11px] flex items-center gap-1.5 max-lg:flex-wrap max-lg:wrap-anywhere" style={{ color: "var(--orchestr-ink-muted)" }}>
            <span style={{ color: "var(--orchestr-ink)" }}>{baseBranch}</span>
            <span style={{ color: "var(--orchestr-ink-subtle)" }}>←</span>
            <span style={{ color: "var(--orchestr-ink)" }}>{headBranch}</span>
          </span>
        ) : (
          <select
            aria-label="Branch"
            className="text-[12px] px-2 py-1 rounded bg-transparent max-lg:min-w-0"
            style={{
              border: "1px solid var(--orchestr-line)",
              color: "var(--orchestr-ink)",
            }}
            value={branchName}
            onChange={(e) => handleBranchChange(e.target.value)}
          >
            {branches.map((b) => (
              <option key={b.id} value={b.name} style={{ background: "var(--orchestr-surface-card)" }}>
                {b.name}
              </option>
            ))}
          </select>
        )}
      </div>

      <div className="lg:ml-auto flex items-center gap-2 max-lg:flex-wrap">
        {summary && (
          <>
            <CountChip value={summary.added} label="added" color={DIFF_COLORS.added} />
            <CountChip value={summary.removed} label="removed" color={DIFF_COLORS.removed} />
            <CountChip value={summary.modified} label="modified" color={DIFF_COLORS.modifiedNew} />
            {(summary.edgeAdded > 0 || summary.edgeRemoved > 0) && (
              <CountChip value={summary.edgeAdded + summary.edgeRemoved} label="edges" color={DIFF_COLORS.accent} />
            )}
            {summary.added === 0 &&
              summary.removed === 0 &&
              summary.modified === 0 &&
              summary.edgeAdded === 0 &&
              summary.edgeRemoved === 0 && (
                <span className="text-[12px]" style={{ color: "var(--orchestr-ink-subtle)" }}>
                  No changes
                </span>
              )}
          </>
        )}
      </div>
    </>
  );

  return (
    <div className="min-h-screen flex flex-col" style={{ background: "var(--orchestr-surface)" }}>
      <PageHeader
        title="Compare versions"
        backLabel="Back to workflow"
        onBack={backToOverview}
      >
        <div className="hidden lg:contents">{compared}</div>
      </PageHeader>
      {/* The bar has no room for them on a narrow screen. */}
      <div
        className="lg:hidden px-6 py-2 flex flex-wrap items-center gap-x-4 gap-y-2"
        style={{ borderBottom: "1px solid var(--orchestr-line)" }}
      >
        {compared}
      </div>

      {/* Version picker strip — base left, head right, mirroring the canvas layout. */}
      <div
        className="px-6 py-3 grid grid-cols-1 lg:grid-cols-2 gap-4"
        style={{
          background: "var(--orchestr-field)",
          borderBottom: "1px solid var(--orchestr-line)",
          // Cross-branch reviews are head-vs-head — fixed, not version-pickable.
          display: isCrossBranch ? "none" : undefined,
        }}
      >
        <VersionPicker
          side="Base"
          versions={baseVersions}
          chosen={baseVersion}
          branch={baseBranch}
          onPick={(v) => handleVersionChange("base", addressOf(baseVersions, v))}
        />
        <VersionPicker
          side="Head"
          versions={headVersions}
          chosen={headVersion}
          branch={headBranch}
          onPick={(v) => handleVersionChange("head", addressOf(headVersions, v))}
        />
      </div>

      {/* Discoverability hint — only when there are modified nodes to click. */}
      {summary && summary.modified > 0 && (
        <div
          className="px-6 py-2 text-[11px] flex items-center gap-1.5"
          style={{ color: "var(--orchestr-ink-muted)", borderBottom: "1px solid var(--orchestr-line)" }}
        >
          <span
            className="inline-flex items-center justify-center w-3.5 h-3.5 rounded-full text-[9px] font-semibold"
            style={{ background: DIFF_COLORS.modifiedNew, color: "var(--orchestr-surface)" }}
          >
            ~
          </span>
          Click a modified step to see what changed.
        </div>
      )}

      {/* Two-canvas split. At <lg, stacks vertically. */}
      <div ref={content} className="flex-1 grid grid-cols-1 lg:grid-cols-2 gap-4 p-4">
        <div className="flex flex-col gap-2 min-h-[400px]">
          <div className="text-[10px] uppercase tracking-wider" style={{ color: "var(--orchestr-ink-subtle)" }}>
            Base
          </div>
          <div className="flex-1 min-h-0">
            {!isDrawn && (
              <div className="h-full flex items-center justify-center">
                <SaratiLoader size={32} />
              </div>
            )}
            {baseJson && isDrawn && (
              <TwoFingerCanvas>
                <FlowCanvas
                  preparsedNodes={unified.base.nodes}
                  preparsedEdges={unified.base.edges}
                  highlightedNodeId={focusedNodeKey}
                  syncedViewport={sharedViewport}
                  onViewportChange={handleViewportChange}
                  onNodeClick={handleNodeClick}
                  onNodeKeyOpen={handleNodeClick}
                  opensOn={opensOn}
                  fill
                />
              </TwoFingerCanvas>
            )}
          </div>
        </div>
        <div className="flex flex-col gap-2 min-h-[400px]">
          <div className="text-[10px] uppercase tracking-wider" style={{ color: "var(--orchestr-ink-subtle)" }}>
            Head
          </div>
          <div className="flex-1 min-h-0">
            {headJson && isDrawn && (
              <TwoFingerCanvas>
                <FlowCanvas
                  preparsedNodes={unified.head.nodes}
                  preparsedEdges={unified.head.edges}
                  highlightedNodeId={focusedNodeKey}
                  focusNodeId={focusedNodeKey}
                  focusNonce={focusNonce}
                  syncedViewport={sharedViewport}
                  onViewportChange={handleViewportChange}
                  onNodeClick={handleNodeClick}
                  onNodeKeyOpen={handleNodeClick}
                  opensOn={opensOn}
                  fill
                />
              </TwoFingerCanvas>
            )}
          </div>
        </div>
      </div>

      <ParamDiffDrawer
        detail={focusedDetail}
        nodeType={focusedNodeType}
        onClose={() => setFocusedNodeKey(null)}
        onJumpToNode={() => setFocusNonce((n) => n + 1)}
      />

    </div>
  );
}
