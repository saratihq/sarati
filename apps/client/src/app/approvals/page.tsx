"use client";

// Global approvals inbox — every run waiting on a human, org-wide.
import Layout from "@/components/Layout";
import ApprovalsInboxPage from "@/components/ApprovalsInboxPage";

export default function Page() {
  return (
    <Layout>
      <ApprovalsInboxPage />
    </Layout>
  );
}
