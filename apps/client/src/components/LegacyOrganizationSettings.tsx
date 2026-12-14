"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { getActiveOrgId } from "@/api/client";
import { orgSettingsPage, SETTINGS_PAGE } from "@/lib/settingsRoutes";
import { useOrgs } from "@/store/useOrgs";
import { SaratiLoader } from "./SaratiLogo";

/** The old `/settings/organization`: the page of the organization you're working in, or Profile from your personal workspace. */
export default function LegacyOrganizationSettings() {
  const router = useRouter();

  useEffect(() => {
    let live = true;
    // The load drops a selection that is no longer yours first.
    void useOrgs
      .getState()
      .fetchOrgs()
      .then(() => {
        const active = getActiveOrgId();
        if (live) router.replace(active ? orgSettingsPage(active) : SETTINGS_PAGE.profile);
      });
    return () => {
      live = false;
    };
  }, [router]);

  return (
    <div className="flex items-center justify-center py-20">
      <SaratiLoader size={48} ariaLabel="Opening organization" />
    </div>
  );
}
