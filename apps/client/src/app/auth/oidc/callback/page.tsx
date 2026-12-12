"use client";

import ProviderCallback from "@/components/ProviderCallback";

// Registered in every operator's identity provider as the redirect URI: renaming this route breaks sign-in.
export default function Page() {
  return <ProviderCallback provider="oidc" />;
}
