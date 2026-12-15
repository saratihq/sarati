"use client";

import { useEffect, useRef, useState } from "react";
import * as api from "@/api/client";
import type { OrgSummary } from "@/api/client";
import { openIn, takeSwitchNote, type SwitchNote } from "@/lib/workspaceSwitch";
import { useOrgs } from "@/store/useOrgs";
import { SaratiLoader } from "./SaratiLogo";
import { WorkspaceSwitchStuck } from "./WorkspaceSwitchStuck";

async function workflowWorkspace(workflowId: string): Promise<OrgSummary | null> {
  await useOrgs.getState().fetchOrgs({ held: true });
  if (!useOrgs.getState().loaded) return null;
  let orgId: string | null | undefined;
  try {
    orgId = (await api.getWorkflow(workflowId)).org_id;
  } catch {
    return null; // the page's own load reports it
  }
  if (!orgId) return null;
  const find = () => useOrgs.getState().orgs.find((o) => o.id === orgId);
  let org = find();
  if (!org) {
    await useOrgs.getState().fetchOrgs({ force: true });
    org = find();
  }
  return org ?? null;
}

/** Holds a workflow's pages until it knows the workflow's workspace, switching to it when it is another of yours; opens them unswitched when it can't tell. */
export default function WorkflowWorkspaceGate({
  workflowId,
  children,
}: {
  workflowId: string;
  children: React.ReactNode;
}) {
  const [decision, setDecision] = useState<{ workflowId: string; stuckOn: OrgSummary | null } | null>(null);
  const taken = useRef<{ workflowId: string; note: Partial<SwitchNote> | null } | null>(null);

  useEffect(() => {
    // Taken as the check starts, so a check abandoned mid-way leaves no note behind; dev's re-run reuses it.
    if (taken.current?.workflowId !== workflowId) taken.current = { workflowId, note: takeSwitchNote() };
    const { note } = taken.current;
    let live = true;
    void workflowWorkspace(workflowId).then((org) => {
      if (!live) return;
      const outcome = org ? openIn(org, `workflow:${workflowId}`, note) : "open";
      if (outcome === "open") setDecision({ workflowId, stuckOn: null });
      else if (outcome === "stuck") setDecision({ workflowId, stuckOn: org });
    });
    return () => {
      live = false;
    };
  }, [workflowId]);

  if (decision?.workflowId !== workflowId) {
    return (
      <div className="min-h-screen flex items-center justify-center" style={{ background: "var(--orchestr-surface)" }}>
        <SaratiLoader size={48} ariaLabel="Opening workflow" />
      </div>
    );
  }
  if (decision.stuckOn) {
    return (
      <div
        className="min-h-screen flex flex-col items-center justify-center gap-3 px-4 text-center"
        style={{ background: "var(--orchestr-surface)" }}
      >
        <WorkspaceSwitchStuck org={decision.stuckOn} why="This workflow belongs to that workspace." />
      </div>
    );
  }
  return children;
}
