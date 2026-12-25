"use client";

import Link from "next/link";
import { Layers } from "lucide-react";
import type { OrgSummary } from "@/api/client";
import ProviderKeysSettings from "@/components/ProviderKeysSettings";
import { Button } from "@/components/ui/button";
import { SettingsRowHeader } from "@/components/ui/settings-row";
import { SettingsCard, SettingsSection } from "@/components/ui/settings-section";
import { OrgAgents } from "./OrgAgents";
import { OrgDangerZone } from "./OrgDangerZone";
import { OrgHead } from "./OrgHead";
import { OrgMembers } from "./OrgMembers";
import { useOrgMembers } from "./useOrgMembers";

/** Everything about `org`, the organization you're working in: its name, members, agents, provider keys, environments and danger zone. */
export function OrgSettings({ org, myUserId }: { org: OrgSummary; myUserId: string | null }) {
  const members = useOrgMembers(org.id);
  return (
    <>
      <OrgHead org={org} members={members.members} />
      <OrgMembers org={org} myUserId={myUserId} members={members} />
      <OrgAgents org={org} myUserId={myUserId} />
      <ProviderKeysSettings org={org} id="provider-keys" />
      <SettingsSection id="environments" title="Environments">
        <SettingsCard>
          <SettingsRowHeader
            icon={<Layers size={16} />}
            label="Connections and environments"
            detail={`Which account each environment of ${org.name} uses.`}
          >
            <Button variant="secondary" size="sm" asChild>
              <Link href="/integrations?picker=0">Open</Link>
            </Button>
          </SettingsRowHeader>
        </SettingsCard>
      </SettingsSection>
      <OrgDangerZone org={org} members={members.members} membersFailed={members.error !== null} myUserId={myUserId} />
    </>
  );
}
