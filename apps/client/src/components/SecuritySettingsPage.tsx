"use client";

import { useState } from "react";
import { SettingsPageHead, SettingsSection } from "@/components/ui/settings-section";
import { useDocumentTitle } from "@/lib/useDocumentTitle";
import DeleteAccountSettings from "./DeleteAccountSettings";
import PasswordSettings from "./PasswordSettings";
import SessionsSettings from "./SessionsSettings";
import SignInSettings from "./SignInSettings";
import TwoStepSettings from "./TwoStepSettings";

/** Settings → Security: how you sign in, two-step verification, where you're signed in, and deleting your account. */
export default function SecuritySettingsPage() {
  useDocumentTitle("Security", "Settings");
  // Bumped by any change to the ways in: the password row, the provider rows, two-step and the device list each read it again.
  const [accountVersion, setAccountVersion] = useState(0);
  const changed = () => setAccountVersion((v) => v + 1);
  return (
    <>
      <SettingsPageHead
        title="Security"
        description="How you sign in, two-step verification, where you're signed in, and deleting your account."
      />
      <SettingsSection id="sign-in" title="How you sign in" className="has-[[data-sign-in-methods]:empty]:hidden">
        <SignInSettings version={accountVersion} onChanged={changed}>
          <PasswordSettings version={accountVersion} onChanged={changed} />
        </SignInSettings>
      </SettingsSection>
      <TwoStepSettings version={accountVersion} onChanged={changed} />
      <SessionsSettings version={accountVersion} />
      <DeleteAccountSettings />
    </>
  );
}
