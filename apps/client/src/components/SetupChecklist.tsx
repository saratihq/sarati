"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { CheckCircle2, Circle, Rocket, X } from "lucide-react";
import type { StepAccount } from "@/api/client";
import { getTemplate } from "@/api/templates";
import { getEnvironmentReadiness, listEnvironments, type EnvironmentReadiness } from "@/api/environments";
import PublishDialog from "@/components/PublishDialog";
import { Button } from "@/components/ui/button";
import { RetryRegion } from "@/components/ui/retry-region";
import { appDisplayName } from "@/lib/connections";
import { canMoveEnvPointers, ENV_POINTER_GATE, useOrgs } from "@/store/useOrgs";
import { useStepAccounts } from "@/store/useStepAccounts";
import { useWorkflow } from "@/store/useWorkflow";

interface Readiness {
  /** The last answer that came back; a later failed check keeps it. */
  answer: EnvironmentReadiness | null;
  error: string | null;
}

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

function publishBlockedBy(readiness: Readiness, current: boolean, dirty: boolean): string | null {
  if (dirty) return "Save your changes first.";
  if (!readiness.answer || !current) {
    return readiness.error ? "Couldn't check Production's accounts." : "Checking Production's accounts…";
  }
  return readiness.answer.refusal ? "Production needs its accounts first." : null;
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
  const [title, setTitle] = useState<string | null>(null);
  const [readiness, setReadiness] = useState<Readiness>({ answer: null, error: null });
  // The version Publish releases is the one Production was judged on, captured when the person clicked.
  const [publishing, setPublishing] = useState<EnvironmentReadiness | null>(null);
  const dirty = useWorkflow((s) => s.dirty);
  const head = useWorkflow((s) => s.baseVersionId);
  const liveVersion = useWorkflow((s) => s.editLiveVersion);
  const mayPublish = useOrgs(canMoveEnvPointers);

  useEffect(() => {
    let live = true;
    getTemplate(slug)
      .then((found) => {
        if (live) setTitle(found.title);
      })
      .catch(() => {
        if (live) setTitle(null);
      });
    return () => {
      live = false;
    };
  }, [slug]);

  const asked = useRef(0);
  const check = useCallback(async () => {
    const ask = ++asked.current;
    try {
      const { environments } = await listEnvironments();
      const production = environments.find((env) => env.is_prod);
      if (!production) throw new Error("This workspace has no production environment.");
      const answer = await getEnvironmentReadiness(workflowId, production.id);
      if (ask === asked.current) setReadiness({ answer, error: null });
    } catch (e) {
      const message = e instanceof Error ? e.message : "Couldn't check Production.";
      if (ask === asked.current) setReadiness((prev) => ({ ...prev, error: message }));
    }
  }, [workflowId]);

  // Asked again whenever the saved head moves, so Production is always judged on the version Publish would release.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- check() sets state only once it answers
    void check();
  }, [check, head]);

  // Accounts are assigned on another page, so coming back re-asks.
  useEffect(() => {
    const recheck = () => void check();
    window.addEventListener("focus", recheck);
    return () => window.removeEventListener("focus", recheck);
  }, [check]);

  const answer = readiness.answer;
  const current = answer !== null && answer.version_id === head;
  const productionReady = current && answer.refusal === null;
  const gaps = answer?.refusal ? [...(answer.refusal.triggers ?? []), ...answer.refusal.steps] : [];
  const gapApps = [...new Set(gaps.map((gap) => gap.app))];
  const them = gapApps.length === 1 ? "it" : "them";
  const isLive = current && liveVersion === answer.version_number;
  const publishBlocked = publishBlockedBy(readiness, current, dirty);

  let production: React.ReactNode;
  if (!answer) {
    production = "Checking Production…";
  } else if (answer.refusal && gaps.every((gap) => gap.reason === "inactive_slot")) {
    // It has its accounts, so what is wrong with them says what to do.
    production = (
      <>
        {answer.refusal.detail}{" "}
        <Link href="/integrations?picker=0" className="underline" style={LINK_STYLE}>
          Open Integrations
        </Link>
      </>
    );
  } else if (answer.refusal) {
    production = (
      <>
        Production needs {gapApps.map(appDisplayName).join(", ")}
        {". "}
        {mayPublish ? (
          <Link href="/integrations?picker=0" className="underline" style={LINK_STYLE}>
            Assign {them} under Integrations
          </Link>
        ) : (
          `An owner or admin assigns ${them} under Integrations.`
        )}
      </>
    );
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
          {isLive ? "It's live" : `Finish setting up${title ? ` ${title}` : ""}`}
        </h2>
        <Button variant="ghost" size="icon-xs" aria-label="Hide these steps" onClick={onDismiss}>
          <X />
        </Button>
      </div>

      <ol className="m-0 p-0 list-none grid grid-cols-1 md:grid-cols-3 gap-4">
        <YourAccounts />

        <Item done={productionReady} title="Production's accounts">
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
