import type { RunStatus } from "@/api/client";

// Status presentation — one source for the dot, label, and text color.
const STATUS_META: Record<RunStatus, { label: string; color: string }> = {
  completed: { label: "Completed", color: "var(--orchestr-success)" },
  error: { label: "Failed", color: "var(--orchestr-danger)" },
  cancelled: { label: "Cancelled", color: "var(--orchestr-ink-muted)" },
  running: { label: "Running", color: "var(--orchestr-ai-bright)" },
  waiting: { label: "Waiting", color: "var(--orchestr-warning)" },
};

// A dry run sent nothing, so it never borrows the word or the green of a run that did.
export function statusMeta(status: string, dry = false) {
  const meta = (STATUS_META as Record<string, { label: string; color: string }>)[status] ?? {
    label: status,
    color: "var(--orchestr-ink-muted)",
  };
  if (!dry) return meta;
  if (status === "completed") return { label: "Dry run", color: "var(--orchestr-ink-muted)" };
  if (status === "error") return { label: "Dry run failed", color: meta.color };
  return meta;
}

export function isActive(status: string): boolean {
  return status === "running" || status === "waiting";
}
