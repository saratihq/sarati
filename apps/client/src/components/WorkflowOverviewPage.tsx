"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { GitCompare, History, Rocket, Settings } from "lucide-react";
import {
  getWorkflow,
  listBranches,
  listTriggerActivations,
  type TriggerActivationHealth,
  type WorkflowSwitchView,
} from "@/api/client";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/term";
import { useNewKey } from "@/store/useNewKeys";
import { canMoveEnvPointers, ENV_POINTER_GATE, useOrgs } from "@/store/useOrgs";
import { sayBranchGone } from "@/lib/goneBranch";
import { hasUnpublishedVersion, type ReleaseState } from "@/lib/release";
import { useDocumentTitle } from "@/lib/useDocumentTitle";
import { useKeepFocus } from "@/lib/useKeepFocus";
import { useWorkflowContext } from "./WorkflowDetail";
import ActivityFeed from "./ActivityFeed";
import BranchSelector from "./BranchSelector";
import ConnectionHealthBanner from "./ConnectionHealthBanner";
import EnvironmentsRail from "./EnvironmentsRail";
import ExampleStrip from "./ExampleStrip";
import PublishDialog from "./PublishDialog";
import TriggerActivationCard from "./TriggerActivationCard";
import WorkflowSwitch from "./WorkflowSwitch";

// The live pointer is prod's (service PROD_ENV); `live_version` mirrors that entry.
const PROD_ENVIRONMENT = "production";

// One-page workflow overview — activity feed for the selected branch on the
// left, deployments rail on the right.
export default function WorkflowOverviewPage() {
  const { workflowId, workflowName } = useWorkflowContext();
  useDocumentTitle("Overview", workflowName);
  const page = useRef<HTMLDivElement>(null);
  useKeepFocus(page);

  // ?branch= keeps the view linkable across the workflow sub-pages; ?review=
  // and ?v= are deep links consumed once for scrolling.
  const searchParams = useSearchParams();
  const pathname = usePathname();
  const router = useRouter();
  const [branch, setBranch] = useState(
    () => searchParams.get("branch") || "main",
  );
  // Captured once on mount (lazy initializers) — later URL writes don't re-arm them.
  const [initialReviewId] = useState<string | null>(() =>
    searchParams.get("review"),
  );
  const [initialVersion] = useState<number | null>(() =>
    searchParams.get("v") ? Number(searchParams.get("v")) : null,
  );

  // Bumped after any mutation so the feed and the environments rail refetch.
  const [refreshKey, setRefreshKey] = useState(0);
  const [retries, setRetries] = useState(0);
  const retry = useCallback(() => setRetries((n) => n + 1), []);
  useNewKey(retry);
  const [tests, setTests] = useState(0);
  const handleChanged = useCallback(() => setRefreshKey((k) => k + 1), []);

  // A completed merge lands the view on the target branch — the merged-away
  // source is a stale ?branch= context, as is any branch that is gone.
  const handleMerged = useCallback((target: string) => {
    setBranch(target);
    setRefreshKey((k) => k + 1);
  }, []);

  const handleBranchGone = useCallback(
    (gone: string) => {
      sayBranchGone(gone);
      handleMerged("main");
    },
    [handleMerged],
  );

  // Save ≠ Live: what production runs against main's head, which the Publish affordance keys off.
  const [release, setRelease] = useState<ReleaseState | null>(null);
  const [switched, setSwitched] = useState<WorkflowSwitchView | null>(null);
  const [isExample, setIsExample] = useState(false);
  // The displayed version's step nodes, for the connection-health banner.
  const [docNodes, setDocNodes] = useState<Record<string, unknown>[] | null>(
    null,
  );
  // Runtime health of the canvas-trigger activations — so the card
  // can show a live-but-failing trigger, not just publish state.
  const [triggerHealth, setTriggerHealth] = useState<
    TriggerActivationHealth[] | null
  >(null);
  const [publishOpen, setPublishOpen] = useState(false);
  // Render-phase reset on workflow switch, so a stale "Publish" never flashes
  // for the next workflow before its fetch lands.
  const [lastReleaseWf, setLastReleaseWf] = useState(workflowId);
  if (workflowId !== lastReleaseWf) {
    setLastReleaseWf(workflowId);
    setRelease(null);
    setSwitched(null);
    setIsExample(false);
    setDocNodes(null);
    setTriggerHealth(null);
  }
  useEffect(() => {
    let cancelled = false;
    Promise.all([
      getWorkflow(workflowId),
      // Only the release diff needs the head's id, so a failure here degrades that, not the page.
      listBranches(workflowId).catch(() => null),
    ])
      .then(([wf, branchList]) => {
        if (cancelled) return;
        setRelease({
          live: wf.live_version ?? null,
          liveId:
            wf.env_pointers?.find((p) => p.environment === PROD_ENVIRONMENT)
              ?.version_id ?? null,
          latest: wf.latest_version ?? 0,
          latestId:
            branchList?.branches.find((b) => b.is_default)?.head_version_id ??
            null,
        });
        setSwitched({
          off_since: wf.off_since ?? null,
          off_by: wf.off_by ?? null,
          off_made_by: wf.off_made_by ?? null,
          can_switch: wf.can_switch ?? false,
        });
        setIsExample(wf.source === "example");
        setDocNodes(Array.isArray(wf.nodes) ? wf.nodes : null);
      })
      .catch(() => {
        if (cancelled) return;
        setRelease(null);
        setSwitched(null);
        setDocNodes(null);
      });
    return () => {
      cancelled = true;
    };
  }, [workflowId, refreshKey, retries]);

  // Independent of the workflow fetch so a failure here leaves the page intact.
  useEffect(() => {
    let cancelled = false;
    listTriggerActivations(workflowId)
      .then((res) => {
        if (!cancelled) setTriggerHealth(res.activations);
      })
      .catch(() => {
        if (!cancelled) setTriggerHealth(null);
      });
    return () => {
      cancelled = true;
    };
  }, [workflowId, refreshKey, retries]);

  const hasUnpublished = hasUnpublishedVersion(release);
  const off = Boolean(switched?.off_since);
  // What is published is always main's, whichever branch the page shows.
  const publishLabel = `Publish ${branch === "main" ? "" : "main "}v${release?.latest}`;

  // Prod-publish gate: a plain member of a non-personal org can't
  // move the live pointer — the service 403s Publish, so disable it with a why.
  const canPublish = useOrgs(canMoveEnvPointers);

  // router.replace keeps branch switching out of the history stack; `main` is
  // the default, so it stays out of the URL.
  useEffect(() => {
    const next = new URLSearchParams(searchParams.toString());
    if (branch === "main") next.delete("branch");
    else next.set("branch", branch);
    const qs = next.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- searchParams/pathname read for the current snapshot only; branch drives the write
  }, [branch, router, pathname]);

  return (
    <div ref={page}>
      {isExample && (
        <div className="sticky top-0 z-20 -mt-2 mb-4 py-2 empty:hidden" style={{ background: "var(--orchestr-surface)" }}>
          <ExampleStrip workflowId={workflowId} refreshKey={refreshKey + tests} className="px-4 border rounded-xl" />
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2 sm:gap-3 mb-6">
        <h2 className="text-[18px] font-semibold text-[color:var(--orchestr-ink)] m-0">
          Overview
        </h2>
        <BranchSelector
          workflowId={workflowId}
          currentBranch={branch}
          onBranchChange={setBranch}
          onBranchesChanged={handleChanged}
          refreshKey={refreshKey}
        />
        <div className="contents sm:ml-auto sm:flex sm:items-center sm:gap-2">
          {hasUnpublished &&
            release &&
            (canPublish ? (
              <Button
                variant="success"
                size="sm"
                onClick={() => setPublishOpen(true)}
                title={`v${release.latest} is ready — publish it to make it live`}
              >
                <Rocket size={13} />
                {publishLabel}
              </Button>
            ) : (
              <Tooltip content={ENV_POINTER_GATE.publish}>
                <Button variant="success" size="sm" disabled>
                  <Rocket size={13} />
                  {publishLabel}
                </Button>
              </Tooltip>
            ))}
          <Button variant="secondary" size="sm" asChild>
            <Link
              href={`/workflows/${workflowId}/compare?branch=${encodeURIComponent(branch)}`}
            >
              <GitCompare size={13} />
              Compare
            </Link>
          </Button>
          <Button variant="secondary" size="sm" asChild>
            <Link href={`/workflows/${workflowId}/runs`}>
              <History size={13} />
              Runs
            </Link>
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            asChild
            aria-label="Workflow settings"
          >
            <Link href={`/workflows/${workflowId}/settings`}>
              <Settings size={16} />
            </Link>
          </Button>
          {switched?.can_switch && (
            <span className="ml-auto sm:ml-1">
              <WorkflowSwitch
                key={workflowId}
                workflowId={workflowId}
                workflowName={workflowName}
                offSince={switched.off_since}
                allowed={canPublish}
                onTurned={(view) => {
                  setSwitched(view);
                  handleChanged();
                }}
              />
            </span>
          )}
        </div>
      </div>

      {/* Heads-up when a step references a broken/expired connection, before a run fails on it. */}
      <ConnectionHealthBanner nodes={docNodes} />

      {/* Two columns: activity feed | environments rail — min widths keep the rail from crushing. */}
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(340px,62fr)_minmax(240px,38fr)] gap-6 items-start">
        <ActivityFeed
          workflowId={workflowId}
          branch={branch}
          refreshKey={refreshKey}
          off={off}
          onChanged={handleChanged}
          onMerged={handleMerged}
          onBranchGone={handleBranchGone}
          onTested={() => setTests((n) => n + 1)}
          initialReviewId={initialReviewId}
          initialVersion={initialVersion}
        />
        <div className="flex flex-col gap-6">
          <EnvironmentsRail
            workflowId={workflowId}
            refreshKey={refreshKey}
            off={off}
            onRetry={retry}
            onRequestPublish={() => setPublishOpen(true)}
            canPublish={canPublish}
          />
          <TriggerActivationCard
            workflowId={workflowId}
            nodes={docNodes}
            liveVersion={release?.live ?? null}
            hasUnpublished={hasUnpublished}
            switched={switched}
            health={triggerHealth}
            canPublish={canPublish}
          />
        </div>
      </div>

      {publishOpen && hasUnpublished && release && (
        <PublishDialog
          workflowId={workflowId}
          liveVersion={release.live}
          liveVersionId={release.liveId}
          latestVersion={release.latest}
          latestVersionId={release.latestId}
          off={off}
          onClose={() => setPublishOpen(false)}
          onPublished={() => {
            setPublishOpen(false);
            handleChanged();
          }}
        />
      )}
    </div>
  );
}
