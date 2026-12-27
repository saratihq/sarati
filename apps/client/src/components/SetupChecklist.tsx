"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { CheckCircle2, Circle, Rocket, X } from "lucide-react";
import type { StepAccount } from "@/api/client";
import { getTemplate, type TemplateDetail } from "@/api/templates";
import type { EnvironmentReadiness } from "@/api/environments";
import PublishDialog from "@/components/PublishDialog";
import { Button } from "@/components/ui/button";
import { RetryRegion } from "@/components/ui/retry-region";
import { appDisplayName } from "@/lib/connections";
import { firstRunOf } from "@/lib/firstRun";
import { VARIABLES_PAGE } from "@/lib/settingsRoutes";
import { useReadiness, type Readiness } from "@/lib/useReadiness";
import { canMoveEnvPointers, ENV_POINTER_GATE, useOrgs } from "@/store/useOrgs";
import { useStepAccounts } from "@/store/useStepAccounts";
import { useWorkflow } from "@/store/useWorkflow";

const LINK_STYLE = { color: "var(--orchestr-ink)" } as const;

function Item({ done, title, children }: { done: boolean; title: string; children: React.ReactNode }) {
  const Icon = done ? CheckCircle2 : Circle;
  return (
    <li className="flex gap-2.5">
      <Icon
        size={15}
        className="shrink-0 mt-0.5"
        aria-label={done ? "Done" : "To do"}
        style={{ color: done ? "var(--orchestr-success)" : "var(--orchestr-ink-subtle)" }}
      />
      <div className="min-w-0">
        <p className="text-[12.5px] font-medium m-0" style={{ color: "var(--orchestr-ink)" }}>
          {title}
        </p>
        <div className="text-[12px] mt-0.5 leading-relaxed" style={{ color: "var(--orchestr-ink-muted)" }}>
          {children}
        </div>
      </div>
    </li>
  );
}

// The apps a step on the canvas waits on you to connect, by the rule the canvas's own Connect banner uses.
function appsToConnect(steps: Record<string, StepAccount | null>, appStepIds: ReadonlySet<string>): string[] {
  const apps = Object.values(steps).flatMap((step) =>
    step && step.state === "none" && appStepIds.has(step.node_id) ? [step.app] : [],
  );
  return [...new Set(apps)].map(appDisplayName);
}

function YourAccounts() {
  const { steps, error, pending, reload } = useStepAccounts();
  const workflowJson = useWorkflow((s) => s.workflowJson);
  const nodes = Array.isArray(workflowJson?.nodes) ? (workflowJson.nodes as Array<{ id: string; node_type: string }>) : [];
  const appStepIds = new Set(nodes.filter((n) => n.node_type.includes(".")).map((n) => n.id));
  const connect = appsToConnect(steps, appStepIds);
  const otherwise = Object.values(steps).flatMap((step) =>
    step && step.message !== null && !(step.state === "none" && appStepIds.has(step.node_id)) ? [step.message] : [],
  );
  const done = !pending && error === null && connect.length === 0 && otherwise.length === 0;

  let body: React.ReactNode;
  if (pending) {
    body = "Checking your accounts…";
  } else if (done) {
    body = "Your accounts cover every step. Use Run to try it once.";
  } else {
    body = (
      <>
        {connect.length > 0 && <span>Connect {connect.join(", ")} with the banner over the canvas. </span>}
        {otherwise.map((message) => (
          <span key={message}>{message} </span>
        ))}
        Then use Run to try it once.
      </>
    );
  }
  return (
    <Item done={done} title="Try it with your accounts">
      <RetryRegion error={error === null ? null : "Couldn't check your accounts."} onRetry={reload}>
        {body}
      </RetryRegion>
    </Item>
  );
}

function publishBlockedBy(readiness: Readiness, current: boolean, dirty: boolean): string | null {
  if (dirty) return "Save your changes first.";
  if (!readiness.answer || !current) {
    return readiness.error ? "Couldn't check Production's accounts." : "Checking Production's accounts…";
  }
  const { refusal, variables_missing } = readiness.answer;
  const first = [...(refusal ? ["accounts"] : []), ...(variables_missing.length > 0 ? ["variables"] : [])];
  return first.length > 0 ? `Production needs its ${first.join(" and ")} first.` : null;
}

function NeededThere({ answer, mayManage }: { answer: EnvironmentReadiness; mayManage: boolean }) {
  const gaps = answer.refusal ? [...(answer.refusal.triggers ?? []), ...answer.refusal.steps] : [];
  const apps = [...new Set(gaps.map((gap) => gap.app))];
  const names = answer.variables_missing.map((variable) => variable.name);
  const theApps = apps.length === 1 ? "it" : "them";
  const theNames = names.length === 1 ? "it" : "them";
  return (
    <>
      {answer.refusal && (
        <span className="block">
          Production needs {apps.map(appDisplayName).join(", ")}
          {". "}
          {mayManage ? (
            <Link href="/integrations?picker=0" className="underline" style={LINK_STYLE}>
              Assign {theApps} under Integrations
            </Link>
          ) : (
            `An owner or admin assigns ${theApps} under Integrations.`
          )}
        </span>
      )}
      {names.length > 0 && (
        <span className="block">
          Production has no value for {names.join(", ")}
          {". "}
          {mayManage ? (
            <Link href={VARIABLES_PAGE} className="underline" style={LINK_STYLE}>
              Set {theNames} in Variables
            </Link>
          ) : (
            `An owner or admin sets ${theNames} in Variables, under Integrations.`
          )}
        </span>
      )}
    </>
  );
}

/** After a template is saved: the steps left before it runs on its own — your accounts, Production's, and Publish. */
export default function SetupChecklist({
  workflowId,
  slug,
  onDismiss,
}: {
  workflowId: string;
  slug: string;
  onDismiss: () => void;
}) {
  const [template, setTemplate] = useState<TemplateDetail | null>(null);
  // The version Publish releases is the one Production was judged on, captured when the person clicked.
  const [publishing, setPublishing] = useState<EnvironmentReadiness | null>(null);
  const dirty = useWorkflow((s) => s.dirty);
  const head = useWorkflow((s) => s.baseVersionId);
  const liveVersion = useWorkflow((s) => s.editLiveVersion);
  const mayPublish = useOrgs(canMoveEnvPointers);
  // Asked again whenever the saved head moves, so Production is always judged on the version Publish would release.
  const { check, ...readiness } = useReadiness(workflowId, { head });

  useEffect(() => {
    let live = true;
    getTemplate(slug)
      .then((found) => {
        if (live) setTemplate(found);
      })
      .catch(() => {
        if (live) setTemplate(null);
      });
    return () => {
      live = false;
    };
  }, [slug]);

  const answer = readiness.answer;
  const current = answer !== null && answer.version_id === head;
  const needsVariables = answer !== null && answer.variables_missing.length > 0;
  const productionReady = current && answer.refusal === null && !needsVariables;
  const isLive = current && liveVersion === answer.version_number;
  const next = useWorkflow((s) => firstRunOf(template, s.workflowJson)?.next?.[isLive ? "live" : "says"]);
  const publishBlocked = publishBlockedBy(readiness, current, dirty);

  let production: React.ReactNode;
  if (!answer) {
    production = "Checking Production…";
  } else if (answer.refusal || needsVariables) {
    production = <NeededThere answer={answer} mayManage={mayPublish} />;
  } else {
    production = "Production has an account for every app it runs.";
  }

  return (
    <section
      aria-label="Finish setting up"
      className="shrink-0 px-6 py-3"
      style={{ background: "var(--orchestr-surface-card)", borderBottom: "1px solid var(--orchestr-line)" }}
    >
      <div className="flex items-center justify-between gap-2 mb-2.5">
        <h2 className="text-[13px] font-semibold m-0" style={{ color: "var(--orchestr-ink)" }}>
          {isLive ? "It's live" : `Finish setting up${template ? ` ${template.title}` : ""}`}
        </h2>
        <Button variant="ghost" size="icon-xs" aria-label="Hide these steps" onClick={onDismiss}>
          <X />
        </Button>
      </div>

      {next && (
        <p className="text-[12px] leading-relaxed m-0 -mt-1.5 mb-2.5 max-w-[75ch]" style={{ color: "var(--orchestr-ink-muted)" }}>
          {next}
        </p>
      )}

      <ol className="m-0 p-0 list-none grid grid-cols-1 md:grid-cols-3 gap-4">
        <YourAccounts />

        <Item done={productionReady} title={needsVariables ? "Production's accounts and variables" : "Production's accounts"}>
          <RetryRegion error={answer ? null : readiness.error} onRetry={check}>
            {production}
          </RetryRegion>
        </Item>

        <Item done={isLive} title="Publish">
          {isLive ? (
            `v${liveVersion} runs on its own now.`
          ) : (
            <div className="mt-1.5">
              <Button
                variant="success"
                size="sm"
                disabled={!mayPublish || publishBlocked !== null}
                onClick={() => setPublishing(answer)}
              >
                <Rocket size={13} />
                Publish
              </Button>
              <p className="text-[11px] m-0 mt-1" style={{ color: "var(--orchestr-ink-subtle)" }}>
                {mayPublish ? publishBlocked : ENV_POINTER_GATE.publish}
              </p>
            </div>
          )}
        </Item>
      </ol>

      {publishing && (
        <PublishDialog
          workflowId={workflowId}
          liveVersion={liveVersion}
          latestVersion={publishing.version_number}
          latestVersionId={publishing.version_id}
          onClose={() => setPublishing(null)}
          onPublished={(version) => {
            setPublishing(null);
            useWorkflow.setState({ editLiveVersion: version });
          }}
        />
      )}
    </section>
  );
}
