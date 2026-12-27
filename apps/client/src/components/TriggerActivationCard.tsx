"use client";

import { Clock, MessageCircle, Webhook, Zap } from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useRef, type ReactNode } from "react";
import type { TriggerActivationHealth, WorkflowSwitchView } from "@/api/client";
import ActedThrough from "@/components/ActedThrough";
import { formatCount, formatDateTime } from "@/lib/format";
import { scheduleInWords, scheduleOf } from "@/lib/schedule";
import { healthView, scoped, troubleText, type HealthView } from "@/lib/triggerHealth";
import { findTriggerNode, isManualTrigger, triggerKindLabel } from "@/lib/triggerKind";
import OpenEnvironmentsLink from "./OpenEnvironmentsLink";
import RefusedKeyNotice from "./RefusedKeyNotice";

type OffView = Pick<WorkflowSwitchView, "off_since" | "off_by" | "off_made_by">;

// Live, in trouble in some or every environment, or not live yet; off comes before what its triggers last said.
function statusOf(
  manual: boolean,
  liveVersion: number | null,
  hasUnpublished: boolean,
  runtime: HealthView | null,
  switched: OffView | null,
  canPublish: boolean,
): { dot: string; text: ReactNode } {
  if (switched?.off_since) {
    return {
      dot: "var(--orchestr-ink-subtle)",
      text: (
        <>
          Off since {formatDateTime(switched.off_since)}
          {switched.off_by && `, by ${switched.off_by}`}
          <ActedThrough madeBy={switched.off_made_by} />
        </>
      ),
    };
  }
  if (manual) return { dot: "var(--orchestr-ink-subtle)", text: "Runs on demand — never fires on its own" };
  if (liveVersion == null) {
    return { dot: "var(--orchestr-warning)", text: canPublish ? "Not live yet — publish a version to start it" : "Not live yet. An owner or admin publishes it." };
  }
  const trouble = troubleText(runtime);
  if (trouble) return { dot: "var(--orchestr-warning)", text: trouble };
  return {
    dot: "var(--orchestr-success)",
    text: hasUnpublished ? "Live — the newest version isn't published yet" : "Live",
  };
}

const inEnvironment = (environment: string | null): string => (environment ? ` in ${environment}` : "");

// What became of the events its app sent while the workspace had no room, one line each.
function eventNotesOf({ waitingEvents, turnedAway, thrownAway }: HealthView): string[] {
  return [
    ...waitingEvents.map(({ environment, count, since }) => {
      const events = count === 1 ? "1 event is" : `${formatCount(count)} events are`;
      return `${events} waiting${inEnvironment(environment)}, the oldest since ${formatDateTime(since)}.`;
    }),
    ...turnedAway.map(({ environment, since, last }) => {
      const [from, to] = [formatDateTime(since), formatDateTime(last)];
      const when = from === to ? `On ${from}` : `Between ${from} and ${to}`;
      return `${when}${inEnvironment(environment)}, events could neither start nor wait, so the app was told to send them again later. Some may be missing.`;
    }),
    ...thrownAway.map(({ environment, at, count }) => {
      const events = count === 1 ? "1 waiting event was" : `${formatCount(count)} waiting events were`;
      return `On ${formatDateTime(at)}${inEnvironment(environment)}, the trigger or its account changed, so ${events} thrown away.`;
    }),
  ];
}

// What its state means for the runs it starts, one line each.
function notesOf(view: HealthView): string[] {
  const { troubles, untilChecked, untilSetUp, untilPublished, moreWaiting, leftOut } = view;
  const notes: string[] = [];
  if (untilChecked.environments.length > 0) {
    notes.push(`${scoped("No runs start", untilChecked)} until a check works.`);
  }
  if (untilSetUp.environments.length > 0) {
    notes.push(`${scoped("No runs start", untilSetUp)} until it can be set up at its app again.`);
  }
  if (untilPublished.environments.length > 0) {
    notes.push(`${scoped("No runs start", untilPublished)} until a version that can run is live.`);
  }
  if (troubles.waiting.environments.length > 0) {
    notes.push(`${scoped("What is waiting", troubles.waiting)} starts by itself once there is room.`);
  }
  if (moreWaiting.environments.length > 0) {
    notes.push(`${scoped("More are waiting", moreWaiting)}. They start at the next checks.`);
  }
  for (const { environment, at, after } of leftOut) {
    notes.push(
      `On ${formatDateTime(at)}${inEnvironment(environment)}, the app listed more than ${formatCount(after)} items at once. The ones after that were left out.`,
    );
  }
  return [...notes, ...eventNotesOf(view)];
}

/** What `focus` in the link of an email about a trigger names; a query, as a sign-in on the way keeps no `#`. */
const SPOT = "trigger";

/** Read-only trigger indicator for the overview, with the way to the editor, where the trigger is set. Opened from an email's link, it takes focus. */
export default function TriggerActivationCard({
  workflowId,
  nodes,
  liveVersion,
  hasUnpublished,
  switched = null,
  health,
  canPublish = true,
}: {
  workflowId: string;
  nodes: Array<Record<string, unknown>> | null;
  liveVersion: number | null;
  hasUnpublished: boolean;
  /** How the workflow's switch stands; null while unknown. */
  switched?: OffView | null;
  health?: TriggerActivationHealth[] | null;
  /** Whether this person may publish. */
  canPublish?: boolean;
}) {
  const trigger = findTriggerNode(nodes);
  const place = useRef<HTMLElement>(null);
  const asked = useSearchParams()?.get("focus") === SPOT;
  const shown = trigger !== null;

  useEffect(() => {
    if (shown && asked) place.current?.focus();
  }, [shown, asked]);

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

  // Manual triggers have no runtime health to show, and nor does a workflow that is off.
  const runtime = manual || switched?.off_since ? null : healthView(health ?? null);
  // Save ≠ Live: manual never auto-fires; anything else is live only once a version carrying it is published.
  const status = statusOf(manual, liveVersion, hasUnpublished, runtime, switched, canPublish);
  // Off, nothing is set up to tell its schedule: the newest version does, while that is the live one.
  const kept =
    switched?.off_since && nodeType === "orchestr:schedule" && liveVersion != null && !hasUnpublished
      ? scheduleInWords(scheduleOf((trigger.parameters ?? {}) as Record<string, unknown>))
      : null;

  return (
    <section
      ref={place}
      tabIndex={-1}
      className="rounded-xl p-4"
      style={{ background: "var(--orchestr-surface-card)", border: "1px solid var(--orchestr-line)" }}
      aria-label="Trigger"
    >
      <div className="flex items-center justify-between gap-2 mb-2.5">
        <h3 className="text-[13px] font-semibold m-0" style={{ color: "var(--orchestr-ink)" }}>
          Trigger
        </h3>
        <Link
          href={`/workflows/${workflowId}/edit`}
          className="text-[11px] underline underline-offset-2"
          style={{ color: "var(--orchestr-ink-muted)" }}
        >
          Change it in the editor
        </Link>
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

      {kept && (
        <p className="m-0 mt-1.5 text-[11px] leading-snug" style={{ color: "var(--orchestr-ink-muted)" }}>
          {kept}
        </p>
      )}

      {runtime && (
        <div className="mt-1.5 flex flex-col gap-1 empty:hidden">
          {runtime.schedules.map(({ environment, words, next }) => (
            <span key={environment} className="text-[11px] leading-snug" style={{ color: "var(--orchestr-ink-muted)" }}>
              {environment ? `${environment}: ${words}` : words}
              {next && <span className="block">{next}</span>}
            </span>
          ))}
          {runtime.heldBack.map((h, i) => (
            <span
              key={`${h.environment}-${i}`}
              className="text-[11px] leading-snug"
              style={{ color: "var(--orchestr-warning)" }}
            >
              {h.reason}
            </span>
          ))}
          {runtime.refusedKeys.map(({ environments, refused }) => (
            <div
              key={`${refused.connection_id}-${refused.note}`}
              className="text-[11px] leading-snug"
              style={{ color: "var(--orchestr-danger)" }}
            >
              <RefusedKeyNotice refused={refused} where={environments?.join(", ")} />
            </div>
          ))}
          {runtime.wantsAccount && <OpenEnvironmentsLink className="text-[11px] self-start" />}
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
