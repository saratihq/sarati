"use client";

import ProviderCallback from "@/components/ProviderCallback";

// Registered in every operator's Google OAuth client as its redirect URI: renaming this route breaks sign-in.
export default function Page() {
  return <ProviderCallback provider="google" />;
}
