"use client";

import ProviderCallback from "@/components/ProviderCallback";

// Registered in every operator's GitHub OAuth App as its callback URL: renaming this route breaks sign-in.
export default function Page() {
  return <ProviderCallback provider="github" />;
}
