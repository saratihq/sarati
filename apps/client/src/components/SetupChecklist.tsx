"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { CheckCircle2, Circle, Rocket, X } from "lucide-react";
import type { StepAccount } from "@/api/client";
import { getTemplate } from "@/api/templates";
import { getEnvironmentReadiness, listEnvironments, type EnvironmentReadiness } from "@/api/environments";
import PublishDialog from "@/components/PublishDialog";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/term";
import { appDisplayName } from "@/lib/connections";
import { canMoveEnvPointers, ENV_POINTER_GATE, useOrgs } from "@/store/useOrgs";
import { useStepAccounts } from "@/store/useStepAccounts";
import { useWorkflow } from "@/store/useWorkflow";

type Readiness = { state: "loading" } | { state: "failed"; message: string } | { state: "ready"; answer: EnvironmentReadiness };

function publishBlockedBy(productionReady: boolean, dirty: boolean): string | null {
  if (!productionReady) return "Production needs its accounts first.";
  return dirty ? "Save your changes first." : null;
}

function Item({ done, title, children }: { done: boolean; title: string; children: React.ReactNode }) {
  const Icon = done ? CheckCircle2 : Circle;
  return (
    <li className="flex gap-2.5">
      <Icon
        size={15}
        className="shrink-0 mt-0.5"
        aria-label={done ? "Done" : "To do"}
        style={{ color: done ? "var(--orchestr-success)" : "var(--orchestr-ink-faint)" }}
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
  const [readiness, setReadiness] = useState<Readiness>({ state: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [publishing, setPublishing] = useState(false);
  const dirty = useWorkflow((s) => s.dirty);
  const liveVersion = useWorkflow((s) => s.editLiveVersion);
  const mayPublish = useOrgs(canMoveEnvPointers);
  const { steps } = useStepAccounts();
  const stepsWithoutAccount = Object.values(steps).filter(
    (step): step is StepAccount => step !== null && step.message !== null,
  );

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

  useEffect(() => {
    let live = true;
    listEnvironments()
      .then(({ environments }) => {
        const production = environments.find((env) => env.is_prod);
        if (!production) throw new Error("This workspace has no production environment.");
        return getEnvironmentReadiness(workflowId, production.id);
      })
      .then((answer) => {
        if (live) setReadiness({ state: "ready", answer });
      })
      .catch((e: unknown) => {
        if (live) setReadiness({ state: "failed", message: e instanceof Error ? e.message : "Couldn't check Production." });
      });
    return () => {
      live = false;
    };
  }, [workflowId, attempt]);

  // Accounts are assigned on another page, so coming back re-asks.
  useEffect(() => {
    const recheck = () => setAttempt((n) => n + 1);
    window.addEventListener("focus", recheck);
    return () => window.removeEventListener("focus", recheck);
  }, []);

  const answer = readiness.state === "ready" ? readiness.answer : null;
  const productionReady = answer !== null && answer.refusal === null;
  const gaps = answer?.refusal ? [...(answer.refusal.triggers ?? []), ...answer.refusal.steps] : [];
  const gapApps = [...new Set(gaps.map((gap) => gap.app))];
  const isLive = liveVersion !== null && answer !== null && liveVersion === answer.version_number;
  const publishBlocked = publishBlockedBy(productionReady, dirty);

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
        <Item done={stepsWithoutAccount.length === 0} title="Try it with your accounts">
          {stepsWithoutAccount.length === 0
            ? "Your accounts cover every step. Use Run to try it once."
            : `Connect ${[...new Set(stepsWithoutAccount.map((s) => appDisplayName(s.app)))].join(", ")} from the banner above, then use Run to try it once.`}
        </Item>

        <Item done={productionReady} title="Production's accounts">
          {readiness.state === "loading" && "Checking Production…"}
          {readiness.state === "failed" && (
            <>
              {readiness.message}{" "}
              <button
                className="bg-transparent border-none p-0 underline cursor-pointer text-[12px]"
                style={{ color: "var(--orchestr-ink)" }}
                onClick={() => {
                  setReadiness({ state: "loading" });
                  setAttempt((n) => n + 1);
                }}
              >
                Retry
              </button>
            </>
          )}
          {productionReady && "Production has an account for every app it runs."}
          {answer?.refusal && (
            <>
              Production needs {gapApps.map(appDisplayName).join(", ")}
              {". "}
              {mayPublish ? (
                <Link href="/integrations" className="underline" style={{ color: "var(--orchestr-ink)" }}>
                  Assign {gapApps.length === 1 ? "it" : "them"} under Integrations
                </Link>
              ) : (
                `An owner or admin assigns ${gapApps.length === 1 ? "it" : "them"} under Integrations.`
              )}
            </>
          )}
        </Item>

        <Item done={isLive} title="Publish">
          {isLive ? (
            `v${liveVersion} runs on its own now.`
          ) : (
            <div className="mt-1.5">
              {!mayPublish ? (
                <Tooltip content={ENV_POINTER_GATE.publish}>
                  <Button variant="success" size="sm" disabled>
                    <Rocket size={13} />
                    Publish
                  </Button>
                </Tooltip>
              ) : (
                <>
                  <Button
                    variant="success"
                    size="sm"
                    disabled={publishBlocked !== null}
                    onClick={() => setPublishing(true)}
                  >
                    <Rocket size={13} />
                    Publish
                  </Button>
                  {publishBlocked && (
                    <p className="text-[11px] m-0 mt-1" style={{ color: "var(--orchestr-ink-subtle)" }}>
                      {publishBlocked}
                    </p>
                  )}
                </>
              )}
            </div>
          )}
        </Item>
      </ol>

      {publishing && answer && (
        <PublishDialog
          workflowId={workflowId}
          liveVersion={liveVersion}
          latestVersion={answer.version_number}
          latestVersionId={answer.version_id}
          onClose={() => setPublishing(false)}
          onPublished={(version) => {
            setPublishing(false);
            useWorkflow.setState({ editLiveVersion: version });
          }}
        />
      )}
    </section>
  );
}
