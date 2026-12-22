"use client";

import { Suspense } from "react";
import AgentConsentPage from "@/components/AgentConsentPage";

// AgentConsentPage reads useSearchParams(), which Next requires a Suspense boundary around.
export default function Page() {
  return (
    <Suspense fallback={null}>
      <AgentConsentPage />
    </Suspense>
  );
}
