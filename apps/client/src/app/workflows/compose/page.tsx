"use client";

import { Suspense, useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { ArrowLeft, Rocket } from "lucide-react";
import { useComposer } from "@/store/useComposer";
import { UNTITLED_WORKFLOW, useWorkflow } from "@/store/useWorkflow";
import { adoptSessionForWorkflow } from "@/store/useComposer";
import { Button } from "@/components/ui/button";
import ComposerCanvas from "@/components/ComposerCanvas";
import InlineRename from "@/components/InlineRename";
import MissingFields from "@/components/MissingFields";
import { WarningsInHeader } from "@/components/StepWarnings";
import PreviewPanel, { type CanvasHandle } from "@/components/PreviewPanel";
import { ResumeDraftModal } from "@/components/ResumeDraftModal";
import { leaveFocusTo } from "@/lib/focusReturn";
import { useDocumentTitle } from "@/lib/useDocumentTitle";
import { useRetryHandBack } from "@/lib/useRetryHandBack";
import { useDraftAutosave } from "@/lib/useDraftAutosave";
import { useSessionUserId } from "@/lib/useSessionUserId";
import { dropDraft, loadDrafts, type StoredDraft } from "@/lib/drafts";
import { timeAgo } from "@/lib/format";
import { toast } from "@/lib/toast";
import { useEditedVariables } from "@/lib/useEditedVariables";
import { useWarningCheck } from "@/lib/useWarningCheck";
import { hasStepBeyondTrigger, useMissingToSave } from "@/lib/workflow-validation";
import { useComposerAvailable } from "@/lib/useComposerAvailable";
import { actsAsOwner, useOrgs } from "@/store/useOrgs";
import { composerCovers } from "@/lib/composerCovers";
import { irContentKey } from "@/lib/irCompare";
import { ApiError } from "@/api/client";
import { getExample, getTemplate, saveExample } from "@/api/templates";
import { EXAMPLE_SLUG } from "@/lib/example";
import { SaratiLoader } from "@/components/SaratiLogo";
import { InlineError } from "@/components/ui/inline-error";

/**
 * Composer-first new workflow: the conversation IS the builder. Shares the seeded scratch document and
 * scratch draft slot with /workflows/build; the composer's own save creates the workflow.
 *
 * This is also the ONLY route that creates a workflow, so an instance without the composer must still
 * land here — it drops the panel and leaves the canvas, which is already a full manual editor.
 */
export default function ComposeNewWorkflowPage() {
  return (
    <Suspense fallback={null}>
      <ComposeNewWorkflow />
    </Suspense>
  );
}

/** `mayPublish` is null until it is known. */
function whatFirstSaveDoes(mayPublish: boolean | null): string {
  if (mayPublish === null) return "Save creates its first version";
  return mayPublish
    ? "the first Save puts it live, later ones wait until you publish"
    : "Save keeps it off until an owner or admin turns it on";
}

// The line under the name: what is on the canvas, and what Save makes of it.
function headline(fromTemplate: string | null, untouchedExample: boolean, mayPublish: boolean | null): string {
  if (untouchedExample) return "Example · not saved";
  return fromTemplate
    ? "From a template · Save keeps it as a draft until you publish it"
    : `New workflow · ${whatFirstSaveDoes(mayPublish)}`;
}

type TemplateLoad =
  | { state: "loading" }
  | { state: "failed"; message: string; missing: boolean }
  /** The example, saved before: theirs, as they left it. */
  | { state: "theirs"; workflowId: string }
  | { state: "ready"; ir: Record<string, unknown> };

function ComposeNewWorkflow() {
  const router = useRouter();
  const searchParams = useSearchParams();
  // Read once: dropping the parameter after the person picks their draft must not reload the template.
  const [templateSlug, setTemplateSlug] = useState<string | null>(() => searchParams.get("template"));
  const isExample = templateSlug === EXAMPLE_SLUG;
  const [template, setTemplate] = useState<TemplateLoad>({ state: "loading" });
  const [savingExample, setSavingExample] = useState(false);
  const canvasArea = useRef<HTMLElement>(null);
  const templateHandBack = useRetryHandBack(template.state !== "failed" || template.missing, () => canvasArea.current);
  const startScratch = useWorkflow((s) => s.startScratch);
  const startFromTemplate = useWorkflow((s) => s.startFromTemplate);
  const setStoreTemplate = useWorkflow((s) => s.setTemplateSlug);
  // What the canvas holds now: a template's draft saves as one, whatever the address says.
  const fromTemplate = useWorkflow((s) => s.templateSlug);
  const resumeDraftIr = useWorkflow((s) => s.resumeDraftIr);
  const setWorkflowDocName = useWorkflow((s) => s.setWorkflowDocName);
  const reset = useWorkflow((s) => s.reset);
  const workflowJson = useWorkflow((s) => s.workflowJson);
  const createdId = useWorkflow((s) => s.workflowId);
  const deploy = useWorkflow((s) => s.deploy);
  const dirty = useWorkflow((s) => s.dirty);
  const isLoading = useWorkflow((s) => s.isLoading);
  const error = useWorkflow((s) => s.error);
  const streaming = useComposer((s) => s.streaming);
  const clearThread = useComposer((s) => s.clearThread);
  const suggestedName = useComposer((s) => s.suggestedName);
  const userId = useSessionUserId();
  useDocumentTitle("New workflow");

  const [name, setName] = useState("");
  // A person's own rename is final: the composer may re-plan, but it never renames over them.
  const renamedByHand = useRef(false);
  // Over the canvas it would hide the template that was picked.
  const [panelOpen, setPanelOpen] = useState(() => templateSlug === null || !composerCovers());
  // Assume present while the probe is out: this page opens with the panel expanded, and flashing it
  // shut on every normal install is worse than the brief opener on one that has no composer.
  const composer = useComposerAvailable();
  const composerHere = composer?.available !== false;
  // A template, when there is one, seeds the canvas once its draft question is answered.
  const openedWithTemplate = useRef(templateSlug !== null);
  useEffect(() => {
    if (!openedWithTemplate.current) startScratch();
    return () => reset();
  }, [startScratch, reset]);
  const seeded = workflowJson !== null;

  const loadTemplate = useCallback(async () => {
    if (!templateSlug) return;
    try {
      if (templateSlug !== EXAMPLE_SLUG) return setTemplate({ state: "ready", ir: (await getTemplate(templateSlug)).workflow });
      const { workflow, workflow_id } = await getExample();
      setTemplate(workflow_id ? { state: "theirs", workflowId: workflow_id } : { state: "ready", ir: workflow });
    } catch (e) {
      setTemplate(templateLoadFailure(e));
    }
  }, [templateSlug]);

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
    if (!renamedByHand.current && !createdId && !templateSlug) setName(planName.trim());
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
  useEffect(() => void useOrgs.getState().fetchOrgs(), []);

  const hasSteps = hasStepBeyondTrigger(workflowJson);
  // The create gate: nothing incomplete deploys straight to LIVE.
  const missing = useMissingToSave(workflowJson);
  useWarningCheck(createdId, hasSteps ? workflowJson : null);
  // A new workflow is made in the active workspace.
  useEditedVariables(undefined);
  const canvas = useRef<CanvasHandle>(null);
  // Once the agent's save created the workflow, Save MUST disarm — clicking again would duplicate it.
  const canCreate = !isLoading && !streaming && hasSteps && missing.length === 0 && !createdId;

  // `undefined` until looked up; /workflows/build shares this per-user scratch slot, so autosave must never clobber it.
  const [resumeDraft, setResumeDraft] = useState<StoredDraft | null | undefined>(undefined);
  const [olderDrafts, setOlderDrafts] = useState(0);
  const templateIr = templateSlug && template.state === "ready" ? template.ir : null;
  // A template seeds the canvas once nothing stored is left to ask about.
  useEffect(() => {
    const canvas = useWorkflow.getState();
    if (!templateSlug || !templateIr || resumeDraft !== null || canvas.templateSlug || canvas.workflowJson) return;
    // Unlike a template's draft, the example saves as any new workflow does.
    startFromTemplate(templateIr, templateSlug === EXAMPLE_SLUG ? null : templateSlug);
  }, [templateSlug, templateIr, resumeDraft, startFromTemplate]);

  // A stored draft is never written over before the person answers "Resume your draft?"; an untouched template is not a draft.
  const edited = templateIr ? irContentKey(workflowJson) !== irContentKey(templateIr) : hasSteps;
  const untouchedExample = isExample && templateIr !== null && !edited && docName === templateIr.name;
  // Once the workflow exists, what was edited since it was sent is a draft of that workflow.
  const keepsDraft = (createdId ? dirty : edited) && resumeDraft === null;
  const draft = useDraftAutosave({
    userId,
    workflowId: createdId,
    ir: workflowJson,
    name,
    enabled: keepsDraft,
    template: fromTemplate,
  });

  const decided = useRef(false);
  const templateSlugAtOpen = useRef(templateSlug);
  useEffect(() => {
    if (decided.current || !userId) return;
    decided.current = true;
    Promise.resolve().then(() => {
      // Looking at the example replaces nothing: a stored draft stays where it is.
      if (templateSlugAtOpen.current === EXAMPLE_SLUG) return setResumeDraft(null);
      const drafts = loadDrafts(userId, null);
      // The person's own draft of this very template is theirs to continue, not a question.
      const ofTemplate = drafts.find((d) => d.template && d.template === templateSlugAtOpen.current);
      if (ofTemplate?.template) {
        startFromTemplate(ofTemplate.ir, ofTemplate.template);
        setName(ofTemplate.name);
        draft.adopt(ofTemplate);
        setResumeDraft(null);
        return;
      }
      setResumeDraft(drafts[0] ?? null);
      setOlderDrafts(drafts.length - 1);
    });
  }, [userId, startFromTemplate, draft]);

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
    // One being saved, or saved since, is found among the workflows, not under New workflow.
    if (keepsDraft && draft.flush()) toast.success("Draft saved", createdId || isLoading ? undefined : "New workflow brings it back.");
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
      {seeded && <PreviewPanel ref={canvas} scratch bare />}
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
              window.history.replaceState(null, "", "/workflows/compose");
              startScratch();
              if (isExample) setResumeDraft(loadDrafts(userId, null)[0] ?? null);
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
          <p className="text-[11px] m-0 leading-tight truncate" style={{ color: "var(--orchestr-ink-subtle)" }}>
            {headline(fromTemplate, untouchedExample, mayPublish)}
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
          {hasSteps && missing.length > 0 && !error && (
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
            {saveLabel(isLoading || savingExample, fromTemplate)}
          </Button>
        </div>
      </header>
      {isExample ? (
        // No composer beside the example: its one chat for a new workflow is about the person's own.
        <main ref={canvasArea} className="flex-1 min-h-0 min-w-0 px-2 pt-4 pb-2 flex flex-col">
          {canvasBody}
        </main>
      ) : (
        <ComposerCanvas here={composerHere} open={panelOpen} onOpenChange={setPanelOpen} canvasRef={canvasArea}>
          {canvasBody}
        </ComposerCanvas>
      )}

      {resumeDraft && !templateSlug && (
        <ResumeDraftModal
          title="Resume your draft?"
          message={[unsavedWorkflow(resumeDraft), "Start fresh deletes it.", olderDraftsWait(olderDrafts)].join(" ").trim()}
          onContinue={() => {
            resumeDraftIr(resumeDraft.ir);
            draft.adopt(resumeDraft);
            setStoreTemplate(resumeDraft.template ?? null);
            setName(resumeDraft.name);
            setResumeDraft(null);
          }}
          onStartFresh={() => {
            // A fresh start clears both layers of unsaved work: the canvas draft and the durable composer conversation.
            dropDraft(userId, resumeDraft.key);
            void clearThread(undefined);
            startScratch();
            setName("");
            setResumeDraft(null);
          }}
        />
      )}
      {resumeDraft && templateSlug && template.state === "ready" && (
        <ResumeDraftModal
          title="Keep your draft?"
          message={`${unsavedWorkflow(resumeDraft)} Using the template deletes it.`}
          continueLabel="Keep your draft"
          startFreshLabel="Use the template"
          onContinue={() => {
            setTemplateSlug(null);
            window.history.replaceState(null, "", "/workflows/compose");
            startScratch();
            resumeDraftIr(resumeDraft.ir);
            draft.adopt(resumeDraft);
            setStoreTemplate(resumeDraft.template ?? null);
            setName(resumeDraft.name);
            setResumeDraft(null);
          }}
          onStartFresh={() => {
            dropDraft(userId, resumeDraft.key);
            void clearThread(undefined);
            setResumeDraft(null);
          }}
        />
      )}
    </div>
  );
}

// A workflow saved from a template opens its editor with the setup steps still to do.
function unsavedWorkflow(draft: StoredDraft): string {
  const name = draft.name || (typeof draft.ir.name === "string" && draft.ir.name) || UNTITLED_WORKFLOW;
  return `You have an unsaved workflow: “${name}”, last changed ${timeAgo(draft.savedAt)}.`;
}

function olderDraftsWait(count: number): string {
  if (count < 1) return "";
  return count === 1
    ? "Another, older one is offered once this one is saved or deleted."
    : `${count} older ones are offered once this one is saved or deleted.`;
}

function editorUrl(workflowId: string, templateSlug: string | null): string {
  return templateSlug
    ? `/workflows/${workflowId}/edit?setup=${encodeURIComponent(templateSlug)}`
    : `/workflows/${workflowId}/edit`;
}

function saveLabel(saving: boolean, fromTemplate: string | null): string {
  if (saving) return "Saving…";
  return fromTemplate ? "Save draft" : "Save";
}

function templateLoadFailure(e: unknown): TemplateLoad {
  if (e instanceof ApiError && e.status === 404) {
    return { state: "failed", missing: true, message: "This instance's release doesn't include that template." };
  }
  return { state: "failed", missing: false, message: e instanceof Error ? e.message : "Couldn't load the template." };
}
