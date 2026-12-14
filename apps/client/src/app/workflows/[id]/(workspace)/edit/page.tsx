"use client";

import WorkflowEditPage from "@/components/WorkflowEditPage";

// src/proxy.ts sends a signed-out visitor to sign in; the page just renders the screen.
export default function Page() {
  return <WorkflowEditPage />;
}
