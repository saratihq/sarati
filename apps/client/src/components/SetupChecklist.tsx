"use client";

import { useEffect, useState } from "react";
import { CheckCircle2, Circle, Rocket, X } from "lucide-react";
import type { StepAccount } from "@/api/client";
import { getTemplate, type TemplateDetail } from "@/api/templates";
import type { EnvironmentReadiness } from "@/api/environments";
import PublishDialog from "@/components/PublishDialog";
import { Button } from "@/components/ui/button";
import { RetryRegion } from "@/components/ui/retry-region";
import { appDisplayName } from "@/lib/connections";
import { firstRunOf } from "@/lib/firstRun";
import { useReadiness } from "@/lib/useReadiness";
import { canMoveEnvPointers, ENV_POINTER_GATE, useOrgs } from "@/store/useOrgs";
import { useStepAccounts } from "@/store/useStepAccounts";
import { useWorkflow } from "@/store/useWorkflow";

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

// By the rule the canvas's own Connect banner uses: one whose key was refused waits for a new key instead.
const waitsForConnect = (step: StepAccount, appStepIds: ReadonlySet<string>): boolean =>
  step.state === "none" && !step.refused_key && appStepIds.has(step.node_id);

// The apps a step on the canvas waits on you to connect.
function appsToConnect(steps: Record<string, StepAccount | null>, appStepIds: ReadonlySet<string>): string[] {
  const apps = Object.values(steps).flatMap((step) =>
    step && waitsForConnect(step, appStepIds) ? [step.app] : [],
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
    step && step.message !== null && !waitsForConnect(step, appStepIds) ? [step.message] : [],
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

/** After a template is saved: the steps left before it runs on its own — your accounts, and Publish, whose window sets production's. */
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
  const isLive = current && liveVersion === answer.version_number;
  const next = useWorkflow((s) => firstRunOf(template, s.workflowJson)?.next?.[isLive ? "live" : "says"]);
  const waits = dirty ? "Save your changes first." : !current && "Checking…";
  const hint = mayPublish ? waits : ENV_POINTER_GATE.publish;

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

      <ol className="m-0 p-0 list-none grid grid-cols-1 md:grid-cols-2 gap-4">
        <YourAccounts />

        <Item done={isLive} title="Publish">
          {isLive ? (
            `v${liveVersion} runs on its own now.`
          ) : (
            <RetryRegion error={current ? null : readiness.error} onRetry={check} className="mt-1.5">
              <Button variant="success" size="sm" disabled={!mayPublish || dirty || !current} onClick={() => setPublishing(answer)}>
                <Rocket size={13} />
                Publish
              </Button>
              {hint && (
                <p className="text-[11px] m-0 mt-1" style={{ color: "var(--orchestr-ink-subtle)" }}>
                  {hint}
                </p>
              )}
            </RetryRegion>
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
