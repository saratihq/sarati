"use client";

import { useEffect } from "react";
import { usePathname, useRouter } from "next/navigation";
import { PageHeader } from "@/components/ui/page-header";
import { PrimaryActionScope } from "@/components/ui/primary-action";
import { keepInView } from "@/lib/keepInView";
import SettingsNav from "./SettingsNav";

/** Every Settings page's frame: Back to the dashboard, the nav, and one content column, with a `#section` link held in view while the page loads. */
export default function SettingsShell({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();

  useEffect(() => {
    const section = window.location.hash.slice(1);
    return section ? keepInView(section) : undefined;
  }, [pathname]);

  return (
    <div className="min-h-screen" style={{ background: "var(--orchestr-surface)" }}>
      <PageHeader title="Settings" backLabel="Back" onBack={() => router.push("/")} />
      <PrimaryActionScope>
        <div className="max-w-[880px] mx-auto px-4 pt-6 pb-20 md:pt-10 flex flex-col md:flex-row md:items-start gap-6 md:gap-12">
          <SettingsNav />
          <main className="flex-1 min-w-0 md:max-w-[600px]">{children}</main>
        </div>
      </PrimaryActionScope>
    </div>
  );
}
