"use client";

import { SettingsPageHead, SettingsSection } from "@/components/ui/settings-section";
import { useDocumentTitle } from "@/lib/useDocumentTitle";
import { ThemePicker } from "./ThemePicker";

/** Settings → Preferences: how Sarati looks on this device. */
export default function PreferencesSettingsPage() {
  useDocumentTitle("Preferences", "Settings");
  return (
    <>
      <SettingsPageHead title="Preferences" description="How Sarati looks on this device." />
      <SettingsSection id="appearance" title="Appearance">
        <ThemePicker />
      </SettingsSection>
    </>
  );
}
