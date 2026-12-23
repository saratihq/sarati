"use client";

import { Clock, MessageCircle, Webhook, Zap } from "lucide-react";
import type { TriggerActivationHealth } from "@/api/client";
import { formatCount, formatDateTime } from "@/lib/format";
import { healthView, scoped, troubleText, type HealthView } from "@/lib/triggerHealth";
import { findTriggerNode, isManualTrigger, triggerKindLabel } from "@/lib/triggerKind";

// Live, in trouble in some or every environment, or not live yet.
function statusOf(
  manual: boolean,
  liveVersion: number | null,
  hasUnpublished: boolean,
  runtime: HealthView | null,
): { dot: string; text: string } {
  if (manual) return { dot: "var(--orchestr-ink-subtle)", text: "Runs on demand — never fires on its own" };
  if (liveVersion == null) {
    return { dot: "var(--orchestr-warning)", text: "Not live yet — publish a version to start it" };
  }
  const trouble = troubleText(runtime);
  if (trouble) return { dot: "var(--orchestr-warning)", text: trouble };
  return {
    dot: "var(--orchestr-success)",
    text: hasUnpublished ? "Live — head has unpublished changes" : "Live",
  };
}

// What its state means for the runs it starts, one line each.
function notesOf({ troubles, moreWaiting, leftOut }: HealthView): string[] {
  const notes: string[] = [];
  if (troubles.failing.environments.length > 0) {
    notes.push(`${scoped("No runs start", troubles.failing)} until a check works.`);
  }
  if (troubles.refusing.environments.length > 0) {
    notes.push(`${scoped("No runs start", troubles.refusing)} until a version that can run is live.`);
  }
  if (troubles.waiting.environments.length > 0) {
    notes.push(`${scoped("What is waiting", troubles.waiting)} starts by itself once there is room.`);
  }
  if (moreWaiting.environments.length > 0) {
    notes.push(`${scoped("More are waiting", moreWaiting)}. They start at the next checks.`);
  }
  for (const { environment, at, after } of leftOut) {
    const where = environment ? ` in ${environment}` : "";
    notes.push(
      `On ${formatDateTime(at)}${where}, the app listed more than ${formatCount(after)} items at once. The ones after that were left out.`,
    );
  }
  return notes;
}

/** Read-only trigger indicator for the overview — the trigger is configured on the canvas. */
export default function TriggerActivationCard({
  nodes,
  liveVersion,
  hasUnpublished,
  health,
}: {
  nodes: Array<Record<string, unknown>> | null;
  liveVersion: number | null;
  hasUnpublished: boolean;
  health?: TriggerActivationHealth[] | null;
}) {
  const trigger = findTriggerNode(nodes);
  if (!trigger) return null;

  const nodeType = typeof trigger.node_type === "string" ? trigger.node_type : undefined;
  const label = triggerKindLabel(nodeType);
  const manual = isManualTrigger(nodeType);
  const Icon =
    nodeType === "orchestr:webhook"
      ? Webhook
      : nodeType === "orchestr:schedule"
        ? Clock
        : nodeType === "orchestr:chat"
          ? MessageCircle
          : Zap;

  // Manual triggers never poll — they have no runtime health to show.
  const runtime = manual ? null : healthView(health ?? null);
  // Save ≠ Live: manual never auto-fires; anything else is live only once a version carrying it is published.
  const status = statusOf(manual, liveVersion, hasUnpublished, runtime);

  return (
    <section
      className="rounded-xl p-4"
      style={{ background: "var(--orchestr-surface-card)", border: "1px solid var(--orchestr-line)" }}
      aria-label="Trigger"
    >
      <div className="flex items-center justify-between mb-2.5">
        <h3 className="text-[13px] font-semibold m-0" style={{ color: "var(--orchestr-ink)" }}>
          Trigger
        </h3>
        <span className="text-[10.5px]" style={{ color: "var(--orchestr-ink-subtle)" }}>
          Set it on the canvas
        </span>
      </div>

      <div className="flex items-center gap-2 mb-2">
        <div
          className="w-8 h-8 rounded-[10px] flex items-center justify-center shrink-0"
          style={{ background: "var(--orchestr-surface-raised)", border: "1px solid var(--orchestr-line)" }}
        >
          <Icon size={15} style={{ color: "var(--orchestr-ink-muted)" }} />
        </div>
        <div className="min-w-0">
          <div className="text-[10px] leading-tight" style={{ color: "var(--orchestr-ink-subtle)" }}>
            How it starts
          </div>
          <div className="text-[13px] font-medium leading-tight truncate" style={{ color: "var(--orchestr-ink)" }} title={label}>
            {label}
          </div>
        </div>
      </div>

      <div className="flex items-center gap-1.5">
        <span className="w-2 h-2 rounded-full shrink-0" style={{ background: status.dot }} aria-hidden />
        <span className="text-[11px]" style={{ color: "var(--orchestr-ink-muted)" }}>
          {status.text}
        </span>
      </div>

      {runtime && (
        <div className="mt-1.5 flex flex-col gap-1 empty:hidden">
          {runtime.heldBack.map((h, i) => (
            <span
              key={`${h.environment}-${i}`}
              className="text-[11px] leading-snug"
              style={{ color: "var(--orchestr-warning)" }}
            >
              {h.reason}
            </span>
          ))}
          {runtime.checked && (
            <span className="text-[11px]" style={{ color: "var(--orchestr-ink-subtle)" }}>
              {runtime.checked}
            </span>
          )}
          {runtime.errors.map((error, i) => (
            <span
              key={i}
              className="text-[11px] leading-snug [overflow-wrap:anywhere]"
              style={{ color: "var(--orchestr-danger)" }}
            >
              Trigger error: {error.environment ? `${error.environment}: ` : ""}
              {error.reason}
            </span>
          ))}
          {notesOf(runtime).map((note) => (
            <span key={note} className="text-[11px] leading-snug" style={{ color: "var(--orchestr-ink-muted)" }}>
              {note}
            </span>
          ))}
        </div>
      )}
    </section>
  );
}
