"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Rocket } from "lucide-react";
import * as api from "@/api/client";
import type { EnvPointer } from "@/api/client";
import { Button } from "@/components/ui/button";
import { RetryRegion } from "@/components/ui/retry-region";
import { Tooltip } from "@/components/ui/term";
import { ENV_POINTER_GATE } from "@/store/useOrgs";
import { getTagColor, OFF_TAG_COLOR } from "@/lib/envPresentation";

const CARD_STYLE = {
  background: "var(--orchestr-surface-card)",
  border: "1px solid var(--orchestr-line)",
} as const;

interface EnvironmentsRailProps {
  workflowId: string;
  /** Bumped by the parent after feed mutations (deploys, rollbacks) — refetch. */
  refreshKey: number;
  /** The workflow is switched off, so what is live waits for it to be switched on. */
  off?: boolean;
  /** Runs beside this rail's own load when its Retry is pressed, for what the page couldn't load at the same time. */
  onRetry?: () => void;
  /** Opens the parent's Publish dialog (field-diff release). */
  onRequestPublish?: () => void;
  /** Gate: false when the member can't move the live pointer, so Publish disables with a why. */
  canPublish?: boolean;
}

export default function EnvironmentsRail({
  workflowId,
  refreshKey,
  off = false,
  onRetry,
  onRequestPublish,
  canPublish = true,
}: EnvironmentsRailProps) {
  // Save ≠ Live: `live` is the version the active pointer names, `draft` is the highest-numbered.
  const [runtime, setRuntime] = useState<{
    live: number | null;
    draft: number | null;
    pointers: EnvPointer[];
  } | null>(null);

  const [failed, setFailed] = useState(false);

  const [lastId, setLastId] = useState(workflowId);
  if (workflowId !== lastId) {
    setLastId(workflowId);
    setRuntime(null);
    setFailed(false);
  }

  const lastAsked = useRef(0);
  const load = useCallback(async () => {
    const asked = ++lastAsked.current;
    try {
      const res = await api.listVersions(workflowId, "main");
      if (asked !== lastAsked.current) return;
      const versions = res.versions ?? [];
      const head = versions.reduce(
        (a, b) => (a === null || b.version_number > a.version_number ? b : a),
        null as (typeof versions)[number] | null,
      );
      const liveV = res.active_version_id
        ? (versions.find((v) => v.id === res.active_version_id) ?? null)
        : null;
      setRuntime({
        live: liveV?.version_number ?? null,
        draft: head?.version_number ?? null,
        pointers: res.env_pointers ?? [],
      });
      setFailed(false);
    } catch {
      if (asked !== lastAsked.current) return;
      setRuntime(null);
      setFailed(true);
    }
  }, [workflowId]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- its state is set only once the fetch answers
    void load();
  }, [load, refreshKey]);

  const retry = () => {
    onRetry?.();
    return load();
  };

  const live = runtime?.live ?? null;
  const draft = runtime?.draft ?? null;
  const unpublished =
    draft != null && (live == null || draft > live);
  // One environment keeps the single "Live" line; more than one renders the per-env list.
  const pointers = runtime?.pointers ?? [];
  const multiEnv = pointers.length > 1;
  const running = live != null && !off;
  return (
    <div className="space-y-4 min-w-0">
      <div>
        <div
          className="text-[11px] uppercase tracking-[1px] font-semibold mb-2"
          style={{ color: "var(--orchestr-ink-muted)" }}
        >
          Runtime
        </div>
        <div className="rounded-xl p-3.5" style={CARD_STYLE}>
          <RetryRegion error={failed ? "Couldn't load what runs." : null} onRetry={retry}>
            {runtime === null ? (
              <div className="text-[12px]" style={{ color: "var(--orchestr-ink-subtle)" }}>
                Loading…
              </div>
            ) : (
              <Link
                href={`/workflows/${workflowId}/runs`}
                className="flex items-center gap-2 group"
              >
                <span
                  className="w-1.5 h-1.5 rounded-full"
                  style={{ background: running ? "var(--orchestr-success)" : "var(--orchestr-ink-subtle)" }}
                />
                <span
                  className="text-[12px] font-semibold group-hover:underline underline-offset-2"
                  style={{ color: "var(--orchestr-ink)" }}
                >
                  {off ? "Off" : live != null ? "Live on Sarati" : "Not live yet"}
                </span>
                {!multiEnv && live != null && (
                  <span
                    className="text-[12px] font-mono font-semibold"
                    style={{ color: "var(--orchestr-ink)" }}
                  >
                    v{live}
                  </span>
                )}
                {off && (multiEnv || live != null) && (
                  <span className="text-[12px]" style={{ color: "var(--orchestr-ink-muted)" }}>
                    {multiEnv ? "These come back when you switch it on" : "comes back when you switch it on"}
                  </span>
                )}
                <span
                  className="text-[11px] ml-auto opacity-0 group-hover:opacity-100 transition-opacity"
                  style={{ color: "var(--orchestr-ink-subtle)" }}
                >
                  Runs →
                </span>
              </Link>
            )}
          </RetryRegion>
          {multiEnv && (
            <div className="mt-2 space-y-1.5">
              {pointers.map((p) => {
                const color = off ? OFF_TAG_COLOR : getTagColor(p.environment);
                return (
                  <div
                    key={p.environment}
                    className="flex items-center gap-2 text-[12px]"
                  >
                    <span
                      className="text-[9px] py-[1px] px-1.5 rounded font-semibold uppercase"
                      style={{ background: color.bg, color: color.text }}
                    >
                      {p.environment}
                    </span>
                    {!off && (
                      <span style={{ color: "var(--orchestr-ink-muted)" }}>
                        runs
                      </span>
                    )}
                    <span
                      className="font-mono font-semibold"
                      style={{ color: "var(--orchestr-ink)" }}
                    >
                      v{p.version_number}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
          {unpublished && draft != null ? (
            <div className="mt-2.5 flex items-center gap-2 flex-wrap">
              <span
                className="text-[11px]"
                style={{ color: "var(--orchestr-ink-subtle)" }}
              >
                latest on main: v{draft}
              </span>
              {onRequestPublish &&
                (canPublish ? (
                  <Button variant="ghost" size="xs" onClick={onRequestPublish}>
                    <Rocket size={11} />
                    Publish
                  </Button>
                ) : (
                  <Tooltip content={ENV_POINTER_GATE.publish}>
                    <Button variant="ghost" size="xs" disabled>
                      <Rocket size={11} />
                      Publish
                    </Button>
                  </Tooltip>
                ))}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
