"use client";

import Link from "next/link";
import { SaratiSquircle } from "@/components/SaratiLogo";
import { useDocumentTitle } from "@/lib/useDocumentTitle";

/** Where a deleted account lands: its session is gone and nothing here calls the service. */
export default function AccountDeletedPage() {
  useDocumentTitle("Account deleted");
  return (
    <main
      className="min-h-screen flex flex-col items-center justify-center gap-3 px-4 text-center"
      style={{ background: "var(--orchestr-surface)" }}
    >
      <SaratiSquircle size={48} />
      <h1 className="text-xl font-semibold m-0 mt-2" style={{ color: "var(--orchestr-ink)" }}>
        Your account is deleted
      </h1>
      <p className="text-sm m-0 max-w-[420px]" style={{ color: "var(--orchestr-ink-muted)" }}>
        {"You're signed out everywhere. Your workflows, runs and connections are being removed now, and the composer's copies of your conversations within the hour. What you made in shared workspaces stays there, shown as Deleted user."}
      </p>
      <p className="text-sm m-0 max-w-[420px]" style={{ color: "var(--orchestr-ink-muted)" }}>
        {"Apps you connected may still list Sarati among those with access to your account. You can remove it in each app's own settings."}
      </p>
      <Link href="/login" className="text-sm hover:underline mt-2" style={{ color: "var(--orchestr-ink)" }}>
        Back to sign in
      </Link>
    </main>
  );
}
