"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import * as api from "@/api/client";
import type { OrgSummary } from "@/api/client";
import { Button } from "@/components/ui/button";
import { SettingsCard } from "@/components/ui/settings-section";
import { SETTINGS_PAGE } from "@/lib/settingsRoutes";
import { useDocumentTitle } from "@/lib/useDocumentTitle";
import { openIn, takeSwitchNote, type SwitchNote } from "@/lib/workspaceSwitch";
import { useAuth } from "@/store/useAuth";
import { useOrgs } from "@/store/useOrgs";
import { OrgSettings } from "./org-settings/OrgSettings";
import { SaratiLoader } from "./SaratiLogo";
import { WorkspaceSwitchStuck } from "./WorkspaceSwitchStuck";

// A retry refused at once would otherwise flash the loader too briefly to see it ran.
const RETRY_MIN_LOADER_MS = 500;

type View =
  | { kind: "failed" }
  | { kind: "unavailable"; why: string }
  | { kind: "personal" }
  | { kind: "stuck"; org: OrgSummary }
  | { kind: "open" };

const GONE_OR_LEFT = "It was deleted, or you're no longer a member. An owner or admin can invite you again.";

async function whyUnavailable(orgId: string): Promise<string> {
  try {
    await api.listOrgMembers(orgId);
  } catch (e) {
    if (e instanceof api.ApiError && e.status === 404) return "It doesn't exist — it may have been deleted.";
    if (e instanceof api.ApiError && e.status === 403) return "You aren't a member of it. An owner or admin can invite you.";
  }
  return GONE_OR_LEFT;
}

function Loading() {
  return (
    <div className="flex items-center justify-center py-20">
      <SaratiLoader size={48} ariaLabel="Opening organization" />
    </div>
  );
}

function OrgsNotLoaded({ retried, onRetry }: { retried: boolean; onRetry: () => void }) {
  return (
    <div role="alert" className="flex flex-col items-center justify-center gap-3 py-20 text-center">
      <h2 className="text-[15px] font-semibold m-0" style={{ color: "var(--orchestr-ink)" }}>
        Couldn&apos;t load your workspaces
      </h2>
      <p className="text-[13px] m-0" style={{ color: "var(--orchestr-ink-muted)" }}>
        Sarati&apos;s server didn&apos;t answer as expected. Try again in a moment.
      </p>
      {/* A retry unmounts the button behind the loader, so a failed one hands focus back. */}
      <Button variant="secondary" size="sm" className="mt-1" autoFocus={retried} onClick={onRetry}>
        Try again
      </Button>
    </div>
  );
}

function Unavailable({ why }: { why: string }) {
  return (
    <SettingsCard>
      <div role="alert">
        <h2 className="text-sm font-medium m-0" style={{ color: "var(--orchestr-ink)" }}>
          This organization isn&apos;t available
        </h2>
        <p className="text-xs mt-1 mb-0" style={{ color: "var(--orchestr-ink-muted)" }}>
          {why}
        </p>
      </div>
      <Button variant="secondary" size="sm" className="mt-4" asChild>
        <Link href={SETTINGS_PAGE.profile}>Go to Profile</Link>
      </Button>
    </SettingsCard>
  );
}

/** Settings → an organization's page: opens in place when it is the one you're working in, switches you into it when it's another of yours (ADR 100), and says why when you can't open it. */
export default function OrganizationSettingsPage({ orgId }: { orgId: string }) {
  const router = useRouter();
  const org = useOrgs((s) => s.orgs.find((o) => o.id === orgId) ?? null);
  const orgsLoaded = useOrgs((s) => s.loaded);
  const me = useAuth((s) => s.user);
  const [attempt, setAttempt] = useState(0);
  const [decided, setDecided] = useState<{ orgId: string; attempt: number; view: View } | null>(null);
  const taken = useRef<{ orgId: string; note: Partial<SwitchNote> | null } | null>(null);
  useDocumentTitle(org?.name ?? "Organization", "Settings");

  useEffect(() => {
    if (taken.current?.orgId !== orgId) taken.current = { orgId, note: takeSwitchNote() };
    const { note } = taken.current;
    let live = true;
    const settle = (view: View) => live && setDecided({ orgId, attempt, view });
    const shown = attempt > 0 ? new Promise((resolve) => setTimeout(resolve, RETRY_MIN_LOADER_MS)) : null;
    void useOrgs.getState().fetchOrgs({ force: true }).then(async () => {
      if (!live) return;
      const state = useOrgs.getState();
      if (!state.loaded) {
        await shown;
        return settle({ kind: "failed" });
      }
      const found = state.orgs.find((o) => o.id === orgId);
      if (!found) return settle({ kind: "unavailable", why: await whyUnavailable(orgId) });
      if (found.is_personal) return settle({ kind: "personal" });
      const outcome = openIn(found, `organization:${orgId}`, note);
      if (outcome !== "switching") settle(outcome === "open" ? { kind: "open" } : { kind: "stuck", org: found });
    });
    if (!useAuth.getState().user) void useAuth.getState().loadMe();
    return () => {
      live = false;
    };
  }, [attempt, orgId]);

  const view = decided?.orgId === orgId ? decided.view : null;
  const personal = view?.kind === "personal";
  useEffect(() => {
    if (personal) router.replace(SETTINGS_PAGE.profile);
  }, [personal, router]);

  const failed = view?.kind === "failed" && decided?.attempt === attempt;
  if (failed && orgsLoaded) setAttempt(attempt + 1);

  if (failed) {
    return <OrgsNotLoaded retried={attempt > 0} onRetry={() => setAttempt((n) => n + 1)} />;
  }
  if (view?.kind === "unavailable") return <Unavailable why={view.why} />;
  if (view?.kind === "stuck") {
    return (
      <div className="flex flex-col items-center gap-3 py-20 text-center">
        <WorkspaceSwitchStuck org={view.org} why="Its settings open while you're working in it." Heading="h2" />
      </div>
    );
  }
  if (view?.kind === "open") {
    return org ? <OrgSettings key={org.id} org={org} myUserId={me?.id ?? null} /> : <Unavailable why={GONE_OR_LEFT} />;
  }
  return <Loading />;
}
