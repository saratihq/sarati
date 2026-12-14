"use client";

import { SettingsPageHead } from "@/components/ui/settings-section";
import { useDocumentTitle } from "@/lib/useDocumentTitle";
import ApiKeysSettings from "./ApiKeysSettings";
import ProviderKeysSettings from "./ProviderKeysSettings";

/** Settings → Keys: your own provider keys, and the API keys your scripts call Sarati with. */
export default function KeysSettingsPage() {
  useDocumentTitle("Keys", "Settings");
  return (
    <>
      <SettingsPageHead title="Keys" description="Keys Sarati uses on your behalf, and keys your scripts use to call Sarati." />
      <ProviderKeysSettings org={null} id="provider-keys" />
      <ApiKeysSettings />
    </>
  );
}
