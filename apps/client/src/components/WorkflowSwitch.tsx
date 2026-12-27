"use client";

import { useId, useState } from "react";
import Link from "next/link";
import * as api from "@/api/client";
import type { TriggerActivationHealth, WorkflowSwitchView } from "@/api/client";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Switch } from "@/components/ui/switch";
import { Tooltip } from "@/components/ui/term";
import { formatCount } from "@/lib/format";
import { toast } from "@/lib/toast";
import { warnOfTrigger } from "@/lib/triggerHealth";
import { ENV_POINTER_GATE } from "@/store/useOrgs";

type Effects = Awaited<ReturnType<typeof api.getSwitchOffEffects>>;

const reasonOf = (e: unknown): string | undefined => (e instanceof Error ? e.message : undefined);

// What starts it from here on, as far as its triggers told in time; a missing answer isn't taken for a yes.
function onNote(triggers: TriggerActivationHealth[] | null): string {
  if (triggers === null) return "Its trigger is still being set up.";
  return triggers.length === 0 ? "It can be called again." : "Its trigger starts runs again.";
}

function waitingText(count: number): string {
  return count === 1
    ? "1 event is waiting to start a run. It is thrown away."
    : `${formatCount(count)} events are waiting to start runs. They are thrown away.`;
}

// The first two by name.
function callersText(callers: Effects["callers"]): string {
  const names = callers.slice(0, 2).map(({ workflow_name }) => `"${workflow_name}"`);
  if (callers.length === 1) return `${names[0]} calls this workflow and fails there while it's off.`;
  const more = callers.length - names.length;
  const who = more > 0 ? `${names.join(", ")} and ${formatCount(more)} more` : names.join(" and ");
  return `${who} call this workflow and fail there while it's off.`;
}

/** The workflow's one on/off switch, for all its environments. Off is asked about first; on takes effect at once. */
export default function WorkflowSwitch({
  workflowId,
  workflowName,
  offSince,
  allowed,
  onTurned,
}: {
  workflowId: string;
  workflowName: string;
  /** Null while it is on. */
  offSince: string | null;
  /** False for whoever may not publish either. */
  allowed: boolean;
  onTurned: (view: WorkflowSwitchView) => void;
}) {
  const id = useId();
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState<Effects | null>(null);
  const on = offSince === null;

  const during = async (work: () => Promise<void>, failed: string) => {
    setBusy(true);
    try {
      await work();
    } catch (e) {
      toast.error(failed, reasonOf(e));
    } finally {
      setBusy(false);
    }
  };

  const ask = () =>
    during(async () => setAsking(await api.getSwitchOffEffects(workflowId)), `Couldn't switch off ${workflowName}`);

  const switchOff = () =>
    during(async () => {
      onTurned(await api.switchWorkflow(workflowId, false));
      setAsking(null);
      toast.success(`${workflowName} is switched off`);
    }, `Couldn't switch off ${workflowName}`);

  const switchOn = () =>
    during(async () => {
      const { triggers, ...view } = await api.switchWorkflow(workflowId, true);
      onTurned(view);
      const done = `${workflowName} is switched on`;
      if (!warnOfTrigger(done, triggers)) toast.success(done, onNote(triggers));
    }, `Couldn't switch on ${workflowName}`);

  const control = (
    <span className="inline-flex items-center gap-2">
      <label
        htmlFor={id}
        className={`text-[12px] font-medium ${allowed ? "cursor-pointer" : ""}`}
        style={{ color: on ? "var(--orchestr-ink)" : "var(--orchestr-ink-muted)" }}
      >
        {on ? "On" : "Off"}
      </label>
      <Switch
        id={id}
        aria-label="Workflow on or off"
        checked={on}
        pending={busy}
        onCheckedChange={allowed ? (next) => void (next ? switchOn() : ask()) : undefined}
        {...(!allowed && { "aria-disabled": true, className: "opacity-50 aria-disabled:cursor-not-allowed" })}
      />
    </span>
  );

  return (
    <>
      {allowed ? control : <Tooltip content={ENV_POINTER_GATE.switch}>{control}</Tooltip>}
      <ConfirmDialog
        open={asking !== null}
        title={`Switch off ${workflowName}?`}
        message="Nothing starts it until you switch it on again. What it misses isn't run later. You can still run it by hand."
        destructive
        confirmLabel={busy ? "Switching off…" : "Switch off"}
        busy={busy}
        onConfirm={() => void switchOff()}
        onCancel={() => setAsking(null)}
      >
        {asking && (
          <div className="mt-3 flex flex-col gap-1.5 text-[12.5px] empty:hidden" style={{ color: "var(--orchestr-ink)" }}>
            {asking.callers.length > 0 && <p className="m-0 [overflow-wrap:anywhere]">{callersText(asking.callers)}</p>}
            {asking.waiting_events > 0 && <p className="m-0">{waitingText(asking.waiting_events)}</p>}
            {asking.runs_under_way > 0 && (
              <p className="m-0">
                {asking.runs_under_way === 1
                  ? "1 run is under way and will finish."
                  : `${formatCount(asking.runs_under_way)} runs are under way and will finish.`}{" "}
                <Link href={`/workflows/${workflowId}/runs`} className="underline underline-offset-2">
                  See runs
                </Link>
              </p>
            )}
          </div>
        )}
      </ConfirmDialog>
    </>
  );
}
