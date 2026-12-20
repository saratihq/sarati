"use client";

import { useEffect, useRef, useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { useRouter } from "next/navigation";
import { LogOut, Settings, ChevronDown } from "lucide-react";
import { useWorkflow } from "@/store/useWorkflow";
import { useAuth } from "@/store/useAuth";
import { useOrgs } from "@/store/useOrgs";
import { SETTINGS_PAGE } from "@/lib/settingsRoutes";
import { signOut } from "@/lib/signOut";
import { toast } from "@/lib/toast";
import { OrgMenuSection, CreateOrgModal } from "@/components/OrgSwitcher";
import { Menu, MenuHeading, MenuItem, MenuSeparator } from "@/components/ui/menu";
import { SaratiLockup } from "@/components/SaratiLogo";
import Dashboard from "@/components/Dashboard";
import ApprovalsNavButton from "@/components/ApprovalsNavButton";
import ConnectAgentButton from "@/components/ConnectAgentButton";
import { GitHubStarLink, HelpMenu } from "@/components/HeaderLinks";

interface LayoutProps {
  children?: React.ReactNode;
}

export default function Layout({ children }: LayoutProps) {
  const goToDashboard = useWorkflow((s) => s.goToDashboard);
  const user = useAuth((s) => s.user);
  const clearProfile = useAuth((s) => s.clearProfile);
  const loadMe = useAuth((s) => s.loadMe);
  const router = useRouter();
  const [showCreateOrg, setShowCreateOrg] = useState(false);
  const userMenuButton = useRef<HTMLButtonElement>(null);
  const fetchOrgs = useOrgs((s) => s.fetchOrgs);

  // Warm the org list and the signed-in profile once per page load (both deduped in their
  // stores) so the header renders an identity without waiting for a Settings visit.
  useEffect(() => {
    fetchOrgs();
    if (!useAuth.getState().user) loadMe();
  }, [fetchOrgs, loadMe]);

  const leaveToDashboard = () => {
    goToDashboard();
    router.push("/");
  };

  const handleLogout = async () => {
    try {
      await signOut();
      clearProfile();
    } catch (e) {
      toast.error("Couldn't sign out", e instanceof Error ? e.message : undefined);
    }
  };

  const userInitial = user?.name?.charAt(0)?.toUpperCase() || "U";

  return (
    <div
      className="h-screen flex flex-col overflow-hidden"
      style={{
        background: "var(--orchestr-surface)",
        color: "var(--orchestr-ink)",
        fontFamily: "'Inter', 'Segoe UI', system-ui, sans-serif",
      }}
    >
      {/* Header */}
      <header
        className="relative py-3.5 px-4 sm:px-8 flex items-center justify-between sticky top-0 z-[100]"
        style={{
          borderBottom: "1px solid var(--orchestr-line)",
          background: "var(--orchestr-surface-overlay)",
          backdropFilter: "blur(12px)",
        }}
      >
        <div className="flex items-center gap-3">
          <button
            onClick={leaveToDashboard}
            className="flex items-center bg-transparent border-none cursor-pointer p-0"
            aria-label="Sarati — Home"
          >
            <SaratiLockup size={26} wordSize={17} gap={9} />
          </button>
        </div>
        <div className="flex items-center gap-2 min-[430px]:gap-3">
          <ConnectAgentButton />
          <GitHubStarLink />
          <HelpMenu />
          {/* Approvals inbox — runs waiting on a human, org-wide */}
          <ApprovalsNavButton />
          <Menu
            trigger={
              <button
                ref={userMenuButton}
                className="flex items-center gap-2 bg-transparent border-none cursor-pointer p-0"
                aria-label="User menu"
              >
                <div
                  className="w-7 h-7 rounded-md flex items-center justify-center text-xs font-semibold"
                  style={{ background: "var(--orchestr-accent-tint)", color: "var(--orchestr-ink)" }}
                >
                  {userInitial}
                </div>
                <ChevronDown size={12} style={{ color: "var(--orchestr-ink-subtle)" }} />
              </button>
            }
          >
            <MenuHeading>
              <p className="text-xs font-medium truncate m-0" style={{ color: "var(--orchestr-ink)" }}>
                {user?.name}
              </p>
              <p className="text-[10px] truncate m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
                {user?.email}
              </p>
            </MenuHeading>
            <MenuSeparator />
            <OrgMenuSection onCreate={() => setShowCreateOrg(true)} />
            <MenuSeparator />
            <MenuItem onSelect={() => router.push(SETTINGS_PAGE.profile)}>
              <Settings size={13} />
              Settings
            </MenuItem>
            <MenuItem onSelect={() => void handleLogout()}>
              <LogOut size={13} />
              Log out
            </MenuItem>
          </Menu>
        </div>
      </header>

      {children ? (
        <div className="flex-1 flex overflow-hidden">{children}</div>
      ) : (
        <AnimatePresence mode="wait">
          <motion.div
            key="dashboard"
            initial={{ opacity: 0, scale: 0.99 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.98 }}
            transition={{ duration: 0.28, ease: [0.22, 0.61, 0.36, 1] }}
            className="flex-1 overflow-y-auto"
          >
            <Dashboard />
          </motion.div>
        </AnimatePresence>
      )}

      {/* Create-organization modal — sibling of the menu (survives its close) */}
      <CreateOrgModal open={showCreateOrg} onClose={() => setShowCreateOrg(false)} returnFocusTo={userMenuButton} />

    </div>
  );
}
