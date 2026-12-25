"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { motion, AnimatePresence } from "framer-motion";
import { Boxes, Layers, Plus, Search, Zap } from "lucide-react";
import type { WorkflowSummary } from "@/api/client";
import { useWorkflow } from "@/store/useWorkflow";
import { useNodeIcons } from "@/store/useNodeIcons";
import { useWorkspace } from "@/store/useOrgs";
import WorkflowCard from "@/components/WorkflowCard";
import TemplatesSection from "@/components/TemplatesSection";
import { SaratiLoader } from "@/components/SaratiLogo";
import { Button } from "@/components/ui/button";
import { ChipGroup, type Chip } from "@/components/ui/chip-group";
import { InlineError } from "@/components/ui/inline-error";
import { RetryRegion } from "@/components/ui/retry-region";
import { useDocumentTitle } from "@/lib/useDocumentTitle";
import { composerDisabledHint, useComposerAvailable } from "@/lib/useComposerAvailable";
import { useOpenExample } from "@/lib/useOpenExample";
import { useRetryHandBack } from "@/lib/useRetryHandBack";

type Filter = "all" | "active" | "off" | "not_live";

/** What a workflow counts as, the same as its card says; one in trouble is active. */
function standingOf({ active, off_since }: WorkflowSummary): Exclude<Filter, "all"> {
  if (off_since) return "off";
  return active ? "active" : "not_live";
}

function StatTile({
  label,
  value,
  icon,
  tone = "default",
}: {
  label: string;
  value: string | number;
  icon: React.ReactNode;
  tone?: "default" | "warning";
}) {
  return (
    <div
      className="rounded-xl px-4 py-3.5 flex items-center justify-between"
      style={{
        background: "var(--orchestr-surface-card)",
        border: "1px solid var(--orchestr-line)",
      }}
    >
      <div>
        <p
          className="text-[11px] m-0 mb-1"
          style={{ color: "var(--orchestr-ink-subtle)" }}
        >
          {label}
        </p>
        <p
          className="text-[20px] font-semibold m-0 leading-none"
          style={{
            color:
              tone === "warning"
                ? "var(--orchestr-warning)"
                : "var(--orchestr-ink)",
          }}
        >
          {value}
        </p>
      </div>
      <div
        className="w-8 h-8 rounded-lg flex items-center justify-center"
        style={{
          background:
            tone === "warning"
              ? "var(--orchestr-warning-tint)"
              : "var(--orchestr-accent-tint)",
          color:
            tone === "warning"
              ? "var(--orchestr-warning)"
              : "var(--orchestr-ink-subtle)",
        }}
      >
        {icon}
      </div>
    </div>
  );
}

// Decorative three-node flow motif for the empty state — pure chrome, no hue.
function FlowMotif() {
  return (
    <svg
      width="200"
      height="40"
      viewBox="0 0 200 40"
      fill="none"
      aria-hidden="true"
    >
      <line
        x1="34"
        y1="20"
        x2="86"
        y2="20"
        stroke="var(--orchestr-line-strong)"
        strokeWidth="1.5"
        strokeDasharray="3 4"
      />
      <line
        x1="114"
        y1="20"
        x2="166"
        y2="20"
        stroke="var(--orchestr-line-strong)"
        strokeWidth="1.5"
        strokeDasharray="3 4"
      />
      {[20, 100, 180].map((cx) => (
        <g key={cx}>
          <rect
            x={cx - 14}
            y="6"
            width="28"
            height="28"
            rx="8"
            fill="var(--orchestr-surface-raised)"
            stroke="var(--orchestr-line-strong)"
          />
          <circle cx={cx} cy="20" r="4" fill="var(--orchestr-ink-faint)" />
        </g>
      ))}
    </svg>
  );
}

/** What an empty personal workspace shows: the example first, a workflow of your own second. */
function ExampleInvitation({ onNew }: { onNew: () => void }) {
  const example = useOpenExample();
  return (
    <motion.div
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      className="flex flex-col items-center pt-14 pb-20 text-center"
    >
      <FlowMotif />
      <h3 className="text-[18px] font-semibold mt-6 mb-1.5" style={{ color: "var(--orchestr-ink)" }}>
        See a change before it ships
      </h3>
      <p className="text-[13px] m-0" style={{ color: "var(--orchestr-ink-muted)" }}>
        Run a small example, then review the change waiting for you.
      </p>
      <div className="mt-6 flex flex-wrap justify-center gap-2.5">
        <Button variant="ai" onClick={example.open} pending={example.opening}>
          {example.opening && (
            <span aria-hidden className="inline-flex">
              <SaratiLoader size={14} />
            </span>
          )}
          {example.opening ? "Opening…" : "Open the example"}
        </Button>
        <Button variant="secondary" onClick={onNew}>
          New workflow
        </Button>
      </div>
    </motion.div>
  );
}

export default function Dashboard() {
  useDocumentTitle("Dashboard");
  const workflows = useWorkflow((s) => s.workflows);
  const loaded = useWorkflow((s) => s.dashboardLoaded);
  const dashboardLoadingMore = useWorkflow((s) => s.dashboardLoadingMore);
  const failed = useWorkflow((s) => s.dashboardFailed);
  const moreFailed = useWorkflow((s) => s.dashboardMoreFailed);
  const dashboardHasMore = useWorkflow((s) => s.dashboardHasMore);
  const dashboardTotal = useWorkflow((s) => s.dashboardTotal);
  const openDashboard = useWorkflow((s) => s.openDashboard);
  const fetchWorkflows = useWorkflow((s) => s.fetchWorkflows);
  const loadMoreWorkflows = useWorkflow((s) => s.loadMoreWorkflows);
  const fetchIcons = useNodeIcons((s) => s.fetchIcons);

  const router = useRouter();
  // The empty state promises the composer by name, so it must not promise it on an instance that
  // has none. Unresolved probe = assume present: this card is the first thing a new install sees.
  const composer = useComposerAvailable();
  const composerHere = composer?.available !== false;
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");

  // Non-personal orgs get a marker in the heading: workflows there are shared with the whole org.
  const workspace = useWorkspace();

  // Before the first paint, so an earlier failure never flashes.
  useLayoutEffect(() => {
    void openDashboard();
  }, [openDashboard]);

  const list = useRef<HTMLDivElement>(null);
  const handBack = useRetryHandBack(!failed, () => list.current);

  // Batch-prefetch every integration icon the cards will render.
  useEffect(() => {
    const types = Array.from(
      new Set(workflows.flatMap((w) => w.node_types || [])),
    );
    if (types.length > 0) fetchIcons(types);
  }, [workflows, fetchIcons]);

  const stats = useMemo(
    () => ({
      active: workflows.filter((w) => standingOf(w) === "active").length,
      nodes: workflows.reduce((sum, w) => sum + (w.node_count || 0), 0),
    }),
    [workflows],
  );
  // With more pages unloaded these are lower bounds, so they render as "n+".
  const approx = (n: number) => (dashboardHasMore ? `${n}+` : n);

  const filtered = useMemo(() => {
    let list = workflows;
    if (filter !== "all") list = list.filter((w) => standingOf(w) === filter);
    const q = query.trim().toLowerCase();
    if (q) list = list.filter((w) => w.name.toLowerCase().includes(q));
    return list;
  }, [workflows, filter, query]);

  // Only the loaded pages can be searched here, so a search brings the rest before it says what there is.
  const searching = filter !== "all" || query.trim() !== "";
  useEffect(() => {
    if (searching && dashboardHasMore && !dashboardLoadingMore && !moreFailed) void loadMoreWorkflows();
  }, [searching, dashboardHasMore, dashboardLoadingMore, moreFailed, loadMoreWorkflows]);

  const filterChips: Chip<Filter>[] = [
    { value: "all", label: "All" },
    { value: "active", label: "Active" },
    { value: "off", label: "Off" },
    { value: "not_live", label: "Not live yet" },
  ];

  return (
    <div className="max-w-[1200px] mx-auto py-8 px-6">
      {/* Header */}
      <div className="flex items-center justify-between mb-6">
        <div>
          <h2
            className="text-[22px] font-semibold m-0"
            style={{ color: "var(--orchestr-ink)" }}
          >
            Workflows
            {workspace.kind === "team" && (
              <span
                className="font-normal text-[15px]"
                style={{ color: "var(--orchestr-ink-muted)" }}
              >
                {" "}
                ·{" "}
                {workspace.name ?? (
                  <span
                    role="status"
                    aria-label="Loading your team's name"
                    className="inline-block align-middle h-3 w-20 rounded animate-pulse"
                    style={{ background: "var(--orchestr-accent-tint)" }}
                  />
                )}
              </span>
            )}
          </h2>
          <p
            className="text-[13px] mt-1 m-0"
            style={{ color: "var(--orchestr-ink-subtle)" }}
          >
            Build, run and monitor your workflows.
          </p>
        </div>
        {(workflows.length > 0 || failed) && (
          <div className="flex items-center gap-2.5">
            <Button
              variant="ai"
              onClick={() => router.push("/workflows/compose")}
            >
              <Plus size={14} />
              New workflow
            </Button>
          </div>
        )}
      </div>

      {/* Error */}
      {failed && (
        <div className="mb-4">
          <InlineError
            message={
              workflows.length > 0
                ? "Couldn't refresh your workflows, so this list may be out of date."
                : "Couldn't load your workflows."
            }
            retry={{ handBack, load: fetchWorkflows }}
          />
        </div>
      )}

      <div ref={list} role="group" aria-label="Your workflows" className="rounded-xl">
        {/* Loading */}
        {!loaded && !failed && (
          <div className="flex flex-col items-center justify-center py-20 gap-4">
            <SaratiLoader size={56} />
            <p className="text-sm" style={{ color: "var(--orchestr-ink-muted)" }}>
              Loading workflows...
            </p>
          </div>
        )}

        {/* Empty state */}
        {loaded && !failed && workflows.length === 0 && workspace.kind === "personal" && (
          <ExampleInvitation onNew={() => router.push("/workflows/compose")} />
        )}
        {loaded && !failed && workflows.length === 0 && workspace.kind !== "personal" && (
          <motion.div
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            className="flex flex-col items-center pt-14 pb-20 text-center"
          >
            <FlowMotif />
            <h3
              className="text-[18px] font-semibold mt-6 mb-1.5"
              style={{ color: "var(--orchestr-ink)" }}
            >
              Build your first workflow
            </h3>
            <p
              className="text-[13px] m-0 max-w-[440px]"
              style={{ color: "var(--orchestr-ink-muted)" }}
            >
              Version control, reviews, and a built-in runtime for your
              automations
              {composerHere
                ? " — describe what you want and build it together."
                : " — wire up your steps on the canvas and run them."}
            </p>
            <div className="mt-8 w-full max-w-[360px] text-left">
              <div
                className="rounded-2xl p-6 flex flex-col items-start"
                style={{
                  background: "var(--orchestr-surface-card)",
                  border: "1px solid var(--orchestr-line)",
                }}
              >
                <div
                  className="w-9 h-9 rounded-lg flex items-center justify-center mb-4"
                  style={{
                    background: composerHere
                      ? "var(--orchestr-ai-tint)"
                      : "var(--orchestr-surface)",
                    color: composerHere
                      ? "var(--orchestr-ai)"
                      : "var(--orchestr-ink-muted)",
                  }}
                >
                  {composerHere ? <Plus size={17} /> : <Layers size={17} />}
                </div>
                <h4
                  className="text-[14px] font-semibold m-0 mb-1"
                  style={{ color: "var(--orchestr-ink)" }}
                >
                  {composerHere
                    ? "Describe it, we build it together"
                    : "Build it on the canvas"}
                </h4>
                <p
                  className="text-[12px] m-0 mb-5 leading-relaxed"
                  style={{ color: "var(--orchestr-ink-muted)" }}
                >
                  {composerHere ? (
                    <>
                      Tell the composer what you want in plain English — it drafts
                      the workflow on the canvas, asks when it needs something,
                      and tests it with you. Prefer to build by hand? Add steps
                      from the catalog right there.
                    </>
                  ) : (
                    <>
                      Add steps from the catalog, wire them together, and test the
                      workflow as you go.
                      {composer ? ` ${composerDisabledHint(composer, workspace)}.` : ""}
                    </>
                  )}
                </p>
                <Button
                  variant="ai"
                  className="mt-auto"
                  onClick={() => router.push("/workflows/compose")}
                >
                  <Plus size={14} />
                  New workflow
                </Button>
              </div>
            </div>
          </motion.div>
        )}

        {/* Populated dashboard */}
        {workflows.length > 0 && (
          <>
            {/* Stats */}
            <div className="grid grid-cols-2 lg:grid-cols-3 gap-3 mb-6">
              <StatTile
                label="Workflows"
                value={dashboardTotal || workflows.length}
                icon={<Layers size={15} />}
              />
              <StatTile
                label="Active"
                value={approx(stats.active)}
                icon={<Zap size={15} />}
              />
              <StatTile
                label="Steps"
                value={approx(stats.nodes)}
                icon={<Boxes size={15} />}
              />
            </div>

            {/* Toolbar */}
            <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
              <div className="relative w-full sm:w-[280px]">
                <Search
                  size={14}
                  className="absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                  style={{ color: "var(--orchestr-ink-subtle)" }}
                />
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search workflows…"
                  aria-label="Search workflows"
                  className="w-full h-9 rounded-[10px] pl-9 pr-3 text-[13px] outline-none transition-colors"
                  style={{
                    background: "var(--orchestr-surface-raised)",
                    border: "1px solid var(--orchestr-line)",
                    color: "var(--orchestr-ink)",
                  }}
                />
              </div>
              <ChipGroup
                kind="filter"
                label="Show workflows"
                chips={filterChips}
                value={filter}
                onChange={setFilter}
              />
            </div>

            {/* Grid */}
            {filtered.length === 0 && !dashboardHasMore ? (
              <div className="flex flex-col items-center py-16 gap-3">
                <p
                  className="text-sm m-0"
                  style={{ color: "var(--orchestr-ink-muted)" }}
                >
                  No workflows match
                  {query.trim() ? ` “${query.trim()}”` : " this filter"}.
                </p>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setQuery("");
                    setFilter("all");
                  }}
                >
                  Clear filters
                </Button>
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
                <AnimatePresence>
                  {filtered.map((wf, i) => (
                    <motion.div
                      key={wf.id}
                      initial={{ opacity: 0, y: 12 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0, scale: 0.96, transition: { duration: 0.1 } }}
                      transition={{ duration: 0.3, delay: Math.min(i, 8) * 0.04 }}
                    >
                      <WorkflowCard workflow={wf} />
                    </motion.div>
                  ))}
                </AnimatePresence>
              </div>
            )}

            {dashboardHasMore && (
              <RetryRegion
                error={!moreFailed ? null : searching ? "Couldn't look through the rest of your workflows." : "Couldn't load more workflows."}
                onRetry={loadMoreWorkflows}
                className="mt-8"
              >
                {searching ? (
                  <p role="status" className="text-sm m-0 text-center" style={{ color: "var(--orchestr-ink-muted)" }}>
                    Looking through all {dashboardTotal} workflows…
                  </p>
                ) : (
                  <div className="flex flex-col items-center gap-2">
                    <Button
                      variant="secondary"
                      onClick={loadMoreWorkflows}
                      pending={dashboardLoadingMore}
                    >
                      {dashboardLoadingMore ? "Loading…" : "Load more"}
                    </Button>
                    <span
                      className="text-xs"
                      style={{ color: "var(--orchestr-ink-subtle)" }}
                    >
                      Showing {workflows.length} of {dashboardTotal}
                    </span>
                  </div>
                )}
              </RetryRegion>
            )}
          </>
        )}
      </div>

      {(loaded || failed) && <TemplatesSection />}
    </div>
  );
}
