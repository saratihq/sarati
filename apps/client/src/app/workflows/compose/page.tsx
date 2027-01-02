"use client";

import { Suspense, useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { ArrowLeft, Rocket } from "lucide-react";
import { useComposer } from "@/store/useComposer";
import { blankWorkflow, useWorkflow } from "@/store/useWorkflow";
import { adoptSessionForWorkflow } from "@/store/useComposer";
import { Button } from "@/components/ui/button";
import ComposerCanvas from "@/components/ComposerCanvas";
import InlineRename from "@/components/InlineRename";
import MissingFields from "@/components/MissingFields";
import { WarningsInHeader } from "@/components/StepWarnings";
import PreviewPanel, { type CanvasHandle } from "@/components/PreviewPanel";
import TemplateLines, { useTemplateLines } from "@/components/TemplateLines";
import { leaveFocusTo } from "@/lib/focusReturn";
import { useDocumentTitle } from "@/lib/useDocumentTitle";
import { useRetryHandBack } from "@/lib/useRetryHandBack";
import { useDraftAutosave } from "@/lib/useDraftAutosave";
import { useSessionUserId } from "@/lib/useSessionUserId";
import { chatOfDraft, draftIdOf, draftToOpen, nameOfDraft, newWorkflowDrafts } from "@/lib/drafts";
import { isUntitled, numbered, UNTITLED_WORKFLOW } from "@/lib/workflowNames";
import { newId } from "@/lib/newId";
import { toast } from "@/lib/toast";
import { useEditedVariables } from "@/lib/useEditedVariables";
import { useWarningCheck } from "@/lib/useWarningCheck";
import { hasStepBeyondTrigger, useMissingToSave } from "@/lib/workflow-validation";
import { useComposerAvailable } from "@/lib/useComposerAvailable";
import { actsAsOwner, useOrgs, useWorkspace, type Workspace } from "@/store/useOrgs";
import { useRunAsksFor } from "@/store/useTemplate";
import { composerCovers } from "@/lib/composerCovers";
import { irContentKey } from "@/lib/irCompare";
import { ApiError } from "@/api/client";
import { getExample, getTemplate, saveExample } from "@/api/templates";
import { EXAMPLE_SLUG } from "@/lib/example";
import { SaratiLoader } from "@/components/SaratiLogo";
import { InlineError } from "@/components/ui/inline-error";

/**
 * Composer-first new workflow: the conversation IS the builder, and the composer's own save creates the workflow.
 *
 * This is also the ONLY route that creates a workflow, so an instance without the composer must still
 * land here — it drops the panel and leaves the canvas, which is already a full manual editor.
 */
export default function ComposeNewWorkflowPage() {
  return (
    <Suspense fallback={null}>
      <NewWorkflowOfAddress />
    </Suspense>
  );
}

/** Every new workflow has an id, which its address keeps: Back and a reload find its draft and its chat again, and an address without one opens another workflow. */
function NewWorkflowOfAddress() {
  const params = useSearchParams();
  const named = params.get("draft");
  const [made, setMade] = useState(newId);
  // The address took the one made here, so the next without one gets another.
  if (named === made) setMade(newId());
  // A copy of a draft goes on as a draft of its own.
  const copy = params.get("copy");
  const id = copy ? made : (named ?? made);
  return <ComposeNewWorkflow key={id} draftId={id} copy={copy} templateInAddress={params.get("template")} />;
}

const addressOf = (draftId: string, template: string | null) =>
  `/workflows/compose?${new URLSearchParams({ ...(template ? { template } : {}), draft: draftId })}`;

/** `mayPublish` is null until it is known. */
function whatFirstSaveDoes(mayPublish: boolean | null): string {
  if (mayPublish === null) return "Save creates its first version";
  return mayPublish
    ? "the first Save puts it live, later ones wait until you publish"
    : "what you save isn't live until an owner or admin publishes it";
}

// The line under the name: what is on the canvas, and what Save makes of it; in a team also where that is, as a draft can have been begun elsewhere.
function headline(fromTemplate: string | null, untouchedExample: boolean, mayPublish: boolean | null, workspace: Workspace): string {
  if (untouchedExample) return "Example · not saved";
  const team = workspace.kind === "team" ? workspace.name : null;
  if (!fromTemplate) return `New workflow${team ? ` in ${team}` : ""} · ${whatFirstSaveDoes(mayPublish)}`;
  return `From a template · not saved. ${team ? `Saving puts it in ${team}, not live.` : "Saving doesn't put it live."}`;
}

type TemplateLoad =
  | { state: "loading" }
  | { state: "failed"; message: string; missing: boolean }
  /** The example, saved before: theirs, as they left it. */
  | { state: "theirs"; workflowId: string }
  | { state: "ready"; ir: Record<string, unknown> };

function ComposeNewWorkflow({ draftId, copy, templateInAddress }: { draftId: string; copy: string | null; templateInAddress: string | null }) {
  const router = useRouter();
  const userId = useSessionUserId();
  // The draft this address names, as it was when it opened, and what the others are called.
  const [{ kept, taken }] = useState(() => {
    const kept = draftToOpen(userId, draftId, copy);
    const others = newWorkflowDrafts(userId).filter((d) => d.key !== kept?.key && draftIdOf(d) !== draftId);
    return { kept, taken: others.map(nameOfDraft) };
  });
  const [blank] = useState(() => blankWorkflow(numbered(UNTITLED_WORKFLOW, taken)));
  // The template to open; its draft, once there is one, is opened in its place.
  const [templateSlug, setTemplateSlug] = useState(kept ? null : templateInAddress);
  const isExample = templateSlug === EXAMPLE_SLUG;
  const [template, setTemplate] = useState<TemplateLoad>({ state: "loading" });
  const [savingExample, setSavingExample] = useState(false);
  const canvasArea = useRef<HTMLElement>(null);
  const templateHandBack = useRetryHandBack(template.state !== "failed" || template.missing, () => canvasArea.current);
  const startScratch = useWorkflow((s) => s.startScratch);
  const startFromTemplate = useWorkflow((s) => s.startFromTemplate);
  // What the canvas holds now: a template's draft saves as one, whatever the address says.
  const fromTemplate = useWorkflow((s) => s.templateSlug);
  const setWorkflowDocName = useWorkflow((s) => s.setWorkflowDocName);
  const reset = useWorkflow((s) => s.reset);
  const workflowJson = useWorkflow((s) => s.workflowJson);
  const createdId = useWorkflow((s) => s.workflowId);
  const deploy = useWorkflow((s) => s.deploy);
  const dirty = useWorkflow((s) => s.dirty);
  const isLoading = useWorkflow((s) => s.isLoading);
  const error = useWorkflow((s) => s.error);
  const streaming = useComposer((s) => s.streaming);
  const hasChat = useComposer((s) => s.thread.length > 0);
  const suggestedName = useComposer((s) => s.suggestedName);
  useDocumentTitle("New workflow");

  const [name, setName] = useState(kept?.name ?? "");
  // A person's own rename is final: the composer may re-plan, but it never renames over them, nor over the name a draft was left with.
  const renamedByHand = useRef(kept !== null && !isUntitled(nameOfDraft(kept)));
  // Over the canvas it would hide the template that was picked, or the steps you come back to.
  const [panelOpen, setPanelOpen] = useState(() => (!templateSlug && !hasStepBeyondTrigger(kept?.ir ?? null)) || !composerCovers());
  // Assume present while the probe is out: this page opens with the panel expanded, and flashing it
  // shut on every normal install is worse than the brief opener on one that has no composer.
  const composer = useComposerAvailable();
  const composerHere = composer?.available !== false;
  const startBlank = () => startScratch({ name: String(blank.name), draftId });
  const openCanvas = useEffectEvent(() => {
    if (kept) startFromTemplate(kept.ir, kept.template ?? null, draftId);
    else if (!templateSlug) startBlank();
  });
  useEffect(() => {
    openCanvas();
    return () => reset();
  }, [reset]);
  const address = addressOf(draftId, templateInAddress);
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get("draft") === draftId) return;
    // On a page load, Next follows the address only once its own effects ran, after this one.
    const settled = setTimeout(() => window.history.replaceState(null, "", address));
    return () => clearTimeout(settled);
  }, [draftId, address]);
  const seeded = workflowJson !== null;

  const loadTemplate = useCallback(async () => {
    if (!templateSlug) return;
    try {
      if (templateSlug !== EXAMPLE_SLUG) {
        const { workflow } = await getTemplate(templateSlug);
        return setTemplate({ state: "ready", ir: { ...workflow, name: numbered(String(workflow.name), taken) } });
      }
      const { workflow, workflow_id } = await getExample();
      setTemplate(workflow_id ? { state: "theirs", workflowId: workflow_id } : { state: "ready", ir: workflow });
    } catch (e) {
      setTemplate(templateLoadFailure(e));
    }
  }, [templateSlug, taken]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- loadTemplate() sets state only once it answers
    void loadTemplate();
  }, [loadTemplate]);

  const theirExample = templateSlug && template.state === "theirs" ? template.workflowId : null;
  useEffect(() => {
    if (theirExample) router.replace(editorUrl(theirExample, null));
  }, [theirExample, router]);

  // The composer names the plan it just described, so a save never files it as "Untitled workflow"; a template has its own name.
  const takePlanName = useEffectEvent((planName: string) => {
    if (!renamedByHand.current && !createdId && !templateSlug && !fromTemplate) setName(numbered(planName.trim(), taken));
  });
  useEffect(() => {
    if (suggestedName) takePlanName(suggestedName);
  }, [suggestedName]);

  // Every op_applied replaces the canvas document with the agent's, which carries the seeded name —
  // so the chosen name is re-asserted onto it rather than set once.
  const docName = typeof workflowJson?.name === "string" ? workflowJson.name : "";
  useEffect(() => {
    if (!seeded || !name || docName === name) return;
    setWorkflowDocName(name);
  }, [seeded, name, docName, setWorkflowDocName]);

  // Who saves decides whether the first save goes live, and nothing else on this page asks for the workspaces.
  const mayPublish = useOrgs(actsAsOwner);
  const workspace = useWorkspace();
  useEffect(() => void useOrgs.getState().fetchOrgs(), []);

  const hasSteps = hasStepBeyondTrigger(workflowJson);
  // The create gate: nothing incomplete deploys straight to LIVE.
  const missing = useMissingToSave(workflowJson);
  const askedByRun = useRunAsksFor(missing);
  useWarningCheck(createdId, hasSteps ? workflowJson : null);
  // A new workflow is made in the active workspace.
  useEditedVariables(undefined);
  const canvas = useRef<CanvasHandle>(null);
  // Once the agent's save created the workflow, Save MUST disarm — clicking again would duplicate it.
  const canCreate = !isLoading && !streaming && hasSteps && missing.length === 0 && !createdId;

  const templateIr = templateSlug && template.state === "ready" ? template.ir : null;
  useEffect(() => {
    if (!templateIr || useWorkflow.getState().workflowJson) return;
    // Unlike a template's draft, the example saves as any new workflow does.
    startFromTemplate(templateIr, templateSlug === EXAMPLE_SLUG ? null : templateSlug, draftId);
  }, [templateSlug, templateIr, startFromTemplate, draftId]);

  // An untouched template is no draft, nor is an empty canvas nobody has talked about.
  const edited = seeded && irContentKey(workflowJson) !== irContentKey(templateIr ?? blank);
  const untouchedExample = isExample && templateIr !== null && !edited;
  // Once the workflow exists, what was edited since it was sent is a draft of that workflow.
  const keepsDraft = createdId ? dirty : kept !== null || edited || hasChat;
  const draft = useDraftAutosave({
    userId,
    workflowId: createdId,
    ir: workflowJson,
    name,
    enabled: keepsDraft,
    id: createdId ? undefined : draftId,
    template: fromTemplate,
  });
  const goOnFrom = useEffectEvent(() => {
    if (kept) draft.adopt({ ...kept, id: draftId });
  });
  useEffect(() => goOnFrom(), []);

  const untouched = seeded && !templateSlug && !keepsDraft && !createdId;
  const templates = useTemplateLines(untouched);
  const instead = useMemo(
    () => (untouched && templates.length > 0 ? <TemplateLines templates={templates} /> : undefined),
    [untouched, templates],
  );

  // Follow a composer-driven save to the editor, where it reattaches. A manual Save navigates itself,
  // so the ref keeps this effect from racing it.
  const manualNav = useRef(false);
  useEffect(() => {
    if (createdId && !streaming && !manualNav.current) {
      router.replace(editorUrl(createdId, useWorkflow.getState().templateSlug));
    }
  }, [createdId, streaming, router]);

  const openStep = (nodeId: string) => {
    if (composerCovers()) setPanelOpen(false);
    canvas.current?.openStep(nodeId);
  };

  const onPage = useRef(false);
  useEffect(() => {
    onPage.current = true;
    return () => {
      onPage.current = false;
    };
  }, []);

  const handleBack = () => {
    const onlyLookedAt = kept !== null && kept.name === name && irContentKey(kept.ir) === irContentKey(workflowJson);
    if (keepsDraft && draft.flush() && !onlyLookedAt) toast.success("Draft saved");
    router.push("/");
  };

  // Left as it is, the example is saved whole, with its change waiting for review; edited, it is a workflow of their own.
  const handleSaveExample = async () => {
    setSavingExample(true);
    try {
      const { workflow_id } = await saveExample();
      if (!onPage.current) return;
      leaveFocusTo();
      router.replace(editorUrl(workflow_id, null));
    } catch (e) {
      toast.error("Couldn't save the example", e instanceof Error ? e.message : undefined);
      setSavingExample(false);
    }
  };

  // Manual create — the composer is optional here, not a gate. Lands on the workflow's EDITOR.
  const handleCreate = async () => {
    if (missing.length > 0) {
      toast.error(
        "Some steps are missing required fields",
        "Fill the highlighted fields before creating this workflow.",
      );
      return;
    }
    manualNav.current = true;
    setWorkflowDocName(name.trim() || docName || UNTITLED_WORKFLOW);
    const { left } = await deploy();
    if (left) return;
    const created = useWorkflow.getState().workflowId;
    if (created) {
      adoptSessionForWorkflow(created); // the conversation follows the workflow
      leaveFocusTo();
      router.replace(editorUrl(created, useWorkflow.getState().templateSlug));
    } else {
      manualNav.current = false; // deploy failed — the composer path stays armed
    }
  };

  const canvasBody = (
    <>
      {seeded && <PreviewPanel ref={canvas} belowTrigger={instead} />}
      {!seeded && templateSlug && (template.state === "loading" || theirExample) && (
        <div className="flex-1 flex flex-col items-center justify-center gap-3">
          <SaratiLoader size={44} />
          <p className="text-sm m-0" style={{ color: "var(--orchestr-ink-muted)" }}>
            {isExample ? "Opening the example…" : "Loading the template…"}
          </p>
        </div>
      )}
      {!seeded && templateSlug && template.state === "failed" && (
        <div className="max-w-[480px] w-full mx-auto mt-16 flex flex-col gap-3">
          <InlineError
            message={template.message}
            retry={template.missing ? undefined : { handBack: templateHandBack, load: loadTemplate }}
          />
          <Button
            variant="ghost"
            size="sm"
            className="self-start"
            onClick={() => {
              setTemplateSlug(null);
              window.history.replaceState(null, "", addressOf(draftId, null));
              startBlank();
            }}
          >
            Start blank instead
          </Button>
        </div>
      )}
    </>
  );

  return (
    <div className="h-dvh flex flex-col" style={{ background: "var(--orchestr-surface)" }}>
      <header
        className="shrink-0 min-h-14 flex flex-wrap items-center gap-x-3 gap-y-2 px-6 py-2"
        style={{ borderBottom: "1px solid var(--orchestr-line)" }}
      >
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Back to dashboard"
          title="Back to dashboard"
          onClick={handleBack}
        >
          <ArrowLeft size={15} />
        </Button>
        <div className="w-px h-5 shrink-0" style={{ background: "var(--orchestr-line)" }} />
        <div className="min-w-0 flex-1 basis-[200px]">
          <div className="flex items-center gap-2 min-w-0">
            {/* Local-only until the first Save creates the workflow row; a rename while that is under way would reach neither. */}
            <InlineRename
              workflowId={createdId ?? undefined}
              canRename={!isLoading && !savingExample}
              name={name || docName || UNTITLED_WORKFLOW}
              onRenamed={(next) => {
                renamedByHand.current = true;
                setName(next);
                setWorkflowDocName(next);
              }}
            />
          </div>
          <p className="text-[11px] m-0 leading-tight sm:truncate" style={{ color: "var(--orchestr-ink-subtle)" }}>
            {headline(fromTemplate, untouchedExample, mayPublish, workspace)}
          </p>
        </div>
        <div className="ml-auto min-w-0 flex flex-wrap items-center justify-end gap-x-2.5 gap-y-2">
          {error && (
            <span className="text-[12px] truncate max-w-[360px]" style={{ color: "var(--orchestr-danger)" }}>
              {error}
            </span>
          )}
          {!hasSteps && !error && (
            <span className="text-[11px]" style={{ color: "var(--orchestr-ink-subtle)" }}>
              Add at least one step to save
            </span>
          )}
          {hasSteps && missing.length > 0 && !askedByRun && !error && (
            <MissingFields missing={missing} onOpen={openStep} />
          )}
          {hasSteps && missing.length === 0 && !error && <WarningsInHeader onOpen={openStep} />}
          <Button
            size="sm"
            onClick={() => void (untouchedExample ? handleSaveExample() : handleCreate())}
            disabled={!canCreate || savingExample}
            focusableWhenDisabled={isLoading || savingExample || createdId !== null}
            pending={isLoading || savingExample}
          >
            <Rocket size={13} />
            {isLoading || savingExample ? "Saving…" : "Save"}
          </Button>
        </div>
      </header>
      {isExample ? (
        // No composer beside the example, which is there to be looked at and saved as it is.
        <main ref={canvasArea} className="flex-1 min-h-0 min-w-0 px-2 pt-4 pb-2 flex flex-col">
          {canvasBody}
        </main>
      ) : (
        <ComposerCanvas
          here={composerHere}
          open={panelOpen}
          onOpenChange={setPanelOpen}
          draftId={chatOfDraft(draftId)}
          aboveField={instead}
          canvasRef={canvasArea}
        >
          {canvasBody}
        </ComposerCanvas>
      )}
    </div>
  );
}

// A workflow saved from a template opens its editor with the setup steps still to do.
function editorUrl(workflowId: string, templateSlug: string | null): string {
  return templateSlug
    ? `/workflows/${workflowId}/edit?setup=${encodeURIComponent(templateSlug)}`
    : `/workflows/${workflowId}/edit`;
}

function templateLoadFailure(e: unknown): TemplateLoad {
  if (e instanceof ApiError && e.status === 404) {
    return { state: "failed", missing: true, message: "This instance's release doesn't include that template." };
  }
  return { state: "failed", missing: false, message: e instanceof Error ? e.message : "Couldn't load the template." };
}
