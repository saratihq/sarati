"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useRef } from "react";
import * as api from "@/api/client";
import { RetryLink } from "@/components/ui/retry-link";
import { Switch } from "@/components/ui/switch";
import { SETTINGS_PAGE } from "@/lib/settingsRoutes";
import { useKeptSwitch } from "@/lib/useKeptSwitch";
import { useRetryHandBack } from "@/lib/useRetryHandBack";

/** What `focus` in the link of each of these emails names; a query, as a sign-in on the way keeps no `#`. */
const SPOT = "failure-emails";

/** The switch for the emails that say one workflow failed, shown only to whom they go; to an owner standing in for its maker it says why. Opened from an email's link, it takes focus. */
export default function WorkflowFailureEmails({ workflowId }: { workflowId: string }) {
  const load = useCallback(() => api.getWorkflowFailureEmails(workflowId), [workflowId]);
  const save = useCallback((next: boolean) => api.setWorkflowFailureEmails(workflowId, next), [workflowId]);
  const { kept, on, saving, error, read, failed, turn } = useKeptSwitch(load, save);
  const place = useRef<HTMLDivElement>(null);
  const handBack = useRetryHandBack(error === null, () => place.current);
  const shown = kept !== null && kept.sent_as !== null;
  const asked = useSearchParams().get("focus") === SPOT;

  useEffect(() => {
    if (shown && asked) place.current?.querySelector<HTMLElement>("button, a")?.focus();
  }, [shown, asked]);

  if (error !== null) {
    return (
      <Place ref={place}>
        <span role={handBack.retrying ? undefined : "alert"} style={{ color: "var(--orchestr-danger)" }}>
          {`Couldn't load your email setting. ${error}`}
        </span>
        <RetryLink retrying={handBack.retrying} onRetry={() => void handBack.run(read)} className="text-[12px]" />
      </Place>
    );
  }
  if (!shown) return null;
  if (kept.all_off) {
    return (
      <Place ref={place}>
        <span>
          Emails about failed workflows are off in{" "}
          <Link href={`${SETTINGS_PAGE.preferences}#email`} className="underline underline-offset-2" style={{ color: "var(--orchestr-ink)" }}>
            Preferences
          </Link>
          .
        </span>
      </Place>
    );
  }
  return (
    <Place ref={place}>
      <label htmlFor={`${SPOT}-switch`} className="cursor-pointer py-1">
        Email me when it fails
      </label>
      <Switch id={`${SPOT}-switch`} checked={on} pending={saving} onCheckedChange={(next) => void turn(next)} />
      {kept.sent_as === "owner" && (
        <p className="basis-full m-0 md:text-right" style={{ color: "var(--orchestr-ink-subtle)" }}>
          You&apos;re an owner, and the person who made this workflow can&apos;t be emailed.
        </p>
      )}
      {failed !== null && (
        <p role="alert" className="basis-full m-0 md:text-right" style={{ color: "var(--orchestr-danger)" }}>
          {`Couldn't save that. ${failed}`}
        </p>
      )}
    </Place>
  );
}

function Place({ ref, children }: { ref: React.Ref<HTMLDivElement>; children: React.ReactNode }) {
  return (
    <div
      ref={ref}
      className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[12px] md:ml-auto md:justify-end"
      style={{ color: "var(--orchestr-ink-muted)" }}
    >
      {children}
    </div>
  );
}
