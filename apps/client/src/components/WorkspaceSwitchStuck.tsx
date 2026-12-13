"use client";

import type { OrgSummary } from "@/api/client";
import { Button } from "@/components/ui/button";
import { orgLabel } from "@/store/useOrgs";

/** A page that couldn't switch to the workspace it belongs to: which one, why it matters, and Try again. */
export function WorkspaceSwitchStuck({ org, why, Heading = "h1" }: { org: OrgSummary; why: string; Heading?: "h1" | "h2" }) {
  return (
    <>
      <Heading className="text-[15px] font-semibold m-0" style={{ color: "var(--orchestr-ink)" }}>
        {`Couldn't switch to ${orgLabel(org)}`}
      </Heading>
      <p className="text-[13px] m-0" style={{ color: "var(--orchestr-ink-muted)" }}>
        {why}
      </p>
      <Button variant="secondary" size="sm" className="mt-1" onClick={() => window.location.reload()}>
        Try again
      </Button>
    </>
  );
}
