"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { motion, AnimatePresence } from "framer-motion";
import { Plus, Search } from "lucide-react";
import type { WorkflowSummary } from "@/api/client";
import { useWorkflow } from "@/store/useWorkflow";
import { useNodeIcons } from "@/store/useNodeIcons";
import { useWorkspace } from "@/store/useOrgs";
import WorkflowCard from "@/components/WorkflowCard";
import DraftLines from "@/components/DraftLines";
import TemplateLines, { useTemplateLines } from "@/components/TemplateLines";
import { SaratiLoader } from "@/components/SaratiLogo";
import { Button } from "@/components/ui/button";
import { ChipGroup, type Chip } from "@/components/ui/chip-group";
import { InlineError } from "@/components/ui/inline-error";
import { RetryRegion } from "@/components/ui/retry-region";
import { nameOfDraft } from "@/lib/drafts";
import { useDocumentTitle } from "@/lib/useDocumentTitle";
import { useNewWorkflowDrafts } from "@/lib/useNewWorkflowDrafts";
import { useRetryHandBack } from "@/lib/useRetryHandBack";

type Filter = "all" | "active" | "off" | "not_live";

/** What a workflow counts as, the same as its card says; one in trouble is active. */
function standingOf({ active, off_since }: WorkflowSummary): Exclude<Filter, "all"> {
  if (off_since) return "off";
  return active ? "active" : "not_live";
}

/** A workspace with no workflow yet: New workflow, and below it what else there is to go on with, a draft before any template. */
function FirstWorkflow({
  title,
  onNew,
  drafts,
}: {
  title: ReactNode;
  onNew: () => void;
  drafts: ReturnType<typeof useNewWorkflowDrafts>;
}) {
  const newButton = useRef<HTMLButtonElement>(null);
  const hasDraft = drafts.drafts.length > 0;
  const templates = useTemplateLines(!hasDraft);
  return (
    <div className="flex flex-col items-center pt-[14vh] pb-20">
      <h2 className="text-[22px] font-semibold m-0 text-center" style={{ color: "var(--orchestr-ink)" }}>
        {title}
      </h2>
      <Button ref={newButton} variant="ai" className="mt-5" onClick={onNew}>
        <Plus size={14} />
        New workflow
      </Button>
      <div className="mt-9 max-w-full">
        {hasDraft ? (
          <>
            <p className="text-[12.5px] m-0 mb-1.5" style={{ color: "var(--orchestr-ink-subtle)" }}>
              or continue
            </p>
            <DraftLines drafts={drafts.drafts} onRemove={drafts.remove} returnFocusTo={() => newButton.current} />
          </>
        ) : (
          <TemplateLines templates={templates} />
        )}
      </div>
    </div>
  );
}

const SEARCH_FROM = 7;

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
  const drafts = useNewWorkflowDrafts();

  const router = useRouter();
  const newWorkflow = () => router.push("/workflows/compose");
  const newButton = useRef<HTMLButtonElement>(null);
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

  const sought = query.trim().toLowerCase();
  const searching = filter !== "all" || sought !== "";
  const filtered = useMemo(() => {
    let list = workflows;
    if (filter !== "all") list = list.filter((w) => standingOf(w) === filter);
    if (sought) list = list.filter((w) => w.name.toLowerCase().includes(sought));
    return list;
  }, [workflows, filter, sought]);
  // With a few there is nothing to look for; a search under way stays, so it can be cleared.
  const offersSearch = dashboardTotal >= SEARCH_FROM || searching;

  // A draft is neither live nor switched off.
  const foundDrafts =
    filter === "active" || filter === "off" ? [] : drafts.drafts.filter((draft) => nameOfDraft(draft).toLowerCase().includes(sought));

  // Only the loaded pages can be searched here, so a search brings the rest before it says what there is.
  useEffect(() => {
    if (searching && dashboardHasMore && !dashboardLoadingMore && !moreFailed) void loadMoreWorkflows();
  }, [searching, dashboardHasMore, dashboardLoadingMore, moreFailed, loadMoreWorkflows]);

  const filterChips: Chip<Filter>[] = [
    { value: "all", label: "All" },
    { value: "active", label: "Active" },
    { value: "off", label: "Off" },
    { value: "not_live", label: "Not live yet" },
  ];

  if (loaded && !failed && workflows.length === 0) {
    return (
      <div ref={list} role="group" aria-label="Your workflows" className="max-w-[1200px] mx-auto px-6 rounded-xl">
        <FirstWorkflow
          title={workspace.kind === "team" ? `Build the first workflow${workspace.name ? ` in ${workspace.name}` : ""}` : "Build your first workflow"}
          onNew={newWorkflow}
          drafts={drafts}
        />
      </div>
    );
  }

  const draftLines = foundDrafts.length > 0 && (
    <div className="mb-4">
      <DraftLines drafts={foundDrafts} onRemove={drafts.remove} returnFocusTo={() => newButton.current} />
    </div>
  );

  return (
    <div className="max-w-[1200px] mx-auto py-8 px-6">
      {/* Header */}
      <div className="flex items-center justify-between gap-3 mb-6">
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
        {(workflows.length > 0 || failed) && (
          <Button ref={newButton} variant="ai" className="shrink-0" onClick={newWorkflow}>
            <Plus size={14} />
            New workflow
          </Button>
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

        {workflows.length === 0 && failed && draftLines}

        {/* Populated dashboard */}
        {workflows.length > 0 && (
          <>
            {/* Toolbar */}
            {offersSearch && (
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
            )}

            {draftLines}

            {/* Grid */}
            {filtered.length === 0 && foundDrafts.length === 0 && !dashboardHasMore ? (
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
    </div>
  );
}
