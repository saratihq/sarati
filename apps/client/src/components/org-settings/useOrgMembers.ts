"use client";

import { useCallback, useEffect, useState } from "react";
import * as api from "@/api/client";
import type { OrgMember } from "@/api/client";

/** An organization's members, null while loading, with the error that stopped a load and a reload. */
export function useOrgMembers(orgId: string) {
  const [members, setMembers] = useState<OrgMember[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      setMembers((await api.listOrgMembers(orgId)).members);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't load the members");
    }
  }, [orgId]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the mount fetch; state is set after its await
    void reload();
  }, [reload]);

  return { members, error, reload };
}
