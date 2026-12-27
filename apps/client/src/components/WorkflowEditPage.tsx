"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { ArrowLeft, Check, GitBranch } from "lucide-react";
import InlineRename from "./InlineRename";
import * as api from "@/api/client";
import { useWorkflow, type SaveOutcome } from "@/store/useWorkflow";
import { Button } from "@/components/ui/button";
import { ResumeDraftModal } from "@/components/ResumeDraftModal";
import { BranchMovedDialog } from "@/components/BranchMovedDialog";
import { leaveFocusTo, takeFocusOver } from "@/lib/focusReturn";
import { useDocumentTitle } from "@/lib/useDocumentTitle";
import { useDraftAutosave } from "@/lib/useDraftAutosave";
import { useSessionUserId } from "@/lib/useSessionUserId";
import { draftsOfGoneBranches, dropDraft, dropDraftsOf, loadDrafts, withBase, type OrphanDraft, type StoredDraft } from "@/lib/drafts";
import { irContentKey } from "@/lib/irCompare";
import { sayBranchGone } from "@/lib/goneBranch";
import { timeAgo } from "@/lib/format";
import { toast } from "@/lib/toast";
import { useEditedVariables } from "@/lib/useEditedVariables";
import { useWarningCheck } from "@/lib/useWarningCheck";
import { useMissingToSave } from "@/lib/workflow-validation";
import { useComposerAvailable } from "@/lib/useComposerAvailable";
import { composerCovers } from "@/lib/composerCovers";
import { SaratiLoader } from "./SaratiLogo";
import ComposerCanvas from "./ComposerCanvas";
import MissingFields from "./MissingFields";
import { WarningsInHeader } from "./StepWarnings";
import PreviewPanel, { type CanvasHandle } from "./PreviewPanel";
import ExampleStrip from "@/components/ExampleStrip";
import SetupChecklist from "./SetupChecklist";

/** Standalone editor for a live workflow — loads a branch head, saves a new version, autosaves to a per-user draft. */
export default function WorkflowEditPage() {
  const params = useParams();
  const id = params.id ? String(params.id) : undefined;
  const router = useRouter();
  // Which branch this editor works on: loads its head, saves commits to it.
  const searchParams = useSearchParams();
  const branch = searchParams.get("branch") || "main";
  const onMain = branch === "main";
  // Continue-from-vN (?v=): opens THAT version's content; Save appends a new
  // head and the old version stays immutable history.
  const fromVersion = searchParams.get("v") ? Number(searchParams.get("v")) : undefined;
  // Flips once a save lands from a ?v=N entry — the canvas is the new head, so
  // framing, URL param and draft slot all switch to plain head editing.
  const [savedPastFromVersion, setSavedPastFromVersion] = useState(false);
  const editContextKey = `${id}|${branch}|${fromVersion ?? ""}`;
  const [lastContextKey, setLastContextKey] = useState(editContextKey);
  // What the canvas was opened on; a new object loads it again.
  const [opened, setOpened] = useState({ fromVersion });
  if (editContextKey !== lastContextKey) {
    setLastContextKey(editContextKey);
    // The save took ?v= out of the address itself, and the canvas is already what that address shows.
    const savedInPlace = savedPastFromVersion && lastContextKey.startsWith(editContextKey);
    if (!savedInPlace) {
      setOpened({ fromVersion });
      setSavedPastFromVersion(false);
    }
  }
  const effectiveFromVersion = savedPastFromVersion ? undefined : fromVersion;
  // A workflow just saved from a template opens with the steps left before it runs on its own.
  const [setupSlug, setSetupSlug] = useState(() => searchParams.get("setup"));
  // Branch drafts get their own slot — a shared slot would cross-apply a branch
  // edit onto main.
  const draftId = id
    ? `${onMain ? id : `${id}@${branch}`}${effectiveFromVersion ? `#v${effectiveFromVersion}` : ""}`
    : undefined;

  const loadForEdit = useWorkflow((s) => s.loadForEdit);
  const saveDeployedEdits = useWorkflow((s) => s.saveDeployedEdits);
  const resumeDraftIr = useWorkflow((s) => s.resumeDraftIr);
  const reset = useWorkflow((s) => s.reset);
  const workflowJson = useWorkflow((s) => s.workflowJson);
  const workflowName = useWorkflow((s) => s.workflowName);
  const liveVersion = useWorkflow((s) => s.editLiveVersion);
  const switchedOff = useWorkflow((s) => s.editSwitchedOff);
  const isExample = useWorkflow((s) => s.editIsExample);
  const dirty = useWorkflow((s) => s.dirty);
  const isLoading = useWorkflow((s) => s.isLoading);
  // Namespace drafts per user; the profile store isn't loaded on this route, so
  // use the always-available session id.
  const userId = useSessionUserId();

  // Track load outcome by id so the view state derives — it resets to "loading"
  // for free when the id changes.
  const [loadedId, setLoadedId] = useState<string | null>(null);
  const [failed, setFailed] = useState<{ id: string; gone: boolean; reason: string; retry: boolean } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [resumeDraft, setResumeDraft] = useState<StoredDraft | OrphanDraft | null>(null);
  // Collapsible, never unmounted: display-toggling keeps the composer's SSE
  // stream and thread alive.
  const [panelOpen, setPanelOpen] = useState(false);
  const state = failed?.id === id ? "error" : loadedId === id ? "ready" : "loading";
  // The store loads while it opens a workflow, too.
  const saving = isLoading && state === "ready";
  // The composer serves every canvas; an instance without one gets the classic surface, and while the probe is out we assume present.
  const composer = useComposerAvailable();
  const composerHere = state === "ready" && composer?.available !== false;
  useDocumentTitle("Edit", workflowName ?? undefined);

  // Read the user id through a ref so the async load decision below stays
  // current without re-triggering the load.
  const userIdRef = useRef(userId);
  useEffect(() => {
    userIdRef.current = userId;
  });

  useEffect(() => {
    if (!id) return;
    const openedVersion = opened.fromVersion;
    const draftKey = `${branch === "main" ? id : `${id}@${branch}`}${openedVersion ? `#v${openedVersion}` : ""}`;
    let active = true;
    // The list only says which branches there are and which are protected, so the editor opens without it.
    const listed = api.listBranches(id).then((res) => res.branches, () => null);
    void Promise.all([loadForEdit(id, branch, openedVersion), listed]).then(([opening, branches]) => {
      if (!active) return;
      if (branch !== "main" && branches && !branches.some((b) => b.name === branch)) {
        sayBranchGone(branch);
        router.replace(`/workflows/${id}/edit`);
        return;
      }
      const uid = userIdRef.current;
      if (opening.kind === "failed") {
        // Signed out or offline, the drafts stay: only those of a workflow nobody can open here again go.
        if (opening.gone) dropDraftsOf(uid, id);
        setFailed({ ...opening, id });
        return;
      }
      if (attempt > 0) leaveFocusTo();
      setFailed(null);
      setLoadedId(id);
      // The server refuses a commit to a protected branch; say so before the edit, not after it.
      useWorkflow.setState({ editBranchProtected: branches?.some((b) => b.name === branch && b.is_protected) ?? false });
      // A draft that changes nothing, on what is open or on what it was made on, is dropped silently.
      // The newest other one is asked about.
      const { workflowJson: canvas, baseVersionId: newestId } = useWorkflow.getState() as { workflowJson: Record<string, unknown>; baseVersionId: string };
      const orphans = draftKey === id && branches ? draftsOfGoneBranches(uid, id, branches.map((b) => b.name)) : [];
      const found = [...loadDrafts(uid, draftKey), ...orphans].sort((a, b) => b.savedAt.localeCompare(a.savedAt));
      const unsaved: StoredDraft[] = [];
      for (const stored of found) {
        const kept = withBase(stored, opening.versions, openedVersion ? canvas : undefined);
        // What a gone branch held is what main holds now, so there is nothing to merge with.
        if ("goneBranch" in stored && kept.base && irContentKey(kept.base.ir) === irContentKey(canvas)) {
          kept.base = { versionId: newestId, ir: canvas };
        }
        const changes = [canvas, kept.base?.ir].every((doc) => irContentKey(doc) !== irContentKey(kept.ir));
        if (changes) unsaved.push(kept);
        else dropDraft(uid, kept.key);
      }
      setResumeDraft(unsaved[0] ?? null);
    });
    // Clear the deployed-edit state on the way out so it can't leak into the
    // generate pipeline, which renders from the same store.
    return () => {
      active = false;
      reset();
    };
  }, [id, branch, opened, attempt, loadForEdit, reset, router]);

  const overview = `/workflows/${id}/overview${onMain ? "" : `?branch=${encodeURIComponent(branch)}`}`;

  // A stored draft is never written over before the person answers "Resume your draft?".
  const keepsDraft = dirty && state === "ready" && resumeDraft === null;
  const baseVersionId = useWorkflow((s) => s.baseVersionId);
  const baseline = useWorkflow((s) => s.lastGeneratedJson);
  const base = useMemo(
    () => (baseVersionId && baseline ? { versionId: baseVersionId, ir: baseline } : null),
    [baseVersionId, baseline],
  );
  const draft = useDraftAutosave({
    userId,
    workflowId: draftId ?? null,
    ir: workflowJson,
    name: workflowName ?? "",
    enabled: keepsDraft,
    base,
  });

  // Deploy gate: the same per-node required-field walk the compose page's
  // Create gate uses, so an incomplete node is caught here, not at run time.
  const missing = useMissingToSave(workflowJson);
  useWarningCheck(id ?? null, state === "ready" ? workflowJson : null);
  useEditedVariables(useWorkflow((s) => s.editOrgId));
  const canvas = useRef<CanvasHandle>(null);

  const branchProtected = useWorkflow((s) => s.editBranchProtected);
  const branchInText = onMain ? branch : `"${branch}"`;
  // An older version can be brought back as it is, even on a protected branch and with a field empty that is required by now.
  const olderVersion = useWorkflow((s) => s.editFromVersion);
  const asItIs = state === "ready" && !dirty && olderVersion !== null;
  const savable = dirty || asItIs;
  const saveBlocked = branchProtected && !asItIs ? `${branchInText} is protected — changes come in through a review` : null;

  // A save that found nothing new says so here, for as long as the canvas it judged stays on screen.
  const [unchanged, setUnchanged] = useState<{ text: string; doc: Record<string, unknown> | null } | null>(null);
  const noteUnchanged = (saved: SaveOutcome) => {
    if (saved.kind !== "unchanged") return;
    const text = saved.matches === null ? "Nothing to save" : `Already saved as v${saved.matches}`;
    setUnchanged({ text, doc: useWorkflow.getState().workflowJson });
  };

  const saveButton = useRef<HTMLButtonElement>(null);
  // Opened, or after the Retry that opened it.
  useEffect(() => takeFocusOver(saveButton.current), [loadedId]);

  /** The canvas is the branch's newest from here on, and the address says so. */
  const leaveOlderVersion = () => {
    if (!fromVersion) return;
    setSavedPastFromVersion(true);
    const query = onMain ? "" : `?branch=${encodeURIComponent(branch)}`;
    window.history.replaceState(null, "", `/workflows/${id}/edit${query}`);
  };

  const [commitMessage, setCommitMessage] = useState("");
  /** Nothing is unsaved any more: what was typed about it goes too. */
  const savedOrGone = () => {
    setCommitMessage("");
    leaveOlderVersion();
  };
  const handleSave = async () => {
    if (missing.length > 0 && !asItIs) {
      toast.error(
        "Some steps are missing required fields",
        "Fill the highlighted fields before saving a new version.",
      );
      return;
    }
    const saved = await saveDeployedEdits(commitMessage);
    if (saved.kind === "left") return;
    noteUnchanged(saved);
    // The editor stays on the canvas because a save is a checkpoint, not an exit. A refused one keeps the
    // message and the older version it was about.
    const held = saved.kind === "failed" || saved.kind === "moved";
    if (!held && !useWorkflow.getState().dirty) {
      savedOrGone();
    }
  };

  const handleResume = () => {
    if (!resumeDraft) return;
    resumeDraftIr(resumeDraft.ir, resumeDraft.base); // loads the draft IR, marks dirty
    draft.adopt(resumeDraft);
    setResumeDraft(null);
  };
  const handleStartFresh = () => {
    if (resumeDraft) dropDraft(userId, resumeDraft.key); // edit → the freshly-loaded head stays
    setResumeDraft(null);
  };

  const openStep = (nodeId: string) => {
    if (composerCovers()) setPanelOpen(false);
    canvas.current?.openStep(nodeId);
  };

  // Leaving never asks: flush the draft synchronously (the debounce may not have
  // fired) and confirm with a toast.
  const leaveFor = (href: string) => {
    if (keepsDraft && draft.flush()) toast.success("Draft saved");
    router.push(href);
  };

  return (
    <div
      className={`${composerHere ? "h-dvh" : "min-h-screen"} flex flex-col`}
      style={{ background: "var(--orchestr-surface)" }}
    >
      <header
        className="shrink-0 min-h-14 flex flex-wrap items-center gap-x-3 gap-y-2 px-6 py-2"
        style={{ borderBottom: "1px solid var(--orchestr-line)" }}
      >
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Back to workflow"
          title="Back to workflow"
          onClick={() => leaveFor(overview)}
        >
          <ArrowLeft size={15} />
        </Button>
        <div className="w-px h-5 shrink-0" style={{ background: "var(--orchestr-line)" }} />
        <div className="min-w-0 flex-1 basis-[200px]">
          <div className="flex items-center gap-2 min-w-0">
            <InlineRename
              workflowId={id}
              name={workflowName ?? "Edit workflow"}
              canRename={state === "ready"}
              onRenamed={(next) => {
                useWorkflow.setState({ workflowName: next });
                // Keep the doc's own name in sync so the next content save carries it.
                useWorkflow.getState().setWorkflowDocName(next);
              }}
            />
            {!onMain && (
              <span
                className="shrink-0 inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded"
                style={{ background: "var(--orchestr-accent-tint-strong)", color: "var(--orchestr-ink)" }}
                data-testid="editor-branch-chip"
              >
                <GitBranch size={10} />
                {branch}
              </span>
            )}
            {state === "ready" && switchedOff && (
              <span
                className="shrink-0 inline-flex items-center gap-1.5 text-[10px] font-semibold px-1.5 py-0.5 rounded"
                style={{ background: "var(--orchestr-accent-tint-strong)", color: "var(--orchestr-ink-muted)" }}
                title="Nothing starts this workflow until it is switched on, on its Overview page"
              >
                <span className="w-1.5 h-1.5 rounded-full" style={{ background: "var(--orchestr-ink-subtle)" }} aria-hidden />
                Off
              </span>
            )}
          </div>
          <p className="text-[11px] m-0 leading-tight truncate" style={{ color: "var(--orchestr-ink-subtle)" }}>
            {state !== "ready"
              ? ""
              : branchProtected
              ? asItIs
                ? `${branchInText} is protected · v${olderVersion} can be saved as the newest, unchanged`
                : `${branchInText} is protected · start a branch and open a review to change it`
              : olderVersion
              ? `Continuing from v${olderVersion} · Save creates a new version, v${olderVersion} stays as it was`
              : !onMain
              ? `Editing branch ${branchInText} · what you save stays on this branch, and what is live doesn't change`
              : liveVersion === null
              ? "Editing a draft · saving makes a new version, which runs on its own once published"
              : switchedOff
              ? `Editing main · v${liveVersion} comes back when the workflow is switched on, on the Overview page`
              : `Editing main · v${liveVersion} stays live until a newer version is published on the Overview page`}
          </p>
        </div>
        <div className="ml-auto min-w-0 flex flex-wrap items-center justify-end gap-x-2.5 gap-y-2">
          {dirty && (
            <span className="text-[11px] flex items-center gap-1.5 shrink-0" style={{ color: "var(--orchestr-warning)" }}>
              <span className="w-1.5 h-1.5 rounded-full" style={{ background: "var(--orchestr-warning)" }} />
              Unsaved changes
            </span>
          )}
          {!dirty && unchanged && unchanged.doc === workflowJson && (
            <span role="status" className="text-[11px] shrink-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
              {unchanged.text}
            </span>
          )}
          {savable && (
            <input
              value={commitMessage}
              onChange={(e) => setCommitMessage(e.target.value)}
              placeholder="What changed? (optional)"
              aria-label="Version comment"
              className="h-8 min-w-0 flex-1 basis-[150px] sm:flex-none sm:w-[220px] px-2.5 rounded-lg text-[12px] outline-none"
              style={{
                background: "var(--orchestr-surface-card)",
                border: "1px solid var(--orchestr-line)",
                color: "var(--orchestr-ink)",
              }}
            />
          )}
          {dirty && missing.length > 0 && !branchProtected ? (
            <MissingFields missing={missing} onOpen={openStep} />
          ) : (
            state === "ready" && <WarningsInHeader onOpen={openStep} />
          )}
          <Button
            ref={saveButton}
            size="sm"
            onClick={handleSave}
            disabled={!asItIs && (!dirty || missing.length > 0 || branchProtected)}
            focusableWhenDisabled
            pending={saving}
            title={saveBlocked ?? undefined}
          >
            {saving ? (
              <>
                <span aria-hidden className="inline-flex">
                  <SaratiLoader size={13} />
                </span>{" "}
                Saving…
              </>
            ) : (
              <>
                <Check size={13} />{" "}
                {asItIs ? `Save v${olderVersion} as the newest` : !onMain ? `Save to ${branch}` : "Save new version"}
              </>
            )}
          </Button>
        </div>
      </header>

      {state === "ready" && onMain && setupSlug && id && (
        <SetupChecklist
          workflowId={id}
          slug={setupSlug}
          onDismiss={() => {
            setSetupSlug(null);
            window.history.replaceState(null, "", `/workflows/${id}/edit`);
          }}
        />
      )}

      {state === "ready" && isExample && onMain && !effectiveFromVersion && id && (
        <ExampleStrip
          workflowId={id}
          className="px-6 border-b"
          onReview={(reviewId) => leaveFor(`/workflows/${id}/overview?review=${reviewId}`)}
        />
      )}

      {/* Body — composer-first when the composer serves this canvas, the classic editor otherwise. */}
      {composerHere && workflowJson ? (
        <ComposerCanvas open={panelOpen} onOpenChange={setPanelOpen} workflowId={id} saveBlocked={saveBlocked}>
          <PreviewPanel ref={canvas} bare />
        </ComposerCanvas>
      ) : (
        <main className="flex-1 min-h-0 w-full max-w-[1400px] mx-auto px-6 py-5 flex flex-col gap-3">
          {state === "loading" && (
            <div className="flex-1 flex flex-col items-center justify-center gap-3">
              <SaratiLoader size={40} />
              <p className="text-[12.5px] m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
                Opening the editor…
              </p>
            </div>
          )}
          {state === "error" && failed && (
            <div className="flex-1 flex flex-col items-center justify-center gap-3">
              <div role="alert" className="text-center">
                <p className="text-[13px] m-0" style={{ color: "var(--orchestr-ink)" }}>
                  {failed.gone ? "Workflow not found" : "Couldn't open this workflow for editing"}
                </p>
                <p className="text-[12px] m-0 mt-1" style={{ color: "var(--orchestr-ink-muted)" }}>
                  {failed.reason}
                </p>
              </div>
              <div className="flex gap-2">
                {failed.retry && (
                  <Button variant="secondary" size="sm" pending={isLoading} onClick={() => setAttempt((n) => n + 1)}>
                    Retry
                  </Button>
                )}
                <Button variant="secondary" size="sm" onClick={() => router.push(failed.gone ? "/" : overview)}>
                  {failed.gone ? "All workflows" : "Back to overview"}
                </Button>
              </div>
            </div>
          )}
          {state === "ready" && workflowJson && (
            <div className="flex-1 min-h-0">
              <PreviewPanel ref={canvas} />
            </div>
          )}
        </main>
      )}

      {state === "ready" && resumeDraft && (
        <ResumeDraftModal
          title="Resume your draft?"
          message={
            "goneBranch" in resumeDraft
              ? `You have unsaved edits from ${timeAgo(resumeDraft.savedAt)}, made on “${resumeDraft.goneBranch}”, which is gone. ${branchProtected ? "Main is protected, so you can open them there but not save them." : "Continue them on main, or start fresh from main's saved version."}`
              : `You have unsaved edits from ${timeAgo(resumeDraft.savedAt)}. Start fresh deletes them and opens the saved version.`
          }
          onContinue={handleResume}
          onStartFresh={handleStartFresh}
        />
      )}

      {/* Optimistic-concurrency guard: a 409 from either save path surfaces the same rebase/discard dialog. */}
      <BranchMovedDialog
        message={commitMessage}
        onResolved={(saved) => {
          if (saved) noteUnchanged(saved);
          if (!useWorkflow.getState().dirty) savedOrGone();
        }}
      />
    </div>
  );
}
