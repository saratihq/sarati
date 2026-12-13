"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Mail, SlidersHorizontal } from "lucide-react";
import { setActiveOrgId } from "@/api/client";
import { Button } from "@/components/ui/button";
import { RetryRegion } from "@/components/ui/retry-region";
import { SettingsRowHeader } from "@/components/ui/settings-row";
import { ROW_PADDING, SettingsCard, SettingsList, SettingsPageHead, SettingsSection, SettingsSkeleton } from "@/components/ui/settings-section";
import { useDocumentTitle } from "@/lib/useDocumentTitle";
import { useAuth } from "@/store/useAuth";
import { activeOrgOf, useOrgs } from "@/store/useOrgs";

const CONNECTIONS = "/integrations?picker=0";

function IdentityRow({ tile, strong, label, value }: { tile: React.ReactNode; strong?: boolean; label: string; value: string }) {
  return (
    <div className={`${ROW_PADDING} flex items-center gap-4`}>
      <div
        aria-hidden
        className="w-10 h-10 rounded-lg flex items-center justify-center shrink-0 text-sm font-semibold max-[560px]:hidden"
        style={
          strong
            ? { background: "var(--orchestr-accent-tint-strong)", color: "var(--orchestr-ink)" }
            : { background: "var(--orchestr-accent-tint)", color: "var(--orchestr-ink-muted)" }
        }
      >
        {tile}
      </div>
      <div className="flex-1 min-w-0">
        <p className="text-xs m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
          {label}
        </p>
        <p className="text-sm mt-0.5 mb-0 break-words" style={{ color: "var(--orchestr-ink)" }}>
          {value}
        </p>
      </div>
    </div>
  );
}

function Identity() {
  const user = useAuth((s) => s.user);
  const loadMe = useAuth((s) => s.loadMe);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    await loadMe();
    setFailed(!useAuth.getState().user);
  }, [loadMe]);

  useEffect(() => {
    if (useAuth.getState().user) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the mount fetch; state is set after its await
    void load();
  }, [load]);

  return (
    <RetryRegion error={failed && !user ? "Couldn't load your profile" : null} onRetry={load}>
      {user ? (
        <SettingsList>
          <IdentityRow tile={user.name.charAt(0).toUpperCase() || "?"} strong label="Name" value={user.name} />
          <IdentityRow tile={<Mail size={16} />} label="Email" value={user.email} />
        </SettingsList>
      ) : (
        <SettingsSkeleton label="Loading your profile" />
      )}
    </RetryRegion>
  );
}

function PersonalWorkspace() {
  const router = useRouter();
  const loaded = useOrgs((s) => s.loaded);
  const active = useOrgs(activeOrgOf);
  const elsewhere = loaded && active && !active.is_personal ? active : null;

  const open = () => {
    if (!elsewhere) return router.push(CONNECTIONS);
    setActiveOrgId(null);
    window.location.assign(CONNECTIONS);
  };

  return (
    <SettingsCard>
      <SettingsRowHeader
        icon={<SlidersHorizontal size={16} />}
        label="Connections and environments"
        detail="Your connected accounts, and which account prod, staging and the rest run as."
      >
        <Button variant="secondary" size="sm" onClick={open}>
          {elsewhere ? "Switch and open" : "Open"}
        </Button>
      </SettingsRowHeader>
      {elsewhere && (
        <p className="text-[11px] mt-3 mb-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
          {`You're working in ${elsewhere.name}. Opening this switches you to your personal workspace.`}
        </p>
      )}
    </SettingsCard>
  );
}

/** Settings → Profile: who you're signed in as, and the workspace that's only yours. */
export default function ProfileSettingsPage() {
  useDocumentTitle("Profile", "Settings");
  return (
    <>
      <SettingsPageHead title="Profile" description="Who you're signed in as, and the workspace that's only yours." />
      <SettingsSection id="profile" title="Name and email">
        <Identity />
      </SettingsSection>
      <SettingsSection id="personal-workspace" title="Personal workspace">
        <PersonalWorkspace />
      </SettingsSection>
    </>
  );
}
