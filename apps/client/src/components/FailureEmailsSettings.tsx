"use client";

import { useId } from "react";
import * as api from "@/api/client";
import { RetryRegion } from "@/components/ui/retry-region";
import { SettingsRowLine } from "@/components/ui/settings-row";
import { SettingsCard, SettingsSection, SettingsSkeleton } from "@/components/ui/settings-section";
import { Switch } from "@/components/ui/switch";
import { useKeptSwitch } from "@/lib/useKeptSwitch";

const UNAVAILABLE = {
  no_mail: "This Sarati isn't set up to send email.",
  turned_off: "This Sarati doesn't send these emails.",
} as const;

function lineOf({ unavailable, address_refused }: api.FailureEmailSetting): string {
  if (unavailable) return UNAVAILABLE[unavailable];
  if (address_refused) return "Your mail server refused our last email to you. Check your address under Profile, or ask whoever runs Sarati.";
  return "When a run its trigger started fails, or the trigger stops working. At most one a day for each workflow and environment.";
}

/** Preferences → Email: whether this person is emailed when a workflow of theirs fails; where the instance sends none it says so, with no switch. */
export default function FailureEmailsSettings() {
  const id = useId();
  const { kept, on, saving, error, read, failed, turn } = useKeptSwitch(api.getFailureEmails, api.setFailureEmails);
  return (
    <SettingsSection id="email" title="Email">
      <RetryRegion error={error} onRetry={read}>
        {kept === null ? (
          <SettingsSkeleton label="Loading your email settings" rows={1} />
        ) : (
          <SettingsCard>
            <div className="flex items-center justify-between gap-4">
              <div className="min-w-0">
                <label htmlFor={kept.unavailable ? undefined : id} className="text-sm font-medium" style={{ color: "var(--orchestr-ink)" }}>
                  When a workflow fails
                </label>
                <SettingsRowLine failed={failed !== null} className="text-xs mt-0.5 m-0">
                  {failed !== null
                    ? `Couldn't save that. ${failed}`
                    : lineOf(kept)}
                </SettingsRowLine>
              </div>
              {!kept.unavailable && <Switch id={id} checked={on} pending={saving} onCheckedChange={(next) => void turn(next)} />}
            </div>
          </SettingsCard>
        )}
      </RetryRegion>
    </SettingsSection>
  );
}
