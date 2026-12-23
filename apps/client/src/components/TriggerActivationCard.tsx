"use client";

import { Clock, MessageCircle, Webhook, Zap } from "lucide-react";
import type { TriggerActivationHealth } from "@/api/client";
import { timeAgo } from "@/lib/format";
import { findTriggerNode, isManualTrigger, triggerKindLabel } from "@/lib/triggerKind";

/** The environments some of a trigger's activations are in, and whether that is every one. */
interface Scope {
  environments: string[];
  everywhere: boolean;
}

interface HealthView {
  /** When the activations running unheld were last polled or sent an event; null when nothing records either. */
  checked: string | null;
  /** The environments whose account holds the trigger back or holds it, and each one's reason, which names its fix. */
  heldBack: Array<{ environment: string; reason: string }>;
  /** Where it takes no events. */
  notListening: Scope;
  /** Where it is held while still taking what its app sends. */
  held: Scope;
  /** Where its last check failed, so it starts nothing until one works. */
  failing: Scope;
  /** Where its last check found more than the workspace may run at once. */
  waiting: Scope;
  errors: string[];
}

function scopeOf(some: TriggerActivationHealth[], all: TriggerActivationHealth[]): Scope {
  return { environments: [...new Set(some.map((h) => h.environment))], everywhere: some.length === all.length };
}

const POLLED_KINDS = new Set<TriggerActivationHealth["kind"]>(["polling", "schedule"]);

/** The latest poll or event. A webhook or chat is never polled and its calls aren't recorded here, so it has none. */
function lastSign(running: TriggerActivationHealth[]): string | null {
  const latest = running
    .filter((h) => h.last_polled_at)
    .reduce<TriggerActivationHealth | null>((a, b) => (a && a.last_polled_at! > b.last_polled_at! ? a : b), null);
  if (latest) {
    return `${POLLED_KINDS.has(latest.kind) ? "Last checked" : "Last event"} ${timeAgo(latest.last_polled_at)}`;
  }
  return running.some((h) => POLLED_KINDS.has(h.kind)) ? "Not polled yet" : null;
}

/** Runtime health across ACTIVE activations: where it listens, why any is held back or held, the most recent poll of those running unheld, where its checks fail, and each one's last failure. */
function healthView(health: TriggerActivationHealth[] | null): HealthView | null {
  const active = (health ?? []).filter((h) => h.active);
  if (active.length === 0) return null;

  // A held or held-back activation's last_error is why, never a failed run.
  const heldBack = active
    .filter((h) => h.held_back_by_slot)
    .map((h) => ({ environment: h.environment, reason: h.last_error ?? "" }));
  const notListening = scopeOf(active.filter((h) => !h.listening), active);
  const held = scopeOf(active.filter((h) => h.listening && h.held_back_by_slot), active);
  const running = active.filter((h) => !h.held_back_by_slot);
  const failed = running.filter((h) => h.last_error);
  // An app's event that couldn't start a run says nothing of the next one, so only a trigger we check is failing.
  const checks = failed.filter((h) => h.listening && POLLED_KINDS.has(h.kind));
  const failing = scopeOf(checks.filter((h) => h.status !== "at_run_limit"), active);
  const waiting = scopeOf(checks.filter((h) => h.status === "at_run_limit"), active);
  const multiEnv = new Set(active.map((h) => h.environment)).size > 1;
  const errors = failed.map((h) => `Trigger error: ${multiEnv ? `${h.environment}: ` : ""}${h.last_error}`);
  return { checked: lastSign(running), heldBack, notListening, held, failing, waiting, errors };
}

function scoped(text: string, scope: Scope): string {
  return scope.everywhere ? text : `${text} in ${scope.environments.join(", ")}`;
}

// Live, not listening, held by its environment's account, failing or waiting for runs to finish in some or every environment, or not live yet.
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
  if (runtime && runtime.notListening.environments.length > 0) {
    return { dot: "var(--orchestr-warning)", text: scoped("Not listening", runtime.notListening) };
  }
  if (runtime && runtime.held.environments.length > 0) {
    return { dot: "var(--orchestr-warning)", text: scoped("Held", runtime.held) };
  }
  if (runtime && runtime.failing.environments.length > 0) {
    return { dot: "var(--orchestr-warning)", text: scoped("Live, but its trigger is failing", runtime.failing) };
  }
  if (runtime && runtime.waiting.environments.length > 0) {
    return { dot: "var(--orchestr-warning)", text: scoped("Live, waiting for other runs to finish", runtime.waiting) };
  }
  return {
    dot: "var(--orchestr-success)",
    text: hasUnpublished ? "Live — head has unpublished changes" : "Live",
  };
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
              {error}
            </span>
          ))}
          {runtime.failing.environments.length > 0 && (
            <span className="text-[11px] leading-snug" style={{ color: "var(--orchestr-ink-muted)" }}>
              {scoped("No runs start", runtime.failing)} until a check works.
            </span>
          )}
          {runtime.waiting.environments.length > 0 && (
            <span className="text-[11px] leading-snug" style={{ color: "var(--orchestr-ink-muted)" }}>
              {scoped("What is waiting", runtime.waiting)} starts by itself once there is room.
            </span>
          )}
        </div>
      )}
    </section>
  );
}
