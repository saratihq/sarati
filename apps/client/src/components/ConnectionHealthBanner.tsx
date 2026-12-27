"use client";

import { useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import { AlertTriangle } from "lucide-react";
import * as api from "@/api/client";
import type { Connection, RefusedKey, StepAccount } from "@/api/client";
import { isAppTriggerNode } from "@/lib/constants";
import { appDisplayName } from "@/lib/connections";
import RefusedKeyNotice from "./RefusedKeyNotice";

type Nodes = Record<string, unknown>[];

const inactive = (c: Connection): boolean => (c.status ?? "active") !== "active";

type ChoosingNode = { node_type?: unknown; metadata?: Record<string, unknown>; parameters?: Record<string, unknown> };

// The accounts steps choose, joined against the caller's own connections; unseen ones are skipped. A trigger listens as its environment's account, never one it names.
async function chosenBroken(nodes: Nodes): Promise<Connection[]> {
  const chosen = new Set(
    (nodes as ChoosingNode[]).flatMap((node) => {
      const id = node.parameters?.connectionId;
      return typeof id === "string" && id && !isAppTriggerNode(node.node_type, node.metadata) ? [id] : [];
    }),
  );
  const { connections } = await api.listConnections();
  return connections.filter((c) => chosen.has(c.id) && inactive(c));
}

// A step the run-as rule finds no active account for runs as your only one once that works again; `?app=` matches as the rule does.
async function onlyAccountBroken(steps: StepAccount[]): Promise<Connection[]> {
  const unserved = steps.filter((s) => s.state === "none");
  const apps = [...new Set(unserved.map((s) => s.app))];
  const broken = await Promise.all(
    apps.map(async (app) => {
      const managedOnly = unserved.every((s) => s.app !== app || s.managed_only);
      const { connections } = await api.listConnections(app);
      return connections.filter((c) => inactive(c) && (!managedOnly || c.auth_type === "managed"));
    }),
  );
  return broken.flat();
}

/** Warns when a step would run as a connection that isn't active — one it chose, or its only one, as the run-as rule answers. */
export default function ConnectionHealthBanner({ nodes, onKeyReplaced }: { nodes: Nodes | null; onKeyReplaced?: () => void }) {
  const [found, setFound] = useState<{ nodes: Nodes; broken: Connection[]; refused: RefusedKey[] } | null>(null);
  useEffect(() => {
    if (!nodes) return;
    let cancelled = false;
    const quiet = (): never[] => [];
    const load = async () => {
      const steps = await api.runAsAccounts({ nodes }).then((answer) => answer.steps, quiet);
      const halves = await Promise.all([chosenBroken(nodes).catch(quiet), onlyAccountBroken(steps).catch(quiet)]);
      if (cancelled) return;
      const refused = new Map(steps.flatMap((s) => s.refused_key ?? []).map((key) => [key.connection_id, key]));
      const broken = new Map(halves.flat().map((c) => [c.id, c]));
      setFound({ nodes, broken: [...broken.values()].filter((c) => !refused.has(c.id)), refused: [...refused.values()] });
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [nodes]);

  // An answer for another document never shows over this one.
  if (!found || found.nodes !== nodes) return null;
  return (
    <>
      {found.refused.map((key) => (
        <Warning key={key.connection_id}>
          <RefusedKeyNotice refused={key} onReplaced={onKeyReplaced} />
        </Warning>
      ))}
      {found.broken.length > 0 && <Broken connections={found.broken} />}
    </>
  );
}

function Broken({ connections: broken }: { connections: Connection[] }) {
  const names = [...new Set(broken.map((c) => c.display_name || appDisplayName(c.provider)))];
  const text =
    names.length === 1
      ? `The ${names[0]} connection needs attention`
      : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]} connections need attention`;
  const reasons = broken
    .map((c) => c.status_reason)
    .filter((r): r is string => typeof r === "string" && r.length > 0);

  return (
    <Warning title={reasons.join("\n")}>
      {text} —{" "}
      <Link href="/integrations" className="underline" style={{ color: "var(--orchestr-ink)" }}>
        fix {names.length === 1 ? "it" : "them"} in Integrations
      </Link>
      .
    </Warning>
  );
}

function Warning({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <div
      role="status"
      data-testid="connection-health-banner"
      className="flex items-center gap-2 py-2 px-3 rounded-lg mb-4"
      style={{ background: "var(--orchestr-warning-tint)", border: "1px solid var(--orchestr-warning)" }}
    >
      <AlertTriangle size={13} className="shrink-0" style={{ color: "var(--orchestr-warning)" }} />
      <div className="min-w-0 text-xs" style={{ color: "var(--orchestr-ink)" }} title={title}>
        {children}
      </div>
    </div>
  );
}
